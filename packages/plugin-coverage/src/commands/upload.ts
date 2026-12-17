import os from 'os'
import {gzipSync} from 'zlib'

import type {APIHelper, FileFixes, Payload, RepoFile} from '../interfaces'
import type {DiffData} from '@datadog/datadog-ci-base/commands/git-metadata/git'
import type {RequestBuilder, SpanTags} from '@datadog/datadog-ci-base/helpers/interfaces'
import type * as simpleGit from 'simple-git'

import {CoverageUploadCommand} from '@datadog/datadog-ci-base/commands/coverage/upload'
import {
  getGitDiff,
  getGitFileHash,
  getMergeBase,
  newSimpleGit,
} from '@datadog/datadog-ci-base/commands/git-metadata/git'
import {uploadToGitDB} from '@datadog/datadog-ci-base/commands/git-metadata/gitdb'
import {isGitRepo} from '@datadog/datadog-ci-base/commands/git-metadata/library'
import {FIPS_ENV_VAR, FIPS_IGNORE_ERROR_ENV_VAR} from '@datadog/datadog-ci-base/constants'
import {getCISpanTags} from '@datadog/datadog-ci-base/helpers/ci'
import {toBoolean} from '@datadog/datadog-ci-base/helpers/env'
import {partitionFiles} from '@datadog/datadog-ci-base/helpers/file-finder'
import {enableFips} from '@datadog/datadog-ci-base/helpers/fips'
import {getGitMetadata} from '@datadog/datadog-ci-base/helpers/git/format-git-span-data'
import {getDefaultRemoteName} from '@datadog/datadog-ci-base/helpers/git/get-git-data'
import {parsePathsList} from '@datadog/datadog-ci-base/helpers/glob'
import id from '@datadog/datadog-ci-base/helpers/id'
import {LogLevel} from '@datadog/datadog-ci-base/helpers/logger'
import {splitPatternList} from '@datadog/datadog-ci-base/helpers/pattern-list'
import {retryRequest} from '@datadog/datadog-ci-base/helpers/retry'
import {
  GIT_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_REPOSITORY_URL,
  GIT_SHA,
} from '@datadog/datadog-ci-base/helpers/tags'
import {getUserCISpanTags, getUserGitSpanTags} from '@datadog/datadog-ci-base/helpers/user-provided-git'
import {getRequestBuilder, timedExecAsync} from '@datadog/datadog-ci-base/helpers/utils'
import chalk from 'chalk'
import upath from 'upath'

import {apiConstructor, apiUrl, intakeUrl} from '../api'
import {generateFileFixes} from '../file-fixes'
import {
  renderCommandInfo,
  renderDryRunUpload,
  renderFailedGitDBSync,
  renderFailedUpload,
  renderInvalidFile,
  renderRetriedUpload,
  renderSuccessfulGitDBSync,
  renderSuccessfulUpload,
  renderSuccessfulUploadCommand,
  renderUpload,
} from '../renderer'
import {coverageFormats, detectFormat, isCoverageFormat, toCoverageFormat, validateCoverageReport} from '../utils'

const TRACE_ID_HTTP_HEADER = 'x-datadog-trace-id'
const PARENT_ID_HTTP_HEADER = 'x-datadog-parent-id'
const errorCodesStopUpload = [400, 403]

const MAX_REPORTS_PER_REQUEST = 7 // backend supports 10 attachments, to keep the logic simple we subtract 3: for PR diff, commit diff, and file fixes

// errorPatternLength matches the backend's per-pattern limit, so anything the backend would
// drop is rejected here instead.
const MAX_IGNORED_SOURCE_PATHS = {
  warnCount: 1000,
  warnBytes: 100 * 1024,
  errorCount: 2000,
  errorBytes: 256 * 1024,
  errorPatternLength: 1000,
}

const COVERAGE_CONFIG_PATHS = ['code-coverage.datadog.yml', 'code-coverage.datadog.yaml']

const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']

// The head SHA the payload carries on the wire (api.ts spreads `...payload.spanTags`,
// so this matches what the splitter reads as `coalesce(HeadSHA, SHA)`).
const getReportedCommitSha = (spanTags: SpanTags): string | undefined => spanTags[GIT_HEAD_SHA] || spanTags[GIT_SHA]

// `git merge-base --is-ancestor` reports its result through the exit code only, which simple-git doesn't expose,
// so we rely on the fact that a commit is an ancestor of another one if it is their merge base.
const isAncestor = async (git: simpleGit.SimpleGit, ancestor: string, descendant: string): Promise<boolean> =>
  ancestor === descendant || (await getMergeBase(git, ancestor, descendant)) === ancestor

