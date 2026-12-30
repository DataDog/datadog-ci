import type {RequestError} from '../../helpers/request'

import chalk from 'chalk'
import {Command, Option} from 'clipanion'

import {BaseCommand} from '../..'
import {FIPS_ENV_VAR, FIPS_IGNORE_ERROR_ENV_VAR} from '../../constants'
import {getDatadogSite} from '../../helpers/api'
import {apiKeyAuth} from '../../helpers/auth'
import {
  CI_ENGINES,
  CI_LEVELS,
  getCIEnv,
  getCIProvider,
  getGithubParallelJobTags,
  LEVEL_TO_NUMBER,
  parseLevels,
  processLevels,
} from '../../helpers/ci'
import {toBoolean} from '../../helpers/env'
import {enableFips} from '../../helpers/fips'
import {datadogRoute} from '../../helpers/request/datadog-route'
import {retryRequest} from '../../helpers/retry'
import {
  CI_JOB_GROUP,
  CI_JOB_PARALLEL_NODE_INDEX,
  CI_JOB_PARALLEL_NODE_TOTAL,
  parseTags,
  parseTagsFile,
} from '../../helpers/tags'
import {getApiHostForSite, getRequestBuilder} from '../../helpers/utils'

const MAX_INT32 = 2147483647

const parsePositiveInt32 = (value: string | undefined): number | undefined => {
  const trimmed = value?.trim()
  if (!trimmed || !/^[1-9]\d*$/.test(trimmed)) {
    return undefined
  }
  const parsed = Number(trimmed)

  return Number.isSafeInteger(parsed) && parsed <= MAX_INT32 ? parsed : undefined
}

export class TagCommand extends BaseCommand {
  public static paths = [['tag']]

  public static usage = Command.Usage({
    category: 'CI Visibility',
    description: 'Add tags to a CI Pipeline trace pipeline or job span in Datadog.',
    details: `
            This command when run from a supported CI provider sends an arbitrary set of key:value
            tags to Datadog to include in the CI Visibility traces.
    `,
    examples: [
      ['Add a team tag to the current pipeline', 'datadog-ci tag --level pipeline --tags team:backend'],
      ['Tag the current CI job with the go version', 'datadog-ci tag --level job --tags "go.version:`go version`"'],
      ['Add the same tags to multiple levels at once', 'datadog-ci tag --level pipeline,job --tags team:backend'],
      ['Add tags in bulk using a JSON file', 'datadog-ci tag --level job --tags-file my_tags.json'],
    ],
  })

  public static authRequirement = apiKeyAuth

  private level = Option.String('--level')
  private noFail = Option.Boolean('--no-fail')
  private noRetry = Option.Boolean('--no-retry')
  private silent = Option.Boolean('--silent')
  private dryRun = Option.Boolean('--dry-run', false)
  private tags = Option.Array('--tags')
  private tagsFile = Option.String('--tags-file')

  private fips = Option.Boolean('--fips', false)
  private fipsIgnoreError = Option.Boolean('--fips-ignore-error', false)

  private config = {
    apiKey: process.env.DATADOG_API_KEY || process.env.DD_API_KEY,
    envVarTags: process.env.DD_TAGS,
    fips: toBoolean(process.env[FIPS_ENV_VAR]) ?? false,
    fipsIgnoreError: toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false,
  }

  public setLevel(level: string) {
    this.level = level
  }

  public setTags(tags: string[]) {
    this.tags = tags

    // When this command is used by another command (e.g. `deployment mark`), the command options are not resolved
    // and are still Clipanion option constructors: `this.tagsFile` is not a valid path.
    delete this.tagsFile
  }

  public setNoFail(noFail: boolean) {
    this.noFail = noFail
  }

  public setSilent(silent: boolean) {
    this.silent = silent
  }

  public setDryRun(dryRun: boolean) {
    this.dryRun = dryRun
  }