export class PluginCommand extends CoverageUploadCommand {
  private config = {
    apiKey: process.env.DATADOG_API_KEY || process.env.DD_API_KEY,
    env: process.env.DD_ENV,
    fips: toBoolean(process.env[FIPS_ENV_VAR]) ?? false,
    fipsIgnoreError: toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false,
  }

  private git: simpleGit.SimpleGit | undefined = undefined
  private ignoredSourcePathsPatterns: string[] | undefined = undefined

  public async execute() {
    enableFips(this.fips || this.config.fips, this.fipsIgnoreError || this.config.fipsIgnoreError)

    this.logger.setLogLevel(this.verbose ? LogLevel.DEBUG : LogLevel.INFO)
    this.logger.setShouldIncludeTime(this.verbose)

    if (!this.reportPaths.length) {
      this.context.stderr.write('Positional arguments must be provided\n')

      return 1
    }

    if (this.format && !isCoverageFormat(this.format)) {
      this.context.stderr.write(
        `Unsupported format: ${this.format}, supported values are [${coverageFormats.join(', ')}]\n`
      )

      return 1
    }

    try {
      this.getIgnoredSourcePaths()
    } catch (error) {
      this.context.stderr.write(`${error.message}\n`)

      return 1
    }

    const isGitRepository = await isGitRepo()

    if (isGitRepository) {
      this.git = await newSimpleGit()
    }

    if (!this.skipGitMetadataUpload) {
      if (isGitRepository) {
        const traceId = id()

        const requestBuilder = getRequestBuilder({
          baseUrl: apiUrl,
          apiKey: this.config.apiKey!,
          headers: new Map([
            [TRACE_ID_HTTP_HEADER, traceId],
            [PARENT_ID_HTTP_HEADER, traceId],
          ]),
        })
        try {
          this.logger.info(`${this.dryRun ? '[DRYRUN] ' : ''}Syncing git metadata...`)
          let elapsed = 0
          if (!this.dryRun) {
            elapsed = await timedExecAsync(this.uploadToGitDB.bind(this), {requestBuilder})
          }
          this.logger.info(renderSuccessfulGitDBSync(this.dryRun, elapsed))
        } catch (err) {
          this.logger.info(renderFailedGitDBSync(err))
        }
      } else {
        this.logger.info(`${this.dryRun ? '[DRYRUN] ' : ''}Not syncing git metadata (not a git repo)`)
      }
    } else {
      this.logger.debug('Not syncing git metadata (skip git upload flag detected)')
    }

    await this.uploadCodeCoverageReports()
  }

  private async uploadToGitDB(opts: {requestBuilder: RequestBuilder}) {
    if (!this.git) {
      return
    }

    await uploadToGitDB(this.logger, opts.requestBuilder, this.git, this.dryRun, this.gitRepositoryURL)
  }

  private async uploadCodeCoverageReports() {
    // Normalizing the report paths to resolve .. and .
    this.reportPaths = this.reportPaths.map((reportPath) => upath.normalize(reportPath))

    this.logger.info(renderCommandInfo(this.reportPaths, this.dryRun))

    const spanTags = await this.getSpanTags()
    const api = this.getApiHelper()
    const payloads = await this.generatePayloads(spanTags)

    let fileCount = 0

    const initialTime = new Date().getTime()
    for (const payload of payloads) {
      fileCount += payload.paths.length
      await this.uploadCodeCoverageReport(api, payload)
    }
    const totalTimeSeconds = (Date.now() - initialTime) / 1000

    this.logger.info(renderSuccessfulUpload(this.dryRun, fileCount, totalTimeSeconds))

    if (!this.dryRun) {
      this.context.stdout.write(renderSuccessfulUploadCommand(spanTags))
    }
  }

  private getApiHelper(): APIHelper {
    if (!this.config.apiKey) {
      this.logger.error(
        `Neither ${chalk.red.bold('DATADOG_API_KEY')} nor ${chalk.red.bold('DD_API_KEY')} is in your environment.`
      )
      throw new Error('API key is missing')
    }

    return apiConstructor(intakeUrl, this.config.apiKey)
  }

  private async generatePayloads(spanTags: SpanTags): Promise<Payload[]> {
    const flags = this.getFlags()
    const ignoredSourcePaths = this.getIgnoredSourcePaths()

    const reportedCommit = getReportedCommitSha(spanTags)
    const coverageConfig = await this.getRepoFile(COVERAGE_CONFIG_PATHS, reportedCommit)
    const codeowners = await this.getRepoFile(CODEOWNERS_PATHS, reportedCommit)
    const commitDiff = await this.getCommitDiff(spanTags)
    const prDiff = await this.getPrDiff(spanTags)
    const fileFixes = await this.getFileFixes()
    // Pre-compress file fixes once to avoid repeated serialization across payload chunks
    let fileFixesCompressed: Buffer | undefined
    if (fileFixes && Object.keys(fileFixes).length > 0) {
      fileFixesCompressed = gzipSync(Buffer.from(JSON.stringify(fileFixes), 'utf8'))
    }
    const reports = this.getMatchingCoverageReportFilesByFormat()

    let payloads: Payload[] = []
    if (Object.keys(reports).length) {
      payloads = Object.entries(reports).flatMap(([format, paths]) => {
        const numChunks = Math.ceil(paths.length / MAX_REPORTS_PER_REQUEST)

        return Array.from({length: numChunks}, (_, i) => ({
          format,
          basePath: this.basePath,
          paths: paths.slice(i * MAX_REPORTS_PER_REQUEST, (i + 1) * MAX_REPORTS_PER_REQUEST),
          spanTags,
          flags,
          ignoredSourcePaths,
          hostname: os.hostname(),
          commitDiff,
          prDiff,
          coverageConfig,
          codeowners,
          fileFixesCompressed,
        }))
      })
    }

    return payloads
  }

  private async getFileFixes(): Promise<FileFixes | undefined> {
    if (this.disableFileFixes) {
      return undefined
    }

    try {
      const start = Date.now()
      const result = await generateFileFixes(this.git, this.fileFixesSearchPath)
      const elapsed = ((Date.now() - start) / 1000).toFixed(2)
      this.logger.debug(`File fixes generated in ${elapsed}s (${result ? Object.keys(result).length : 0} entries)`)

      return result
    } catch (e) {
      this.logger.warn(`Could not generate file fixes: ${e}`)

      return undefined
    }
  }

  private async getRepoFile(possiblePaths: string[], ref: string | undefined): Promise<RepoFile | undefined> {
    if (!this.git || !ref) {
      return undefined
    }

    for (const path of possiblePaths) {
      try {
        const sha = await getGitFileHash(this.git, path, ref)
        if (sha) {
          return {path, sha}
        }
      } catch (e) {
        this.logger.debug(`Error while trying to get repo file ${path} details at ${ref}: ${e}`)
      }
    }

    return undefined
  }

  private async getPrDiff(spanTags: SpanTags): Promise<DiffData | undefined> {
    if (!this.uploadGitDiff || !this.git) {
      return undefined
    }

    try {
      const pr = await this.getHeadAndBase(spanTags)
      if (!pr.headSha || !pr.baseSha) {
        return undefined
      }

      return await getGitDiff(this.git, pr.baseSha, pr.headSha)
    } catch (e) {
      this.logger.debug(`Error while trying to calculate PR diff: ${e}`)

      return undefined
    }
  }

  private async getHeadAndBase(spanTags: SpanTags): Promise<{headSha?: string; baseSha?: string}> {
    const headSha = getReportedCommitSha(spanTags)
    if (!headSha) {
      return {}
    }

    const git = this.git
    if (!git) {
      return {}
    }

    // `GIT_PULL_REQUEST_BASE_BRANCH_SHA` (GitLab's `CI_MERGE_REQUEST_DIFF_BASE_SHA`, Bitbucket's destination commit,
    // or an explicit `DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA` override) is authoritative when it resolves locally.
    const baseBranchSha = spanTags[GIT_PULL_REQUEST_BASE_BRANCH_SHA]
    if (baseBranchSha) {
      const mergeBase = await this.tryGetMergeBase(git, baseBranchSha, headSha)
      if (mergeBase) {
        return {headSha, baseSha: mergeBase}
      }
    }

    // When falling back to `GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA` (e.g. GitHub's `pull_request.base.sha`),
    // the reported SHA can't be trusted as-is:
    // - It may be the head of the target branch rather than the fork point, in which case `git merge-base` resolves
    //   it to the real fork point.
    // - It may be older than the fork point (GitHub sometimes keeps a stale `pull_request.base.sha` after the PR is
    //   rebased), in which case `git merge-base` leaves it unchanged and the diff would include target branch commits.
    // Cross-checking against the local target branch and keeping the more recent merge base handles both, while
    // never letting the target branch replace an already-resolved strict-ancestor base with `headSha` itself (which
    // can happen in fork builds where `origin/<baseBranch>` points to the PR head).
    let mostRecentMergeBase: string | undefined
    const baseBranchHeadSha = spanTags[GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]
    if (baseBranchHeadSha) {
      mostRecentMergeBase = await this.tryGetMergeBase(git, baseBranchHeadSha, headSha)
    }

    const baseBranch = spanTags[GIT_PULL_REQUEST_BASE_BRANCH]
    if (baseBranch) {
      const baseBranchRef = await this.resolveBranchRef(git, baseBranch)
      if (baseBranchRef) {
        const branchMergeBase = await this.tryGetMergeBase(git, baseBranchRef, headSha)
        if (branchMergeBase) {
          if (!mostRecentMergeBase) {
            mostRecentMergeBase = branchMergeBase
          } else if (branchMergeBase !== mostRecentMergeBase) {
            try {
              const resolvedHeadSha = (await git.revparse(headSha)).trim()
              if (
                branchMergeBase !== resolvedHeadSha &&
                (await isAncestor(git, mostRecentMergeBase, branchMergeBase))
              ) {
                mostRecentMergeBase = branchMergeBase
              }
            } catch (e) {
              this.logger.debug(
                `Error while trying to compare merge bases ${mostRecentMergeBase} and ${branchMergeBase}: ${e}`
              )
            }
          }
        }
      } else {
        this.logger.debug(`Could not find base branch ${baseBranch} in the local repository`)
      }
    }

    if (!mostRecentMergeBase) {
      return {}
    }

    return {headSha, baseSha: mostRecentMergeBase}
  }