  public async execute() {
    enableFips(this.fips || this.config.fips, this.fipsIgnoreError || this.config.fipsIgnoreError)

    const {levels, error: levelError} = parseLevels(this.level)
    if (levelError) {
      this.context.stderr.write(`${chalk.red.bold('[ERROR]')} ${levelError}\n`)

      return 1
    }

    if (this.silent) {
      this.context.stdout.write = () => {
        return true
      }
      this.context.stderr.write = () => {
        return true
      }
    }

    const [tagsFromFile, valid] = parseTagsFile(this.context, this.tagsFile)
    if (!valid) {
      // we should fail if attempted to read tags from a file and failed
      return 1
    }

    const tags = {
      ...(this.config.envVarTags ? parseTags(this.config.envVarTags.split(',')) : {}),
      ...(this.tags ? parseTags(this.tags) : {}),
      ...tagsFromFile,
    }

    const missingTagsError = 'DD_TAGS environment variable, --tags or --tags-file command line argument is required'
    // `--level job` alone on GitHub Actions may rely on automatic matrix tags; it still fails below if none are derived.
    const jobOnly = levels.length === 1 && levels[0] === CI_LEVELS.JOB && getCIProvider() === CI_ENGINES.GITHUB
    if (Object.keys(tags).length === 0 && !jobOnly) {
      this.context.stderr.write(`${chalk.red.bold('[ERROR]')} ${missingTagsError}\n`)

      return 1
    }

    try {
      const {provider, ciEnv} = getCIEnv()

      // The same tag set is sent to each requested level (one request per level).
      // For GitHub Actions job spans, auto-derived matrix parallelization tags are
      // added as defaults; explicit user tags take precedence for any overlapping key.
      const anyFailed = await processLevels(this.context, levels, ciEnv, (levelEnv, levelNumber, cache) => {
        let levelTags = tags
        if (levelNumber === LEVEL_TO_NUMBER[CI_LEVELS.JOB]) {
          const autoTags = getGithubParallelJobTags(this.context, cache)
          // Automatic positions belong to the automatic group: drop them when an explicit group differs.
          if (tags[CI_JOB_GROUP] !== undefined && tags[CI_JOB_GROUP] !== autoTags[CI_JOB_GROUP]) {
            delete autoTags[CI_JOB_PARALLEL_NODE_INDEX]
            delete autoTags[CI_JOB_PARALLEL_NODE_TOTAL]
          }
          // Keep the merged position valid when only index or only total is overridden explicitly:
          // preserve the explicit value and drop the incompatible automatic counterpart.
          const hasExplicitIndex = tags[CI_JOB_PARALLEL_NODE_INDEX] !== undefined
          const hasExplicitTotal = tags[CI_JOB_PARALLEL_NODE_TOTAL] !== undefined
          if (hasExplicitIndex !== hasExplicitTotal) {
            const mergedIndex = parsePositiveInt32(
              hasExplicitIndex ? tags[CI_JOB_PARALLEL_NODE_INDEX] : autoTags[CI_JOB_PARALLEL_NODE_INDEX]
            )
            const mergedTotal = parsePositiveInt32(
              hasExplicitTotal ? tags[CI_JOB_PARALLEL_NODE_TOTAL] : autoTags[CI_JOB_PARALLEL_NODE_TOTAL]
            )
            if (mergedIndex === undefined || mergedTotal === undefined || mergedIndex > mergedTotal) {
              delete autoTags[hasExplicitIndex ? CI_JOB_PARALLEL_NODE_TOTAL : CI_JOB_PARALLEL_NODE_INDEX]
            }
          }
          levelTags = {...autoTags, ...tags}
        }
        if (Object.keys(levelTags).length === 0) {
          throw new Error(missingTagsError)
        }

        return this.sendTags(levelEnv, levelNumber, provider, levelTags)
      })

      if (anyFailed && this.noFail) {
        this.context.stderr.write(
          `${chalk.yellow.bold('[WARNING]')} sending tags failed but continuing due to --no-fail\n`
        )

        return 0
      } else if (!anyFailed && !this.dryRun) {
        this.context.stdout.write('Tags sent\n')
      }

      return anyFailed ? 1 : 0
    } catch (error) {
      this.context.stderr.write(`${chalk.red.bold('[ERROR]')} ${error.message}\n`)

      return 1
    }
  }

  private async sendTags(
    ciEnv: Record<string, string>,
    level: number,
    provider: string,
    tags: Record<string, string>
  ): Promise<number> {
    if (!this.config.apiKey) {
      this.context.stdout.write(
        `Neither ${chalk.red.bold('DATADOG_API_KEY')} nor ${chalk.red.bold('DD_API_KEY')} is in your environment.\n`
      )
      throw new Error('API key is missing')
    }

    const baseAPIURL = `https://${getApiHostForSite(getDatadogSite())}`

    if (this.dryRun) {
      this.context.stdout.write(
        `[DRYRUN] Tag request: ${JSON.stringify(this.buildTagRequest(ciEnv, level, provider, tags), undefined, 2)}\n`
      )

      return 0
    }

    const request = getRequestBuilder({baseUrl: baseAPIURL, apiKey: this.config.apiKey})

    const doRequest = () =>
      request({
        data: this.buildTagRequest(ciEnv, level, provider, tags),
        method: 'post',
        url: datadogRoute('/api/v2/ci/pipeline/tags'),
      })

    try {
      await retryRequest(doRequest, {
        maxTimeout: 30000,
        minTimeout: 5000,
        onRetry: (e, attempt) => {
          this.context.stderr.write(
            chalk.yellow(`[attempt ${attempt}] Could not send tags. Retrying...: ${(e as Error).message}\n`)
          )
        },
        retries: this.noRetry === true ? 0 : 5,
      })
    } catch (error) {
      this.handleError(error as RequestError)

      return 1
    }

    return 0
  }

  private handleError(error: RequestError) {
    this.context.stderr.write(
      `${chalk.red.bold('[ERROR]')} Could not send tags: ` +
        `${error.response ? JSON.stringify(error.response.data, undefined, 2) : ''}\n`
    )
  }

  private buildTagRequest(
    ciEnv: Record<string, string>,
    level: number,
    provider: string,
    tags: Record<string, string>
  ) {
    return {
      data: {
        attributes: {
          ci_env: ciEnv,
          ci_level: level,
          provider,
          tags,
        },
        type: 'ci_custom_tag',
      },
    }
  }
}