  private async tryGetMergeBase(
    git: simpleGit.SimpleGit,
    target: string,
    headSha: string
  ): Promise<string | undefined> {
    try {
      const mergeBase = await getMergeBase(git, target, headSha)

      return mergeBase || undefined
    } catch (e) {
      this.logger.debug(`Error while trying to compute the merge base of ${target} and ${headSha}: ${e}`)

      return undefined
    }
  }

  // Returns a ref pointing to the given branch, preferring the remote-tracking branch since CI providers
  // usually only fetch remote branches (for example, `actions/checkout` creates `origin/main` but not `main`).
  private async resolveBranchRef(git: simpleGit.SimpleGit, branch: string): Promise<string | undefined> {
    const remote = await getDefaultRemoteName(git)
    for (const ref of [`refs/remotes/${remote}/${branch}`, branch]) {
      try {
        // With `--quiet`, a missing ref makes git exit with an empty output
        const sha = await git.revparse(['--verify', '--quiet', `${ref}^{commit}`])
        if (sha.trim()) {
          return ref
        }
      } catch (e) {
        this.logger.debug(`Error while trying to resolve ${ref}: ${e}`)
      }
    }

    return undefined
  }

  private async getCommitDiff(spanTags: SpanTags): Promise<DiffData | undefined> {
    if (!this.uploadGitDiff) {
      return undefined
    }

    const commit = getReportedCommitSha(spanTags)
    if (!commit) {
      return undefined
    }

    if (!this.git) {
      return undefined
    }

    try {
      return await getGitDiff(this.git, commit + '^', commit)
    } catch (e) {
      this.logger.debug(`Error while trying to calculate commit diff: ${e}`)

      return undefined
    }
  }

  private async getSpanTags(): Promise<SpanTags> {
    const ciSpanTags = getCISpanTags()
    const userCISpanTags = getUserCISpanTags()
    const gitSpanTags = await getGitMetadata()
    const userGitSpanTags = getUserGitSpanTags()

    const spanTags: SpanTags = {
      ...gitSpanTags,
      ...ciSpanTags,
      ...userCISpanTags,
      ...userGitSpanTags,
      ...(this.config.env ? {env: this.config.env} : {}),
    }

    if (
      userGitSpanTags[GIT_SHA] &&
      !userGitSpanTags[GIT_HEAD_SHA] &&
      userGitSpanTags[GIT_SHA] !== ciSpanTags?.[GIT_SHA] &&
      userGitSpanTags[GIT_SHA] !== ciSpanTags?.[GIT_HEAD_SHA]
    ) {
      // An explicit DD_GIT_COMMIT_SHA selecting a different commit than CI's commit/head SHA
      // should also govern coverage's reported commit (both locally and on the wire).
      delete spanTags[GIT_HEAD_SHA]
    }

    if (!spanTags[GIT_REPOSITORY_URL]) {
      throw new Error('git repository URL is missing')
    }

    if (!spanTags[GIT_SHA]) {
      throw new Error('git commit SHA is missing')
    }

    return spanTags
  }

  private getFlags(): string[] | undefined {
    if (!this.flags || this.flags.length === 0) {
      return undefined
    }

    if (this.flags.length > 32) {
      throw new Error(`Maximum of 32 flags per report allowed, but ${this.flags.length} flags were provided`)
    }

    return this.flags
  }

  private getIgnoredSourcePaths(): string[] | undefined {
    // Parsed at most once: `execute()` validates upfront, `generatePayloads()` reads the result.
    this.ignoredSourcePathsPatterns ??= this.parseIgnoredSourcePaths()

    // A value that parses to nothing is much more likely to be an unset CI variable than a
    // deliberate "ignore nothing", so it is treated as if the option was not passed at all.
    return this.ignoredSourcePathsPatterns.length ? this.ignoredSourcePathsPatterns : undefined
  }

  private parseIgnoredSourcePaths(): string[] {
    const patterns = splitPatternList(this.ignoredSourcePaths)
    if (patterns.length === 0) {
      return patterns
    }

    const bytes = Buffer.byteLength(JSON.stringify(patterns), 'utf8')

    if (patterns.length > MAX_IGNORED_SOURCE_PATHS.errorCount) {
      throw new Error(
        `Maximum of ${MAX_IGNORED_SOURCE_PATHS.errorCount} ignored source paths allowed, but ${patterns.length} were provided`
      )
    }
    // A pattern over this length is dropped by the backend. Rejecting it here keeps the
    // "the list replaces the config" promise: a dropped pattern would empty the list and
    // silently reinstate the `ignore` list of code-coverage.datadog.yml.
    const tooLong = patterns.findIndex((pattern) => pattern.length > MAX_IGNORED_SOURCE_PATHS.errorPatternLength)
    if (tooLong >= 0) {
      const pattern = patterns[tooLong]
      throw new Error(
        `Ignored source path #${tooLong + 1} is ${pattern.length} characters long, but the maximum is ${
          MAX_IGNORED_SOURCE_PATHS.errorPatternLength
        }: "${pattern.slice(0, 60)}..."`
      )
    }
    if (bytes > MAX_IGNORED_SOURCE_PATHS.errorBytes) {
      throw new Error(
        `Ignored source paths must not exceed ${MAX_IGNORED_SOURCE_PATHS.errorBytes} bytes, but ${bytes} bytes were provided`
      )
    }
    if (patterns.length > MAX_IGNORED_SOURCE_PATHS.warnCount || bytes > MAX_IGNORED_SOURCE_PATHS.warnBytes) {
      this.logger.warn(
        `Uploading a large ignored source paths list (${patterns.length} patterns, ${bytes} bytes); consider using the \`ignore\` list of code-coverage.datadog.yml instead`
      )
    }

    // Quoted individually: patterns can themselves contain a comma (`**/*.{js,ts}`), so an
    // unquoted list cannot be read back reliably — which matters most when diagnosing a
    // pattern that was split where the user did not expect it.
    const quoted = patterns.map((pattern) => JSON.stringify(pattern)).join(', ')
    this.logger.debug(`Excluding ${patterns.length} source path pattern(s) from coverage: ${quoted}`)

    return patterns
  }

  private getMatchingCoverageReportFilesByFormat(): {[key: string]: string[]} {
    return partitionFiles(
      this.reportPaths || ['.'],
      parsePathsList(this.ignoredPaths),
      this.getCoverageReportFormat.bind(this)
    )
  }

  private getCoverageReportFormat(filePath: string, strict: boolean): string | undefined {
    const format = toCoverageFormat(this.format) || detectFormat(filePath, strict)
    if (!format) {
      if (strict) {
        this.context.stdout.write(renderInvalidFile(filePath, `format could not be detected`))
      }

      return undefined
    }

    const validationError = validateCoverageReport(filePath, format)
    if (validationError) {
      this.context.stdout.write(renderInvalidFile(filePath, validationError))

      return undefined
    }

    return format
  }

  private async uploadCodeCoverageReport(api: APIHelper, codeCoverageReport: Payload) {
    if (this.dryRun) {
      this.logger.info(renderDryRunUpload(codeCoverageReport))

      return
    }

    try {
      this.logger.info(renderUpload(codeCoverageReport))
      await retryRequest(() => api.uploadCodeCoverageReport(codeCoverageReport), {
        onRetry: (e, attempt) => {
          this.context.stderr.write(renderRetriedUpload(codeCoverageReport, (e as Error).message, attempt))
        },
        retries: 5,
      })
    } catch (error) {
      this.context.stderr.write(renderFailedUpload(codeCoverageReport, error))
      if (error.response) {
        // If it's an HTTP error
        if (!errorCodesStopUpload.includes(error.response.status)) {
          // And a status code that should not stop the whole upload, just return
          return
        }
      }
      throw error
    }
  }
}
