import fs from 'fs'

import type {Metadata, SpanTag, SpanTags} from './interfaces'
import type {BaseContext} from 'clipanion'

import chalk from 'chalk'
import upath from 'upath'

import {globSync, hasMagic} from './glob'
import {
  CI_ENV_VARS,
  CI_GIT_MERGE_COMMIT_SHA,
  CI_JOB_GROUP,
  CI_JOB_NAME,
  CI_JOB_PARALLEL_NODE_INDEX,
  CI_JOB_PARALLEL_NODE_TOTAL,
  CI_JOB_PARALLEL_TYPE,
  CI_JOB_URL,
  CI_NODE_NAME,
  CI_NODE_LABELS,
  CI_PIPELINE_DISPLAY_NAME,
  CI_PIPELINE_ID,
  CI_PIPELINE_NAME,
  CI_PIPELINE_NUMBER,
  CI_PIPELINE_URL,
  CI_PROVIDER_NAME,
  CI_STAGE_NAME,
  CI_WORKSPACE_PATH,
  GIT_BRANCH,
  GIT_COMMIT_AUTHOR_DATE,
  GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_AUTHOR_NAME,
  GIT_COMMIT_COMMITTER_DATE,
  GIT_COMMIT_COMMITTER_EMAIL,
  GIT_COMMIT_COMMITTER_NAME,
  GIT_COMMIT_MESSAGE,
  GIT_REPOSITORY_URL,
  GIT_SHA,
  GIT_TAG,
  GIT_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH,
  PR_NUMBER,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  CI_JOB_ID,
} from './tags'
import {getUserCISpanTags, getUserGitSpanTags} from './user-provided-git'
import {
  isValidGitSha,
  normalizeGitSha,
  normalizeRef,
  removeEmptyValues,
  removeUndefinedValues,
  filterSensitiveInfoFromRepository,
  getGitHubEventPayload,
} from './utils'

export const CI_ENGINES = {
  APPVEYOR: 'appveyor',
  AWSCODEPIPELINE: 'awscodepipeline',
  AZURE: 'azurepipelines',
  BITBUCKET: 'bitbucket',
  BITRISE: 'bitrise',
  BUDDY: 'buddy',
  BUILDKITE: 'buildkite',
  CIRCLECI: 'circleci',
  CODEFRESH: 'codefresh',
  GITHUB: 'github',
  GITLAB: 'gitlab',
  JENKINS: 'jenkins',
  TRAVIS: 'travisci',
  TEAMCITY: 'teamcity',
}

export const envDDGithubJobName = 'DD_GITHUB_JOB_NAME'
export const envDDGithubStepIndex = 'DD_GITHUB_STEP_INDEX'
export const envGithubJobCheckRunId = 'JOB_CHECK_RUN_ID'
const envJenkinsCustomStageID = 'DD_CUSTOM_STAGE_ID'

// DD_GITHUB_JOB_NAME is an override that is required for adding custom tags and metrics
// to GHA jobs if the 'name' property is used. It's ok for it to be missing in case the name property is not used.
// JOB_CHECK_RUN_ID is an optional override for the numeric GitHub job ID (e.g. ${{ job.check_run_id }} in container jobs).
// DD_CUSTOM_STAGE_ID is only present in recent Jenkins plugin versions.
// Also, pipelines without stages lack this env variable
const envAllowedToBeMissing = [envDDGithubJobName, envGithubJobCheckRunId, envJenkinsCustomStageID]

export const CI_LEVELS = {
  PIPELINE: 'pipeline',
  JOB: 'job',
  STAGE: 'stage',
  STEP: 'step',
} as const

export const VALID_LEVELS = Object.values(CI_LEVELS)
export type CILevel = (typeof VALID_LEVELS)[number]

export const LEVEL_TO_NUMBER: Record<CILevel, number> = {
  [CI_LEVELS.PIPELINE]: 0,
  [CI_LEVELS.JOB]: 1,
  [CI_LEVELS.STAGE]: 2,
  [CI_LEVELS.STEP]: 3,
}

/**
 * Validates that the level is a known value and is supported for the current CI provider.
 * Returns an error message string if invalid, or undefined if valid.
 */
export const validateLevel = (level: string | undefined): string | undefined => {
  if (!level || !(VALID_LEVELS as readonly string[]).includes(level)) {
    return `Level must be one of [${VALID_LEVELS.join(', ')}]`
  }

  const provider = getCIProvider()
  const stageProviders = [CI_ENGINES.AZURE, CI_ENGINES.GITLAB, CI_ENGINES.JENKINS]

  if (level === CI_LEVELS.STAGE && !stageProviders.includes(provider)) {
    return `Level '${CI_LEVELS.STAGE}' is only supported for providers [${stageProviders.join(', ')}]`
  }

  if (level === CI_LEVELS.STAGE && provider === CI_ENGINES.JENKINS && !process.env.DD_CUSTOM_STAGE_ID) {
    return `Level '${CI_LEVELS.STAGE}' for Jenkins requires the Datadog plugin version to be >= 9.2`
  }

  if (level === CI_LEVELS.STEP && provider !== CI_ENGINES.GITHUB) {
    return `Level '${CI_LEVELS.STEP}' is only supported for provider [${CI_ENGINES.GITHUB}]`
  }

  return undefined
}

/**
 * Parses an additive, comma-separated `--level` value (e.g. "pipeline,stage").
 * Trims each member, drops empties, dedupes, sorts by span depth, and validates
 * every member (known value + provider support). Returns the parsed levels or,
 * if anything is invalid or empty, a single aggregated error message.
 */
export const parseLevels = (input: string | undefined): {levels: CILevel[]; error?: string} => {
  const parts = (input ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0)

  const unique = uniq(parts)

  if (unique.length === 0) {
    return {levels: [], error: `Level must be one of [${VALID_LEVELS.join(', ')}]`}
  }

  const errors = uniq(unique.map((p) => validateLevel(p)).filter((e): e is string => Boolean(e)))
  if (errors.length > 0) {
    return {levels: [], error: errors.join('; ')}
  }

  const levels = (unique as CILevel[]).sort((a, b) => LEVEL_TO_NUMBER[a] - LEVEL_TO_NUMBER[b])

  return {levels}
}

export const githubWellKnownDiagnosticDirsUnix = [
  '/home/runner/_diag',
  '/home/runner/actions-runner/_diag', // for self-hosted
  '/opt/actions-runner/_diag', // self-hosted in some cases
]
export const githubWellKnownDiagnosticDirsWin = [
  'C:/actions-runner/_diag', // for self-hosted
]

// Glob patterns covering layouts that namespace `_diag` under one or two
// intermediate directories. This includes both observed SaaS layouts
// (<runnerRoot>/cached/_diag pre-2.334.0, <runnerRoot>/cached/<version>/_diag
// since v2.334.0) and hypothetical future layouts that follow the same shape
// without a `cached` wrapper (e.g. <runnerRoot>/<version>/_diag). Depth is
// bounded on purpose: `*` matches a single segment, so no filesystem walk.
export const githubWellKnownDiagnosticDirPatternsUnix = [
  '/home/runner/actions-runner/*/_diag',
  '/home/runner/actions-runner/*/*/_diag',
]
export const githubWellKnownDiagnosticDirPatternsWin = ['C:/actions-runner/*/_diag', 'C:/actions-runner/*/*/_diag']

// Keep worker-log resolution aligned with ci-visibility/src/github.ts.
// Shared fixtures in __tests__/ci-visibility-parity.test.ts compare both implementations.
const githubJobDisplayNameRegex = /"jobDisplayName":\s*"((?:[^"\\]|\\.)*)"/

/**
 * Properly unescape a JSON string value by leveraging JSON.parse
 * Handles all JSON escape sequences: \", \\, \n, \r, \t, \f, \b, \uXXXX
 *
 * @param str - The JSON-escaped string (without surrounding quotes)
 * @returns The unescaped string
 */
const unescapeJsonString = (str: string): string => {
  try {
    return JSON.parse('"' + str + '"')
  } catch (e) {
    // If JSON.parse fails, return as-is
    // This handles edge cases where the string might be malformed
    return str
  }
}

const uniq = <T>(items: T[]): T[] => Array.from(new Set(items))

/**
 * GitHub runner diagnostic logs live under the runner installation directory in `_diag`.
 * On many runners, we can derive the installation directory from RUNNER_TEMP:
 *   <runnerRoot>/_work/_temp  ->  <runnerRoot>/_diag
 *
 * This is much more robust than relying on hardcoded paths, especially on self-hosted runners
 * and GHES environments where the runner may be installed under arbitrary directories/users.
 */
const getGithubDiagnosticDirsFromEnv = (): string[] => {
  const dirs: string[] = []

  const runnerTemp = process.env.RUNNER_TEMP
  if (runnerTemp) {
    // RUNNER_TEMP is typically: <runnerRoot>/_work/_temp
    const runnerRoot = upath.resolve(runnerTemp, '..', '..')
    // Bounded-depth patterns cover every runner layout we've observed
    // (including cached/<version>/_diag) without assuming a `cached` wrapper
    // and without walking the whole tree.
    dirs.push(`${runnerRoot}/*/_diag`)
    dirs.push(`${runnerRoot}/*/*/_diag`)
    dirs.push(upath.join(runnerRoot, '_diag'))
    dirs.push(`${runnerRoot}/actions-runner/*/_diag`)
    dirs.push(`${runnerRoot}/actions-runner/*/*/_diag`)
    dirs.push(upath.join(runnerRoot, 'actions-runner', '_diag'))
  }

  const home = process.env.HOME
  if (home) {
    dirs.push(upath.join(home, '_diag'))
    dirs.push(upath.join(home, 'actions-runner', '_diag'))
  }

  return uniq(dirs.filter(Boolean))
}

/**
 * Expands a mixed list of literal directories and glob patterns into concrete
 * directories. Literals pass through unchanged (existence is checked later).
 */
const expandDiagnosticDirCandidates = (candidates: string[]): string[] => {
  const expanded: string[] = []
  for (const candidate of candidates) {
    if (hasMagic(candidate)) {
      try {
        expanded.push(...globSync(candidate))
      } catch {
        // If the glob walk fails for any reason (permissions, etc.), skip.
      }
    } else {
      expanded.push(candidate)
    }
  }

  return uniq(expanded)
}

// Receives a string with the form 'John Doe <john.doe@gmail.com>'
// and returns { name: 'John Doe', email: 'john.doe@gmail.com' }
const parseEmailAndName = (emailAndName: string | undefined) => {
  if (!emailAndName) {
    return {name: '', email: ''}
  }
  let name = ''
  let email = ''
  const matchNameAndEmail = emailAndName.match(/(?:"?([^"]*)"?\s)?(?:<?(.+@[^>]+)>?)/)
  if (matchNameAndEmail) {
    name = matchNameAndEmail[1]
    email = matchNameAndEmail[2]
  }

  return {name, email}
}

const resolveTilde = (filePath: string | undefined) => {
  if (!filePath || typeof filePath !== 'string') {
    return ''
  }
  // '~/folder/path' or '~'
  if (filePath[0] === '~' && (filePath[1] === '/' || filePath.length === 1)) {
    return filePath.replace('~', process.env.HOME ?? '')
  }

  return filePath
}

export const getCISpanTags = (fallbackGithubJobName?: string, fallbackGithubJobID?: string): SpanTags | undefined => {
  const env = process.env
  let tags: SpanTags = {}

  if (env.DRONE) {
    const {
      DRONE_BUILD_NUMBER,
      DRONE_BUILD_LINK,
      DRONE_STEP_NAME,
      DRONE_STAGE_NAME,
      DRONE_WORKSPACE,
      DRONE_GIT_HTTP_URL,
      DRONE_COMMIT_SHA,
      DRONE_BRANCH,
      DRONE_TAG,
      DRONE_COMMIT_AUTHOR_NAME,
      DRONE_COMMIT_AUTHOR_EMAIL,
      DRONE_COMMIT_MESSAGE,
      DRONE_PULL_REQUEST,
      DRONE_TARGET_BRANCH,
    } = env
    tags = {
      [CI_PROVIDER_NAME]: 'drone',
      [CI_PIPELINE_NUMBER]: DRONE_BUILD_NUMBER,
      [CI_PIPELINE_URL]: DRONE_BUILD_LINK,
      [CI_JOB_NAME]: DRONE_STEP_NAME,
      [CI_STAGE_NAME]: DRONE_STAGE_NAME,
      [CI_WORKSPACE_PATH]: DRONE_WORKSPACE,
      [GIT_REPOSITORY_URL]: DRONE_GIT_HTTP_URL,
      [GIT_SHA]: DRONE_COMMIT_SHA,
      [GIT_BRANCH]: DRONE_BRANCH,
      [GIT_TAG]: DRONE_TAG,
      [GIT_COMMIT_AUTHOR_NAME]: DRONE_COMMIT_AUTHOR_NAME,
      [GIT_COMMIT_AUTHOR_EMAIL]: DRONE_COMMIT_AUTHOR_EMAIL,
      [GIT_COMMIT_MESSAGE]: DRONE_COMMIT_MESSAGE,
    }

    if (DRONE_PULL_REQUEST) {
      tags[PR_NUMBER] = DRONE_PULL_REQUEST
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = DRONE_TARGET_BRANCH
    }
  }

  if (env.CIRCLECI) {
    const {
      CIRCLE_BUILD_NUM,
      CIRCLE_WORKFLOW_ID,
      CIRCLE_PROJECT_REPONAME,
      CIRCLE_BUILD_URL,
      CIRCLE_WORKING_DIRECTORY,
      CIRCLE_BRANCH,
      CIRCLE_TAG,
      CIRCLE_SHA1,
      CIRCLE_REPOSITORY_URL,
      CIRCLE_JOB,
      CIRCLE_PR_NUMBER,
      CIRCLE_PULL_REQUEST,
    } = env

    const pipelineUrl = `https://app.circleci.com/pipelines/workflows/${CIRCLE_WORKFLOW_ID}`

    tags = {
      [CI_JOB_URL]: CIRCLE_BUILD_URL,
      [CI_JOB_ID]: CIRCLE_BUILD_NUM,
      [CI_PIPELINE_ID]: CIRCLE_WORKFLOW_ID,
      [CI_PIPELINE_NAME]: CIRCLE_PROJECT_REPONAME,
      [CI_PIPELINE_URL]: pipelineUrl,
      [CI_JOB_NAME]: CIRCLE_JOB,
      [CI_PROVIDER_NAME]: CI_ENGINES.CIRCLECI,
      [CI_WORKSPACE_PATH]: CIRCLE_WORKING_DIRECTORY,
      [GIT_SHA]: CIRCLE_SHA1,
      [GIT_REPOSITORY_URL]: CIRCLE_REPOSITORY_URL,
      [GIT_TAG]: CIRCLE_TAG,
      [GIT_BRANCH]: CIRCLE_BRANCH,
      [CI_ENV_VARS]: JSON.stringify({
        CIRCLE_WORKFLOW_ID,
        // Snapshots are generated automatically and are sort sensitive
        CIRCLE_BUILD_NUM,
      }),
    }

    if (CIRCLE_PR_NUMBER || CIRCLE_PULL_REQUEST) {
      tags[PR_NUMBER] = CIRCLE_PR_NUMBER || CIRCLE_PULL_REQUEST?.split('/').pop()
    }
  }

  if (env.TRAVIS) {
    const {
      TRAVIS_PULL_REQUEST_BRANCH,
      TRAVIS_BRANCH,
      TRAVIS_COMMIT,
      TRAVIS_REPO_SLUG,
      TRAVIS_TAG,
      TRAVIS_JOB_WEB_URL,
      TRAVIS_BUILD_ID,
      TRAVIS_BUILD_NUMBER,
      TRAVIS_BUILD_WEB_URL,
      TRAVIS_BUILD_DIR,
      TRAVIS_COMMIT_MESSAGE,
      TRAVIS_EVENT_TYPE,
      TRAVIS_PULL_REQUEST,
      TRAVIS_PULL_REQUEST_SHA,
    } = env
    tags = {
      [CI_JOB_URL]: TRAVIS_JOB_WEB_URL,
      [CI_PIPELINE_ID]: TRAVIS_BUILD_ID,
      [CI_PIPELINE_NAME]: TRAVIS_REPO_SLUG,
      [CI_PIPELINE_NUMBER]: TRAVIS_BUILD_NUMBER,
      [CI_PIPELINE_URL]: TRAVIS_BUILD_WEB_URL,
      [CI_PROVIDER_NAME]: CI_ENGINES.TRAVIS,
      [CI_WORKSPACE_PATH]: TRAVIS_BUILD_DIR,
      [GIT_SHA]: TRAVIS_COMMIT,
      [GIT_TAG]: TRAVIS_TAG,
      [GIT_BRANCH]: TRAVIS_PULL_REQUEST_BRANCH || TRAVIS_BRANCH,
      [GIT_REPOSITORY_URL]: `https://github.com/${TRAVIS_REPO_SLUG}.git`,
      [GIT_COMMIT_MESSAGE]: TRAVIS_COMMIT_MESSAGE,
    }

    if (TRAVIS_EVENT_TYPE === 'pull_request') {
      tags[PR_NUMBER] = TRAVIS_PULL_REQUEST
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = normalizeRef(TRAVIS_BRANCH)
      tags[GIT_HEAD_SHA] = TRAVIS_PULL_REQUEST_SHA
      if (/^\d+$/.test(TRAVIS_PULL_REQUEST || '') && isValidGitSha(TRAVIS_COMMIT)) {
        tags[CI_GIT_MERGE_COMMIT_SHA] = TRAVIS_COMMIT
      }
    }
  }

  if (env.GITLAB_CI) {
    const {
      CI_PIPELINE_ID: GITLAB_CI_PIPELINE_ID,
      CI_PROJECT_PATH,
      CI_PIPELINE_IID,
      CI_PIPELINE_URL: GITLAB_CI_PIPELINE_URL,
      CI_PROJECT_DIR,
      CI_COMMIT_REF_NAME,
      CI_COMMIT_TAG,
      CI_COMMIT_SHA,
      CI_REPOSITORY_URL,
      CI_JOB_URL: GITLAB_CI_JOB_URL,
      CI_JOB_STAGE,
      CI_JOB_NAME: GITLAB_CI_JOB_NAME,
      CI_COMMIT_MESSAGE,
      CI_COMMIT_TIMESTAMP,
      CI_COMMIT_AUTHOR,
      CI_JOB_ID: GITLAB_CI_JOB_ID,
      CI_PROJECT_URL: GITLAB_CI_PROJECT_URL,
      CI_RUNNER_ID,
      CI_RUNNER_TAGS,
      CI_MERGE_REQUEST_IID,
      CI_MERGE_REQUEST_EVENT_TYPE,
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME,
      CI_MERGE_REQUEST_SOURCE_BRANCH_SHA,
      CI_MERGE_REQUEST_DIFF_BASE_SHA,
      CI_MERGE_REQUEST_TARGET_BRANCH_SHA,
    } = env

    const {name, email} = parseEmailAndName(CI_COMMIT_AUTHOR)

    tags = {
      [CI_JOB_NAME]: GITLAB_CI_JOB_NAME,
      [CI_JOB_URL]: GITLAB_CI_JOB_URL,
      [CI_JOB_ID]: GITLAB_CI_JOB_ID,
      [CI_PIPELINE_ID]: GITLAB_CI_PIPELINE_ID,
      [CI_PIPELINE_NAME]: CI_PROJECT_PATH,
      [CI_PIPELINE_NUMBER]: CI_PIPELINE_IID,
      [CI_PIPELINE_URL]: GITLAB_CI_PIPELINE_URL,
      [CI_PROVIDER_NAME]: CI_ENGINES.GITLAB,
      [CI_WORKSPACE_PATH]: CI_PROJECT_DIR,
      [CI_STAGE_NAME]: CI_JOB_STAGE,
      [GIT_BRANCH]: CI_COMMIT_REF_NAME,
      [GIT_SHA]: CI_COMMIT_SHA,
      [GIT_REPOSITORY_URL]: CI_REPOSITORY_URL,
      [GIT_TAG]: CI_COMMIT_TAG,
      [GIT_COMMIT_MESSAGE]: CI_COMMIT_MESSAGE,
      [GIT_COMMIT_AUTHOR_NAME]: name,
      [GIT_COMMIT_AUTHOR_EMAIL]: email,
      [GIT_COMMIT_AUTHOR_DATE]: CI_COMMIT_TIMESTAMP,
      [CI_ENV_VARS]: JSON.stringify({
        CI_PROJECT_URL: GITLAB_CI_PROJECT_URL,
        // Snapshots are generated automatically and are sort sensitive
        CI_PIPELINE_ID: GITLAB_CI_PIPELINE_ID,
        CI_JOB_ID: GITLAB_CI_JOB_ID,
      }),
      [CI_NODE_LABELS]: CI_RUNNER_TAGS,
      [CI_NODE_NAME]: CI_RUNNER_ID,
    }

    if (CI_MERGE_REQUEST_IID) {
      tags[PR_NUMBER] = CI_MERGE_REQUEST_IID
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = CI_MERGE_REQUEST_TARGET_BRANCH_NAME?.replace(/^refs\/heads\//, '')
      tags[GIT_PULL_REQUEST_BASE_BRANCH_SHA] = CI_MERGE_REQUEST_DIFF_BASE_SHA
      tags[GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA] = CI_MERGE_REQUEST_TARGET_BRANCH_SHA
      tags[GIT_HEAD_SHA] = CI_MERGE_REQUEST_SOURCE_BRANCH_SHA
      if (
        (CI_MERGE_REQUEST_EVENT_TYPE === 'merged_result' || CI_MERGE_REQUEST_EVENT_TYPE === 'merge_train') &&
        isValidGitSha(CI_COMMIT_SHA)
      ) {
        tags[CI_GIT_MERGE_COMMIT_SHA] = CI_COMMIT_SHA
      }
    }
  }

  if (env.GITHUB_ACTIONS || env.GITHUB_ACTION) {
    const {
      GITHUB_RUN_ID,
      GITHUB_WORKFLOW,
      GITHUB_RUN_NUMBER,
      GITHUB_WORKSPACE,
      GITHUB_HEAD_REF,
      GITHUB_JOB,
      GITHUB_REF,
      GITHUB_SHA,
      GITHUB_REPOSITORY,
      GITHUB_SERVER_URL,
      GITHUB_RUN_ATTEMPT,
      DD_GITHUB_JOB_NAME,
      GITHUB_BASE_REF,
      JOB_CHECK_RUN_ID,
    } = env
    const repositoryUrl = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git`
    let pipelineURL = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`

    // Some older versions of enterprise might not have this yet.
    if (GITHUB_RUN_ATTEMPT) {
      pipelineURL += `/attempts/${GITHUB_RUN_ATTEMPT}`
    }

    // GitHub exposes the numeric job ID via JOB_CHECK_RUN_ID. Prefer it over the
    // log-scraped fallback when available.
    const githubJobID = normalizeCheckRunId(JOB_CHECK_RUN_ID) ?? normalizeCheckRunId(fallbackGithubJobID)

    tags = {
      [CI_JOB_NAME]: GITHUB_JOB,
      [CI_JOB_ID]: githubJobID ?? GITHUB_JOB,
      [CI_JOB_URL]: filterSensitiveInfoFromRepository(
        githubJobID
          ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/job/${githubJobID}`
          : `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/commit/${GITHUB_SHA}/checks`
      ),
      [CI_PIPELINE_ID]: GITHUB_RUN_ID,
      [CI_PIPELINE_NAME]: GITHUB_WORKFLOW,
      [CI_PIPELINE_NUMBER]: GITHUB_RUN_NUMBER,
      [CI_PIPELINE_URL]: filterSensitiveInfoFromRepository(pipelineURL),
      [CI_PROVIDER_NAME]: CI_ENGINES.GITHUB,
      [CI_WORKSPACE_PATH]: GITHUB_WORKSPACE,
      [GIT_SHA]: GITHUB_SHA,
      [GIT_REPOSITORY_URL]: repositoryUrl,
      [GIT_BRANCH]: GITHUB_HEAD_REF || GITHUB_REF || '',
      [CI_ENV_VARS]: JSON.stringify({
        GITHUB_SERVER_URL: filterSensitiveInfoFromRepository(GITHUB_SERVER_URL),
        // Snapshots are generated automatically and are sort sensitive
        GITHUB_REPOSITORY,
        GITHUB_RUN_ID,
        GITHUB_RUN_ATTEMPT,
        DD_GITHUB_JOB_NAME: DD_GITHUB_JOB_NAME ?? fallbackGithubJobName,
      }),
    }

    if (/^refs\/pull\/\d+\/merge$/.test(GITHUB_REF || '') && isValidGitSha(GITHUB_SHA)) {
      tags[CI_GIT_MERGE_COMMIT_SHA] = GITHUB_SHA
    }

    if (GITHUB_BASE_REF) {
      // GITHUB_BASE_REF is defined if it's a pull_request or pull_request_target trigger
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = GITHUB_BASE_REF
      try {
        const eventPayload = getGitHubEventPayload()
        tags[GIT_HEAD_SHA] = eventPayload?.pull_request?.head?.sha
        tags[GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA] = eventPayload?.pull_request?.base?.sha
        tags[PR_NUMBER] = eventPayload?.pull_request?.number?.toString()
      } catch (e) {
        // ignore malformed event content
      }
    }
  }

  if (env.JENKINS_URL) {
    const {
      WORKSPACE,
      BUILD_TAG,
      JOB_NAME,
      BUILD_NUMBER,
      BUILD_URL,
      GIT_BRANCH: JENKINS_GIT_BRANCH,
      GIT_COMMIT,
      GIT_URL,
      GIT_URL_1,
      DD_CUSTOM_TRACE_ID,
      DD_CUSTOM_PARENT_ID,
      NODE_NAME,
      NODE_LABELS,
      CHANGE_ID,
      CHANGE_TARGET,
    } = env

    tags = {
      [CI_PIPELINE_ID]: BUILD_TAG,
      [CI_PIPELINE_NUMBER]: BUILD_NUMBER,
      [CI_PIPELINE_URL]: BUILD_URL,
      [CI_PROVIDER_NAME]: CI_ENGINES.JENKINS,
      [CI_WORKSPACE_PATH]: WORKSPACE,
      [GIT_SHA]: GIT_COMMIT,
      [GIT_REPOSITORY_URL]: GIT_URL || GIT_URL_1,
      [GIT_BRANCH]: JENKINS_GIT_BRANCH,
      [CI_NODE_NAME]: NODE_NAME,
      [CI_ENV_VARS]: JSON.stringify({
        DD_CUSTOM_TRACE_ID,
        DD_CUSTOM_PARENT_ID,
      }),
    }

    if (NODE_LABELS) {
      let nodeLabels
      try {
        nodeLabels = JSON.stringify(NODE_LABELS.split(' '))
        tags[CI_NODE_LABELS] = nodeLabels
      } catch (e) {
        // ignore errors
      }
    }

    let finalPipelineName = ''
    if (JOB_NAME) {
      // Job names can contain parameters, e.g. jobName/KEY1=VALUE1,KEY2=VALUE2/branchName
      const jobNameAndParams = JOB_NAME.split('/')
      if (jobNameAndParams.length > 1 && jobNameAndParams[1].includes('=')) {
        finalPipelineName = jobNameAndParams[0]
      } else {
        const normalizedBranch = normalizeRef(JENKINS_GIT_BRANCH)
        finalPipelineName = JOB_NAME.replace(`/${normalizedBranch}`, '')
      }
      tags[CI_PIPELINE_NAME] = finalPipelineName
    }

    if (CHANGE_ID) {
      tags[PR_NUMBER] = CHANGE_ID
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = CHANGE_TARGET
    }
  }

  if (env.BUILDKITE) {
    const {
      BUILDKITE_AGENT_ID,
      BUILDKITE_BRANCH,
      BUILDKITE_COMMIT,
      BUILDKITE_REPO,
      BUILDKITE_TAG,
      BUILDKITE_BUILD_ID,
      BUILDKITE_PIPELINE_SLUG,
      BUILDKITE_PIPELINE_NAME,
      BUILDKITE_BUILD_NUMBER,
      BUILDKITE_BUILD_URL,
      BUILDKITE_JOB_ID,
      BUILDKITE_BUILD_CHECKOUT_PATH,
      BUILDKITE_BUILD_AUTHOR,
      BUILDKITE_BUILD_AUTHOR_EMAIL,
      BUILDKITE_MESSAGE,
      BUILDKITE_PULL_REQUEST,
      BUILDKITE_PULL_REQUEST_BASE_BRANCH,
    } = env

    const extraTags = Object.keys(env)
      .filter((envVar) => envVar.startsWith('BUILDKITE_AGENT_META_DATA_'))
      .map((metadataKey) => {
        const key = metadataKey.replace('BUILDKITE_AGENT_META_DATA_', '').toLowerCase()

        return `${key}:${env[metadataKey]}`
      })

    tags = {
      [CI_NODE_NAME]: BUILDKITE_AGENT_ID,
      [CI_PROVIDER_NAME]: CI_ENGINES.BUILDKITE,
      [CI_PIPELINE_ID]: BUILDKITE_BUILD_ID,
      [CI_PIPELINE_NAME]: BUILDKITE_PIPELINE_SLUG,
      [CI_PIPELINE_DISPLAY_NAME]: BUILDKITE_PIPELINE_NAME,
      [CI_PIPELINE_NUMBER]: BUILDKITE_BUILD_NUMBER,
      [CI_PIPELINE_URL]: BUILDKITE_BUILD_URL,
      [CI_JOB_URL]: `${BUILDKITE_BUILD_URL}#${BUILDKITE_JOB_ID}`,
      [CI_JOB_ID]: BUILDKITE_JOB_ID,
      [GIT_SHA]: BUILDKITE_COMMIT,
      [CI_WORKSPACE_PATH]: BUILDKITE_BUILD_CHECKOUT_PATH,
      [GIT_REPOSITORY_URL]: BUILDKITE_REPO,
      [GIT_TAG]: BUILDKITE_TAG,
      [GIT_BRANCH]: BUILDKITE_BRANCH,
      [GIT_COMMIT_AUTHOR_NAME]: BUILDKITE_BUILD_AUTHOR,
      [GIT_COMMIT_AUTHOR_EMAIL]: BUILDKITE_BUILD_AUTHOR_EMAIL,
      [GIT_COMMIT_MESSAGE]: BUILDKITE_MESSAGE,
      [CI_ENV_VARS]: JSON.stringify({
        BUILDKITE_BUILD_ID,
        BUILDKITE_JOB_ID,
      }),
    }
    if (extraTags.length) {
      tags[CI_NODE_LABELS] = JSON.stringify(extraTags)
    }

    if (BUILDKITE_PULL_REQUEST && BUILDKITE_PULL_REQUEST !== 'false') {
      tags[PR_NUMBER] = BUILDKITE_PULL_REQUEST
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = BUILDKITE_PULL_REQUEST_BASE_BRANCH
    }
  }

  if (env.BITRISE_BUILD_SLUG) {
    const {
      BITRISE_GIT_COMMIT,
      GIT_CLONE_COMMIT_HASH,
      BITRISEIO_GIT_BRANCH_DEST,
      BITRISE_GIT_BRANCH,
      BITRISE_BUILD_SLUG,
      BITRISE_TRIGGERED_WORKFLOW_ID,
      BITRISE_BUILD_NUMBER,
      BITRISE_BUILD_URL,
      BITRISE_SOURCE_DIR,
      GIT_REPOSITORY_URL: BITRISE_GIT_REPOSITORY_URL,
      BITRISE_GIT_TAG,
      BITRISE_GIT_MESSAGE,
      BITRISE_PULL_REQUEST,
    } = env

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.BITRISE,
      [CI_PIPELINE_ID]: BITRISE_BUILD_SLUG,
      [CI_PIPELINE_NAME]: BITRISE_TRIGGERED_WORKFLOW_ID,
      [CI_PIPELINE_NUMBER]: BITRISE_BUILD_NUMBER,
      [CI_PIPELINE_URL]: BITRISE_BUILD_URL,
      [GIT_SHA]: BITRISE_GIT_COMMIT || GIT_CLONE_COMMIT_HASH,
      [GIT_REPOSITORY_URL]: BITRISE_GIT_REPOSITORY_URL,
      [CI_WORKSPACE_PATH]: BITRISE_SOURCE_DIR,
      [GIT_TAG]: BITRISE_GIT_TAG,
      [GIT_BRANCH]: BITRISE_GIT_BRANCH,
      [GIT_COMMIT_MESSAGE]: BITRISE_GIT_MESSAGE,
    }

    if (BITRISE_PULL_REQUEST) {
      tags[PR_NUMBER] = BITRISE_PULL_REQUEST
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = BITRISEIO_GIT_BRANCH_DEST
    }
  }

  if (env.BITBUCKET_COMMIT) {
    const {
      BITBUCKET_REPO_FULL_NAME,
      BITBUCKET_BUILD_NUMBER,
      BITBUCKET_BRANCH,
      BITBUCKET_COMMIT,
      BITBUCKET_GIT_SSH_ORIGIN,
      BITBUCKET_GIT_HTTP_ORIGIN,
      BITBUCKET_TAG,
      BITBUCKET_PIPELINE_UUID,
      BITBUCKET_PR_ID,
      BITBUCKET_PR_DESTINATION_BRANCH,
      BITBUCKET_PR_DESTINATION_COMMIT,
      BITBUCKET_CLONE_DIR,
    } = env

    const url = `https://bitbucket.org/${BITBUCKET_REPO_FULL_NAME}/addon/pipelines/home#!/results/${BITBUCKET_BUILD_NUMBER}`

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.BITBUCKET,
      [GIT_SHA]: BITBUCKET_COMMIT,
      [CI_PIPELINE_NUMBER]: BITBUCKET_BUILD_NUMBER,
      [CI_PIPELINE_NAME]: BITBUCKET_REPO_FULL_NAME,
      [CI_JOB_URL]: url,
      [CI_PIPELINE_URL]: url,
      [GIT_BRANCH]: BITBUCKET_BRANCH,
      [GIT_TAG]: BITBUCKET_TAG,
      [GIT_REPOSITORY_URL]: BITBUCKET_GIT_SSH_ORIGIN || BITBUCKET_GIT_HTTP_ORIGIN,
      [CI_WORKSPACE_PATH]: BITBUCKET_CLONE_DIR,
      [CI_PIPELINE_ID]: BITBUCKET_PIPELINE_UUID && BITBUCKET_PIPELINE_UUID.replace(/{|}/gm, ''),
    }

    if (BITBUCKET_PR_ID) {
      tags[PR_NUMBER] = BITBUCKET_PR_ID
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = BITBUCKET_PR_DESTINATION_BRANCH
      if (BITBUCKET_PR_DESTINATION_COMMIT) {
        tags[GIT_PULL_REQUEST_BASE_BRANCH_SHA] = BITBUCKET_PR_DESTINATION_COMMIT
      }
    }
  }

  if (env.CF_BUILD_ID) {
    const {
      CF_BUILD_ID,
      CF_PIPELINE_NAME,
      CF_BUILD_URL,
      CF_STEP_NAME,
      CF_BRANCH,
      CF_PULL_REQUEST_ID,
      CF_PULL_REQUEST_NUMBER,
      CF_PULL_REQUEST_TARGET,
    } = env

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.CODEFRESH,
      [CI_PIPELINE_ID]: CF_BUILD_ID,
      [CI_PIPELINE_URL]: CF_BUILD_URL,
      [CI_PIPELINE_NAME]: CF_PIPELINE_NAME,
      [CI_JOB_NAME]: CF_STEP_NAME,
      [GIT_BRANCH]: CF_BRANCH,
      [CI_ENV_VARS]: JSON.stringify({CF_BUILD_ID}),
    }

    const isTag = CF_BRANCH && CF_BRANCH.includes('tags/')
    const refKey = isTag ? GIT_TAG : GIT_BRANCH
    const ref = normalizeRef(CF_BRANCH)

    tags[refKey] = ref

    if (CF_PULL_REQUEST_NUMBER || CF_PULL_REQUEST_ID) {
      tags[PR_NUMBER] = CF_PULL_REQUEST_NUMBER || CF_PULL_REQUEST_ID
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = CF_PULL_REQUEST_TARGET
    }
  }

  if (env.TEAMCITY_VERSION) {
    const {BUILD_URL, TEAMCITY_BUILDCONF_NAME, TEAMCITY_PULLREQUEST_NUMBER, TEAMCITY_PULLREQUEST_TARGET_BRANCH} = env

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.TEAMCITY,
      [CI_JOB_URL]: BUILD_URL,
      [CI_JOB_NAME]: TEAMCITY_BUILDCONF_NAME,
    }

    if (TEAMCITY_PULLREQUEST_NUMBER) {
      tags[PR_NUMBER] = TEAMCITY_PULLREQUEST_NUMBER
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = TEAMCITY_PULLREQUEST_TARGET_BRANCH
    }
  }

  if (env.TF_BUILD) {
    const {
      BUILD_SOURCESDIRECTORY,
      BUILD_BUILDID,
      BUILD_DEFINITIONNAME,
      SYSTEM_TEAMFOUNDATIONSERVERURI,
      SYSTEM_TEAMPROJECTID,
      SYSTEM_JOBID,
      SYSTEM_TASKINSTANCEID,
      SYSTEM_PULLREQUEST_SOURCEBRANCH,
      BUILD_SOURCEBRANCH,
      BUILD_SOURCEBRANCHNAME,
      SYSTEM_PULLREQUEST_PULLREQUESTNUMBER,
      SYSTEM_PULLREQUEST_SOURCECOMMITID,
      SYSTEM_PULLREQUEST_SOURCEREPOSITORYURI,
      SYSTEM_PULLREQUEST_TARGETBRANCH,
      BUILD_REPOSITORY_URI,
      BUILD_SOURCEVERSION,
      BUILD_REASON,
      BUILD_REQUESTEDFORID,
      BUILD_REQUESTEDFOREMAIL,
      BUILD_SOURCEVERSIONMESSAGE,
      SYSTEM_STAGEDISPLAYNAME,
      SYSTEM_JOBDISPLAYNAME,
    } = env

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.AZURE,
      [CI_PIPELINE_ID]: BUILD_BUILDID,
      [CI_PIPELINE_NAME]: BUILD_DEFINITIONNAME,
      [CI_PIPELINE_NUMBER]: BUILD_BUILDID,
      [GIT_SHA]: SYSTEM_PULLREQUEST_SOURCECOMMITID || BUILD_SOURCEVERSION,
      [GIT_HEAD_SHA]: SYSTEM_PULLREQUEST_SOURCECOMMITID,
      [CI_WORKSPACE_PATH]: BUILD_SOURCESDIRECTORY,
      [GIT_REPOSITORY_URL]: SYSTEM_PULLREQUEST_SOURCEREPOSITORYURI || BUILD_REPOSITORY_URI,
      [GIT_BRANCH]: SYSTEM_PULLREQUEST_SOURCEBRANCH || BUILD_SOURCEBRANCH || BUILD_SOURCEBRANCHNAME,
      [GIT_COMMIT_AUTHOR_NAME]: BUILD_REQUESTEDFORID,
      [GIT_COMMIT_AUTHOR_EMAIL]: BUILD_REQUESTEDFOREMAIL,
      [GIT_COMMIT_MESSAGE]: BUILD_SOURCEVERSIONMESSAGE,
      [CI_STAGE_NAME]: SYSTEM_STAGEDISPLAYNAME,
      [CI_JOB_NAME]: SYSTEM_JOBDISPLAYNAME,
      [CI_JOB_ID]: SYSTEM_JOBID,
      [CI_ENV_VARS]: JSON.stringify({
        SYSTEM_TEAMPROJECTID,
        BUILD_BUILDID,
        SYSTEM_JOBID,
      }),
    }

    if (SYSTEM_TEAMFOUNDATIONSERVERURI && SYSTEM_TEAMPROJECTID && BUILD_BUILDID) {
      const baseUrl = `${SYSTEM_TEAMFOUNDATIONSERVERURI}${SYSTEM_TEAMPROJECTID}/_build/results?buildId=${BUILD_BUILDID}`
      const pipelineUrl = baseUrl
      const jobUrl = `${baseUrl}&view=logs&j=${SYSTEM_JOBID}&t=${SYSTEM_TASKINSTANCEID}`

      tags = {
        ...tags,
        [CI_PIPELINE_URL]: pipelineUrl,
        [CI_JOB_URL]: jobUrl,
      }
    }

    if (
      BUILD_REASON === 'PullRequest' &&
      /^refs\/pull\/\d+\/merge$/.test(BUILD_SOURCEBRANCH || '') &&
      isValidGitSha(BUILD_SOURCEVERSION)
    ) {
      tags[CI_GIT_MERGE_COMMIT_SHA] = BUILD_SOURCEVERSION
    }

    if (SYSTEM_PULLREQUEST_PULLREQUESTNUMBER) {
      tags[PR_NUMBER] = SYSTEM_PULLREQUEST_PULLREQUESTNUMBER
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = SYSTEM_PULLREQUEST_TARGETBRANCH?.replace('refs/heads/', '')
    }
  }

  if (env.APPVEYOR) {
    const {
      APPVEYOR_REPO_NAME,
      APPVEYOR_REPO_PROVIDER,
      APPVEYOR_BUILD_FOLDER,
      APPVEYOR_BUILD_ID,
      APPVEYOR_BUILD_NUMBER,
      APPVEYOR_REPO_COMMIT,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT,
      APPVEYOR_PULL_REQUEST_HEAD_REPO_BRANCH,
      APPVEYOR_PULL_REQUEST_NUMBER,
      APPVEYOR_REPO_BRANCH,
      APPVEYOR_REPO_TAG_NAME,
      APPVEYOR_REPO_COMMIT_AUTHOR,
      APPVEYOR_REPO_COMMIT_AUTHOR_EMAIL,
      APPVEYOR_REPO_COMMIT_MESSAGE,
      APPVEYOR_REPO_COMMIT_MESSAGE_EXTENDED,
    } = env

    const pipelineUrl = `https://ci.appveyor.com/project/${APPVEYOR_REPO_NAME}/builds/${APPVEYOR_BUILD_ID}`

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.APPVEYOR,
      [CI_PIPELINE_URL]: pipelineUrl,
      [CI_PIPELINE_ID]: APPVEYOR_BUILD_ID,
      [CI_PIPELINE_NAME]: APPVEYOR_REPO_NAME,
      [CI_PIPELINE_NUMBER]: APPVEYOR_BUILD_NUMBER,
      [CI_JOB_URL]: pipelineUrl,
      [CI_WORKSPACE_PATH]: APPVEYOR_BUILD_FOLDER,
      [GIT_COMMIT_AUTHOR_NAME]: APPVEYOR_REPO_COMMIT_AUTHOR,
      [GIT_COMMIT_AUTHOR_EMAIL]: APPVEYOR_REPO_COMMIT_AUTHOR_EMAIL,
      [GIT_COMMIT_MESSAGE]: `${APPVEYOR_REPO_COMMIT_MESSAGE || ''}\n${APPVEYOR_REPO_COMMIT_MESSAGE_EXTENDED || ''}`,
    }

    if (APPVEYOR_REPO_PROVIDER === 'github') {
      tags = {
        ...tags,
        [GIT_REPOSITORY_URL]: `https://github.com/${APPVEYOR_REPO_NAME}.git`,
        [GIT_SHA]: APPVEYOR_REPO_COMMIT,
        [GIT_TAG]: APPVEYOR_REPO_TAG_NAME,
        [GIT_BRANCH]: APPVEYOR_PULL_REQUEST_HEAD_REPO_BRANCH || APPVEYOR_REPO_BRANCH,
      }
      if (
        /^\d+$/.test(APPVEYOR_PULL_REQUEST_NUMBER || '') &&
        isValidGitSha(APPVEYOR_REPO_COMMIT) &&
        isValidGitSha(APPVEYOR_PULL_REQUEST_HEAD_COMMIT) &&
        APPVEYOR_REPO_COMMIT.toLowerCase() !== APPVEYOR_PULL_REQUEST_HEAD_COMMIT.toLowerCase()
      ) {
        tags[CI_GIT_MERGE_COMMIT_SHA] = APPVEYOR_REPO_COMMIT
      }
    }

    if (APPVEYOR_PULL_REQUEST_HEAD_REPO_BRANCH) {
      tags[PR_NUMBER] = APPVEYOR_PULL_REQUEST_NUMBER
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = normalizeRef(APPVEYOR_REPO_BRANCH)
      tags[GIT_HEAD_SHA] = APPVEYOR_PULL_REQUEST_HEAD_COMMIT
    }
  }

  if (env.BUDDY) {
    const {
      BUDDY_PIPELINE_NAME,
      BUDDY_PIPELINE_ID,
      BUDDY_EXECUTION_ID,
      BUDDY_SCM_URL,
      BUDDY_EXECUTION_BRANCH,
      BUDDY_EXECUTION_TAG,
      BUDDY_EXECUTION_REVISION,
      BUDDY_EXECUTION_URL,
      BUDDY_EXECUTION_REVISION_MESSAGE,
      BUDDY_EXECUTION_REVISION_COMMITTER_NAME,
      BUDDY_EXECUTION_REVISION_COMMITTER_EMAIL,
      BUDDY_RUN_PR_NO,
      BUDDY_RUN_PR_BASE_BRANCH,
    } = env

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.BUDDY,
      [CI_PIPELINE_ID]: `${BUDDY_PIPELINE_ID || ''}/${BUDDY_EXECUTION_ID || ''}`,
      [CI_PIPELINE_NAME]: BUDDY_PIPELINE_NAME,
      [CI_PIPELINE_NUMBER]: `${BUDDY_EXECUTION_ID || ''}`, // gets parsed to int again later using parsePipelineNumber
      [CI_PIPELINE_URL]: BUDDY_EXECUTION_URL,
      [GIT_SHA]: BUDDY_EXECUTION_REVISION,
      [GIT_BRANCH]: BUDDY_EXECUTION_BRANCH,
      [GIT_TAG]: BUDDY_EXECUTION_TAG,
      [GIT_REPOSITORY_URL]: BUDDY_SCM_URL,
      [GIT_COMMIT_MESSAGE]: BUDDY_EXECUTION_REVISION_MESSAGE,
      [GIT_COMMIT_COMMITTER_EMAIL]: BUDDY_EXECUTION_REVISION_COMMITTER_EMAIL,
      [GIT_COMMIT_COMMITTER_NAME]: BUDDY_EXECUTION_REVISION_COMMITTER_NAME,
    }

    if (BUDDY_RUN_PR_NO) {
      tags[PR_NUMBER] = BUDDY_RUN_PR_NO
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = BUDDY_RUN_PR_BASE_BRANCH
    }
  }

  if (env.CODEBUILD_INITIATOR?.startsWith('codepipeline')) {
    const {
      CODEBUILD_BUILD_ARN,
      DD_ACTION_EXECUTION_ID,
      DD_PIPELINE_EXECUTION_ID,
      CODEBUILD_SOURCE_VERSION,
      CODEBUILD_RESOLVED_SOURCE_VERSION,
      CODEBUILD_WEBHOOK_BASE_REF,
    } = env

    tags = {
      [CI_PROVIDER_NAME]: CI_ENGINES.AWSCODEPIPELINE,
      [CI_JOB_ID]: DD_ACTION_EXECUTION_ID,
      [CI_PIPELINE_ID]: DD_PIPELINE_EXECUTION_ID,
      [CI_ENV_VARS]: JSON.stringify({CODEBUILD_BUILD_ARN, DD_PIPELINE_EXECUTION_ID, DD_ACTION_EXECUTION_ID}),
    }

    const prMatch = (CODEBUILD_SOURCE_VERSION ?? '').match(/^pr\/(\d+)$/)
    if (prMatch) {
      tags[PR_NUMBER] = prMatch?.[1]
      tags[GIT_PULL_REQUEST_BASE_BRANCH] = CODEBUILD_WEBHOOK_BASE_REF
      tags[GIT_HEAD_SHA] = CODEBUILD_RESOLVED_SOURCE_VERSION
    }
  }

  if (tags[CI_WORKSPACE_PATH]) {
    tags[CI_WORKSPACE_PATH] = resolveTilde(tags[CI_WORKSPACE_PATH])
  }
  if (tags[GIT_REPOSITORY_URL]) {
    tags[GIT_REPOSITORY_URL] = filterSensitiveInfoFromRepository(tags[GIT_REPOSITORY_URL])
  }

  if (tags[GIT_TAG]) {
    tags[GIT_TAG] = normalizeRef(tags[GIT_TAG])
  }

  if (tags[GIT_BRANCH]) {
    // Here we handle the case where GIT_BRANCH actually contains a tag
    const branch = tags[GIT_BRANCH] || ''
    if (branch.startsWith('tags/') || branch.includes('/tags/')) {
      if (!tags[GIT_TAG]) {
        tags[GIT_TAG] = normalizeRef(branch)
      }
      tags[GIT_BRANCH] = ''
    } else {
      tags[GIT_BRANCH] = normalizeRef(branch)
    }
  }

  for (const shaTag of [
    GIT_SHA,
    GIT_HEAD_SHA,
    GIT_PULL_REQUEST_BASE_BRANCH_SHA,
    GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
    CI_GIT_MERGE_COMMIT_SHA,
  ] as const) {
    tags[shaTag] = normalizeGitSha(tags[shaTag])
  }

  return removeEmptyValues(tags)
}

export const getCIMetadata = (tagSizeLimits?: {[key in keyof SpanTags]?: number}): Metadata | undefined => {
  const tags = {
    ...getCISpanTags(),
    ...getUserCISpanTags(),
    ...getUserGitSpanTags(),
  }

  if (!tags || !Object.keys(tags).length) {
    return
  }

  if (tagSizeLimits) {
    for (const key of Object.keys(tagSizeLimits)) {
      const tagToLimit = key as SpanTag
      const originalTag = tags[tagToLimit]
      if (originalTag) {
        tags[tagToLimit] = originalTag.substring(0, tagSizeLimits[tagToLimit])
      }
    }
  }

  const metadata: Metadata = {
    ci: removeUndefinedValues({
      job: removeUndefinedValues({
        id: tags[CI_JOB_ID],
        name: tags[CI_JOB_NAME],
        url: tags[CI_JOB_URL],
      }),
      pipeline: removeUndefinedValues({
        id: tags[CI_PIPELINE_ID],
        name: tags[CI_PIPELINE_NAME],
        number: parseNumber(tags[CI_PIPELINE_NUMBER]),
        url: tags[CI_PIPELINE_URL],
      }),
      provider: removeUndefinedValues({
        name: tags[CI_PROVIDER_NAME],
      }),
      stage: removeUndefinedValues({
        name: tags[CI_STAGE_NAME],
      }),
      workspace_path: tags[CI_WORKSPACE_PATH],
    }),

    git: removeUndefinedValues({
      branch: tags[GIT_BRANCH],
      commit: removeUndefinedValues({
        author: removeUndefinedValues({
          date: tags[GIT_COMMIT_AUTHOR_DATE],
          email: tags[GIT_COMMIT_AUTHOR_EMAIL],
          name: tags[GIT_COMMIT_AUTHOR_NAME],
        }),
        committer: removeUndefinedValues({
          date: tags[GIT_COMMIT_COMMITTER_DATE],
          email: tags[GIT_COMMIT_COMMITTER_EMAIL],
          name: tags[GIT_COMMIT_COMMITTER_NAME],
        }),
        message: tags[GIT_COMMIT_MESSAGE],
        sha: tags[GIT_SHA],
      }),
      repository_url: tags[GIT_REPOSITORY_URL],
      tag: tags[GIT_TAG],
    }),
  }

  return metadata
}

const parseNumber = (numberStr: string | undefined): number | undefined => {
  if (numberStr) {
    const number = parseInt(numberStr, 10)

    return isFinite(number) ? number : undefined
  }
}

export const getCIEnv = (): {ciEnv: Record<string, string>; provider: string} => {
  if (process.env.CIRCLECI) {
    return {
      ciEnv: filterEnv(['CIRCLE_WORKFLOW_ID', 'CIRCLE_BUILD_NUM']),
      provider: 'circleci',
    }
  }

  if (process.env.GITLAB_CI) {
    return {
      ciEnv: filterEnv(['CI_PROJECT_URL', 'CI_PIPELINE_ID', 'CI_JOB_ID', 'CI_JOB_STAGE']),
      provider: 'gitlab',
    }
  }

  if (process.env.GITHUB_ACTIONS || process.env.GITHUB_ACTION) {
    return {
      ciEnv: filterEnv([
        'GITHUB_SERVER_URL',
        'GITHUB_REPOSITORY',
        'GITHUB_RUN_ID',
        'GITHUB_RUN_ATTEMPT',
        'GITHUB_JOB',
        envDDGithubJobName,
        envGithubJobCheckRunId,
      ]),
      provider: 'github',
    }
  }

  if (process.env.BUILDKITE) {
    return {
      ciEnv: filterEnv(['BUILDKITE_BUILD_ID', 'BUILDKITE_JOB_ID']),
      provider: 'buildkite',
    }
  }

  if (process.env.TEAMCITY_VERSION) {
    return {
      ciEnv: filterEnv(['DATADOG_BUILD_ID']),
      provider: 'teamcity',
    }
  }

  if (process.env.JENKINS_URL) {
    return {
      ciEnv: filterEnv(['DD_CUSTOM_PARENT_ID', envJenkinsCustomStageID, 'DD_CUSTOM_TRACE_ID']),
      provider: 'jenkins',
    }
  }

  if (process.env.TF_BUILD) {
    return {
      ciEnv: filterEnv([
        'SYSTEM_TEAMPROJECTID',
        'BUILD_BUILDID',
        'SYSTEM_JOBID',
        'SYSTEM_STAGENAME',
        'SYSTEM_STAGEATTEMPT',
      ]),
      provider: 'azurepipelines',
    }
  }

  throw new Error(
    'Only providers [GitHub, GitLab, CircleCI, Buildkite, Jenkins, TeamCity, AzurePipelines] are supported'
  )
}

export const isCI = (): boolean => {
  return 'CI' in process.env || getCIProvider() !== 'unknown'
}

export const getCIProvider = (): string => {
  if (process.env.CIRCLECI) {
    return CI_ENGINES.CIRCLECI
  }

  if (process.env.GITLAB_CI) {
    return CI_ENGINES.GITLAB
  }

  if (process.env.GITHUB_ACTIONS || process.env.GITHUB_ACTION) {
    return CI_ENGINES.GITHUB
  }

  if (process.env.BUILDKITE) {
    return CI_ENGINES.BUILDKITE
  }

  if (process.env.BUDDY) {
    return CI_ENGINES.BUDDY
  }

  if (process.env.TEAMCITY_VERSION) {
    return CI_ENGINES.TEAMCITY
  }

  if (process.env.JENKINS_URL) {
    return CI_ENGINES.JENKINS
  }

  if (process.env.TF_BUILD) {
    return CI_ENGINES.AZURE
  }

  if (process.env.CF_BUILD_ID) {
    return CI_ENGINES.CODEFRESH
  }

  if (process.env.APPVEYOR) {
    return CI_ENGINES.APPVEYOR
  }

  if (process.env.BITBUCKET_COMMIT) {
    return CI_ENGINES.BITBUCKET
  }

  if (process.env.BITRISE_BUILD_SLUG) {
    return CI_ENGINES.BITRISE
  }

  if (process.env.CODEBUILD_INITIATOR?.startsWith('codepipeline')) {
    return CI_ENGINES.AWSCODEPIPELINE
  }

  return 'unknown'
}

const filterEnv = (values: string[]): Record<string, string> => {
  const ciEnvs: Record<string, string> = {}
  const requiredMissing: string[] = []

  values.forEach((envKey) => {
    const envValue = process.env[envKey]
    if (envValue) {
      ciEnvs[envKey] = envValue
    } else if (!envAllowedToBeMissing.includes(envKey)) {
      requiredMissing.push(envKey)
    }
  })

  if (requiredMissing.length > 0) {
    // Get the missing values for better error
    throw new Error(`Missing environment variables [${requiredMissing.toString()}]`)
  }

  return ciEnvs
}

export const isInteractive = ({stream = process.stdout}: {stream?: NodeJS.WriteStream} = {}) => {
  return Boolean(!('CI' in process.env) && process.env.TERM !== 'dumb' && stream && stream.isTTY)
}

export const shouldGetGithubJobDisplayName = (): boolean => {
  return getCIProvider() === CI_ENGINES.GITHUB && process.env.DD_GITHUB_JOB_NAME === undefined
}

export const shouldGetGithubJobID = (): boolean => {
  return getCIProvider() === CI_ENGINES.GITHUB
}

export const isGithubWindowsRunner = (): boolean => {
  const os = process.env.RUNNER_OS
  if (!os) {
    return false
  }

  return os.toLowerCase() === 'windows'
}

/**
 * Per-execution cache for GitHub diagnostic-log reads. Locating the Worker log
 * dir, selecting the target log file(s), and reading the (~26KB) contents is
 * shared by the job and step enrichment paths; when several levels are requested
 * in a single command (e.g. `--level job,step`) this avoids re-globbing,
 * re-selecting and re-reading the same files once per level. The cache is created
 * per command execution (see `processLevels`), never module-global, so it cannot
 * leak state across commands or tests.
 */
export interface GithubLogCache {
  workerLogFilesResolved: boolean
  workerLogFiles: [string, string[]] | undefined
  targetLogFilesResolved: boolean
  targetLogFiles: string[]
  fileContents: Map<string, string>
  jobDiagMetadataResolved?: boolean
  jobDiagMetadata?: GithubJobDiagMetadata
}

export const createGithubLogCache = (): GithubLogCache => ({
  workerLogFilesResolved: false,
  workerLogFiles: undefined,
  targetLogFilesResolved: false,
  targetLogFiles: [],
  fileContents: new Map(),
})

/** Reads a diagnostic log file, serving from (and populating) `cache` when provided. */
const readLogFile = (filePath: string, cache?: GithubLogCache): string => {
  const cached = cache?.fileContents.get(filePath)
  if (cached !== undefined) {
    return cached
  }

  const content = fs.readFileSync(filePath, 'utf-8')
  cache?.fileContents.set(filePath, content)

  return content
}

const getGithubWorkerLogFiles = (
  context: BaseContext,
  cache?: GithubLogCache,
  silent = false
): [string, string[]] | undefined => {
  if (cache?.workerLogFilesResolved) {
    return cache.workerLogFiles
  }

  const result = computeGithubWorkerLogFiles(context, silent)
  if (cache && !silent) {
    cache.workerLogFilesResolved = true
    cache.workerLogFiles = result
  }

  return result
}

const getGithubDiagnosticDirCandidates = (): string[] => {
  if (isGithubWindowsRunner()) {
    return expandDiagnosticDirCandidates([
      ...getGithubDiagnosticDirsFromEnv(),
      ...githubWellKnownDiagnosticDirPatternsWin,
      ...githubWellKnownDiagnosticDirsWin,
    ])
  }

  return expandDiagnosticDirCandidates([
    ...getGithubDiagnosticDirsFromEnv(),
    ...githubWellKnownDiagnosticDirPatternsUnix,
    ...githubWellKnownDiagnosticDirsUnix,
  ])
}

const computeGithubWorkerLogFiles = (context: BaseContext, silent = false): [string, string[]] | undefined => {
  let foundDiagDir = ''
  let workerLogFiles: string[] = []

  const wellKnownDirs = getGithubDiagnosticDirCandidates()
  let lastAccessError: Error | undefined

  // Iterate through well known directories to check for worker logs
  for (const currentDir of wellKnownDirs) {
    try {
      const files = fs.readdirSync(currentDir, {withFileTypes: true})
      const potentialLogs = files
        .filter((file) => file.isFile() && file.name.startsWith('Worker_') && file.name.endsWith('.log'))
        .map((file) => file.name)

      if (potentialLogs.length > 0) {
        foundDiagDir = currentDir
        workerLogFiles = potentialLogs
        break
      }
    } catch (error) {
      // If the directory does not exist or a path segment is not a directory (e.g. `/*/_diag`
      // expanding through a file when `RUNNER_TEMP` is at the container root), try the next candidate.
      if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        continue
      }
      // Skip unreadable sibling directories so a later readable candidate can still succeed;
      // surface the access error only if no candidate directory yields any Worker logs.
      if (error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM')) {
        lastAccessError = error
        continue
      }
      if (!silent) {
        let errMessage = 'error reading GitHub diagnostic log files'
        if (error instanceof Error) {
          errMessage += `: ${error.message}`
        } else {
          errMessage += `: ${String(error)}`
        }
        context.stderr.write(`${chalk.yellow.bold('[WARNING]')} ${errMessage}`)
      }

      return
    }
  }

  if (workerLogFiles.length === 0 || foundDiagDir === '') {
    if (!silent) {
      if (lastAccessError) {
        context.stderr.write(
          `${chalk.yellow.bold('[WARNING]')} error reading GitHub diagnostic log files: ${lastAccessError.message}`
        )
      } else {
        context.stderr.write(
          `${chalk.yellow.bold('[WARNING]')} could not find GitHub diagnostic log files (Worker_*.log). Looked in: ${wellKnownDirs.join(
            ', '
          )}`
        )
      }
    }

    return
  }

  return [foundDiagDir, workerLogFiles]
}

/**
 * Narrows the list of Worker log files to the one belonging to the current job.
 *
 * Worker log filenames contain a timestamp (Worker_YYYYMMDD-HHMMSS-utc.log), so
 * alphabetical order equals chronological order. Logs are always returned
 * newest-first so that the caller's iteration naturally encounters the current
 * job's log before any earlier ones — correct on both ephemeral and non-ephemeral
 * (multi) runners regardless of the strategy used.
 *
 * Primary strategy (runner >= v2.331.0, feature-flag gated):
 *   ACTIONS_ORCHESTRATION_ID is set by the runner from the system.orchestrationId
 *   variable in the job request message. That variable is serialized into the Worker
 *   log as part of the job message JSON. planId is a GUID shared by all jobs in the
 *   same workflow run, so the full orchestration ID is needed for a unique match:
 *     Non-matrix job:          <planId>.<yaml-job-key>.__default
 *     Single-dimension matrix: <planId>.<yaml-job-key>.<matrix-value>
 *     Multi-dimension matrix:  <planId>.<yaml-job-key>.<val1>.<val2>[...]
 *
 * Fallback (runner < v2.331.0 or ACTIONS_ORCHESTRATION_ID absent/unmatched):
 *   Return all logs newest-first. The caller iterates until it finds a jobDisplayName,
 *   which on a single-job runner is immediate, and on a multi-runner is the current
 *   job's (most recent) log.
 */
const getTargetWorkerLogFiles = (
  context: BaseContext,
  foundDiagDir: string,
  workerLogFiles: string[],
  cache?: GithubLogCache,
  silent = false
): string[] => {
  if (cache?.targetLogFilesResolved) {
    return cache.targetLogFiles
  }

  const result = computeTargetWorkerLogFiles(context, foundDiagDir, workerLogFiles, cache, silent)
  if (cache && !silent) {
    cache.targetLogFilesResolved = true
    cache.targetLogFiles = result
  }

  return result
}

const computeTargetWorkerLogFiles = (
  context: BaseContext,
  foundDiagDir: string,
  workerLogFiles: string[],
  cache?: GithubLogCache,
  silent = false
): string[] => {
  // Always sort newest-first so the fallback iteration is in the right order.
  const sortedNewestFirst = [...workerLogFiles].sort().reverse()

  const orchestrationId = process.env.ACTIONS_ORCHESTRATION_ID?.trim()
  if (orchestrationId) {
    let hadReadError = false
    for (const logFile of sortedNewestFirst) {
      const filePath = upath.join(foundDiagDir, logFile)
      let content: string
      try {
        content = readLogFile(filePath, cache)
      } catch {
        hadReadError = true
        continue
      }

      if (content.includes('"system.orchestrationId":') && content.includes(`"${orchestrationId}"`)) {
        if (!silent) {
          context.stdout.write(`Found Worker log via system.orchestrationId for ${orchestrationId}: ${logFile}\n`)
        }

        return [logFile]
      }
    }

    if (hadReadError) {
      // An unreadable Worker log may belong to the current orchestration ID; fail closed rather
      // than falling back to another leg's readable log.
      return []
    }

    if (!silent) {
      context.stderr.write(
        `${chalk.yellow.bold('[WARNING]')} Could not find Worker log via system.orchestrationId for ${orchestrationId}, checking all logs\n`
      )
    }
  }

  return sortedNewestFirst
}

const getGithubJobAttributeFromLogFiles = (
  context: BaseContext,
  foundDiagDir: string,
  workerLogFiles: string[],
  jobAttributeRegex: RegExp,
  cache?: GithubLogCache
): string | undefined => {
  const logsToCheck = getTargetWorkerLogFiles(context, foundDiagDir, workerLogFiles, cache)

  for (const logFile of logsToCheck) {
    const filePath = upath.join(foundDiagDir, logFile)
    let content: string
    try {
      content = readLogFile(filePath, cache)
    } catch {
      continue
    }

    const match = content.match(jobAttributeRegex)

    if (match && match[1]) {
      const unescapedAttribute = unescapeJsonString(match[1])

      return unescapedAttribute
    }
  }

  return
}

/**
 * Extracts the job display name from the GitHub Actions diagnostic log files.
 *
 * In Github Actions, the GITHUB_JOB environment variable points to the job name
 * defined in the workflow file, but users can change the name by using the 'name'
 * property or matrix jobs. In this case the correlation will not work as GITHUB_JOB
 * contains a 'fake' job name.
 *
 * Previous to this, users had to set manually the DD_GITHUB_JOB_NAME env variable
 * pointing to the real job name.
 *
 * The diagnostic log files from the runner contain the display name, which enables
 * the correlation to happen without manually setting the environment variable.
 *
 * @returns The job display name, or undefined if not found
 */
export const getGithubJobNameFromLogs = (context: BaseContext, cache?: GithubLogCache): string | undefined => {
  if (!shouldGetGithubJobDisplayName()) {
    return
  }
  context.stdout.write('Determining GitHub job name\n')

  const result = getGithubWorkerLogFiles(context, cache)
  if (!result) {
    return
  }
  const [foundDiagDir, workerLogFiles] = result

  const jobDisplayName = getGithubJobAttributeFromLogFiles(
    context,
    foundDiagDir,
    workerLogFiles,
    githubJobDisplayNameRegex,
    cache
  )

  if (!jobDisplayName) {
    context.stderr.write(
      `${chalk.yellow.bold('[WARNING]')} could not find "jobDisplayName" attribute in GitHub diagnostic logs`
    )
  } else {
    context.stdout.write(`Successfully extracted job name: ${jobDisplayName}\n`)

    return jobDisplayName
  }
}

export interface GithubJobIdentity {
  jobName?: string
  jobId?: string
}

/**
 * Resolves a GitHub Actions job's display name and numeric check_run_id from the same trusted
 * diagnostic Worker log when available, honoring explicit DD_GITHUB_JOB_NAME / JOB_CHECK_RUN_ID
 * overrides and skipping diagnostic disk scans when both overrides are already provided.
 */
export const resolveGithubJobIdentity = (
  context: BaseContext,
  cache?: GithubLogCache,
  explicitCheckRunId: string | undefined = process.env[envGithubJobCheckRunId]
): GithubJobIdentity => {
  if (getCIProvider() !== CI_ENGINES.GITHUB) {
    return {}
  }

  const logCache = cache ?? createGithubLogCache()
  const normalizedExplicitId = normalizeCheckRunId(explicitCheckRunId)
  if (normalizedExplicitId && process.env[envDDGithubJobName] !== undefined) {
    return {jobId: normalizedExplicitId}
  }

  let trustedDiag: GithubJobDiagMetadata | undefined
  try {
    const diag = getGithubJobDiagMetadata(context, logCache)
    if (diag && isGithubDiagMetadataTrusted(diag, process.env.ACTIONS_ORCHESTRATION_ID)) {
      trustedDiag = diag
    }
  } catch {
    // Best-effort: unreadable worker logs must not block command execution.
  }

  let jobName: string | undefined
  if (shouldGetGithubJobDisplayName()) {
    if (trustedDiag?.jobDisplayName) {
      context.stdout.write('Determining GitHub job name\n')
      context.stdout.write(`Successfully extracted job name: ${trustedDiag.jobDisplayName}\n`)
      jobName = trustedDiag.jobDisplayName
    } else {
      jobName = getGithubJobNameFromLogs(context, logCache)
    }
  }

  return {
    jobName,
    jobId: normalizedExplicitId ?? trustedDiag?.checkRunId,
  }
}

/**
 * Enriches `ciEnv` with GitHub-specific info from diagnostic logs based on the CI level.
 * - step: extracts job display name + step index + numeric check_run_id (fail-closed)
 * - job: extracts job display name + numeric check_run_id (silently, fail-closed)
 * - pipeline/stage: no-op
 */
export const enrichCIEnvFromGithubLogs = (
  context: BaseContext,
  level: CILevel,
  ciEnv: Record<string, string>,
  cache?: GithubLogCache
): void => {
  const logCache = cache ?? createGithubLogCache()
  // JOB_CHECK_RUN_ID is only meaningful at job and step levels, and only as a positive integer.
  const explicitCheckRunId = ciEnv[envGithubJobCheckRunId]
  delete ciEnv[envGithubJobCheckRunId]
  switch (level) {
    case CI_LEVELS.STEP: {
      const stepInfo = readGithubStepInfoFromLogs(context, logCache)
      if (!ciEnv[envDDGithubJobName]) {
        ciEnv[envDDGithubJobName] = stepInfo.jobDisplayName
      }
      ciEnv[envDDGithubStepIndex] = String(stepInfo.stepIndex)
      const normalizedExplicitId = normalizeCheckRunId(explicitCheckRunId)
      // Only attach JOB_CHECK_RUN_ID at step level when stepIndex came from a Worker log verified
      // to belong to this job, so an explicit ID is never paired with another job's step index.
      const stepJobId = stepInfo.trusted
        ? (normalizedExplicitId ?? stepInfo.checkRunId)
        : normalizedExplicitId && stepInfo.checkRunId === normalizedExplicitId
          ? normalizedExplicitId
          : undefined
      if (stepJobId) {
        ciEnv[envGithubJobCheckRunId] = stepJobId
      }
      break
    }
    case CI_LEVELS.JOB: {
      const {jobName, jobId} = resolveGithubJobIdentity(context, logCache, explicitCheckRunId)
      if (jobName) {
        ciEnv[envDDGithubJobName] = jobName
      }
      if (jobId) {
        ciEnv[envGithubJobCheckRunId] = jobId
      }
      break
    }
    default:
      break
  }
}

/**
 * Sends the same payload to each requested CI level, one request per level.
 *
 * Shared by the `tag` and `measure` commands. Each level is enriched on its own
 * copy of `ciEnv` (so e.g. the step index never leaks into the job request).
 *
 * Failure handling mirrors the original single-level behavior:
 * - A setup/config error — a missing API key, or GitHub diagnostic logs that
 *   cannot be located — is thrown and propagates to the caller's outer catch,
 *   making it fatal regardless of `--no-fail`. The thrown error is annotated
 *   with the failing level so the report says which one broke.
 * - A request that completes but reports a non-zero status sets the returned
 *   flag and the loop continues; the caller decides whether `--no-fail` turns
 *   it into a success.
 *
 * A single `GithubLogCache` lives for the duration of the loop so the GitHub
 * diagnostic logs are located and read at most once even when several levels
 * need them (e.g. `--level job,step`).
 *
 * Returns `true` if any level reported a non-zero status. Callers own the
 * `--no-fail`/success messaging and exit code based on this flag.
 */
export const processLevels = async (
  context: BaseContext,
  levels: CILevel[],
  ciEnv: Record<string, string>,
  sendForLevel: (levelEnv: Record<string, string>, levelNumber: number, cache: GithubLogCache) => Promise<number>
): Promise<boolean> => {
  const cache = createGithubLogCache()
  let anyFailed = false

  for (const level of levels) {
    let exitStatus: number
    try {
      const levelEnv = {...ciEnv}
      enrichCIEnvFromGithubLogs(context, level, levelEnv, cache)

      exitStatus = await sendForLevel(levelEnv, LEVEL_TO_NUMBER[level], cache)
    } catch (error) {
      // Re-throw annotated with the level. The command's outer catch reports it
      // and returns a non-zero exit code even under --no-fail, matching the
      // original single-level behavior where setup/config throws were fatal.
      throw new Error(`level '${level}': ${(error as Error).message}`)
    }

    if (exitStatus !== 0) {
      anyFailed = true
      context.stderr.write(`${chalk.red.bold('[ERROR]')} failed to send for level '${level}'\n`)
    }
  }

  return anyFailed
}

/**
 * Extracts the job display name and step index from GitHub Actions diagnostic logs.
 *
 * To avoid parsing the full Job message JSON (~26KB), we:
 * 1. Use the existing regex for `jobDisplayName`
 * 2. Extract only the `"steps": [...]` array from the Job message via bracket-depth tracking
 * 3. Parse just that array and match `contextName` against `GITHUB_ACTION`
 */
interface GithubStepLogInfo {
  jobDisplayName: string
  stepIndex: number
  checkRunId?: string
  trusted: boolean
}

const readGithubStepInfoFromLogs = (context: BaseContext, cache?: GithubLogCache): GithubStepLogInfo => {
  if (getCIProvider() !== CI_ENGINES.GITHUB) {
    throw new Error('Step level is only supported for GitHub Actions')
  }

  const githubAction = process.env.GITHUB_ACTION
  if (!githubAction) {
    throw new Error('GITHUB_ACTION environment variable is not set, cannot determine step index')
  }

  context.stdout.write('Determining GitHub step info from diagnostic logs\n')

  const envOrchId = process.env.ACTIONS_ORCHESTRATION_ID?.trim()
  const visitedDirs = new Set<string>()
  let fallback: GithubStepLogInfo | undefined
  let foundTrustedJobLog = false

  const scanDirForStep = (
    dir: string,
    dirLogFiles: string[],
    useTargetCache: boolean
  ): GithubStepLogInfo | undefined => {
    visitedDirs.add(dir)
    const checked = new Set<string>()
    const inspectLogs = (logs: string[]): GithubStepLogInfo | undefined => {
      for (const logFile of logs) {
        if (checked.has(logFile)) {
          continue
        }
        checked.add(logFile)
        let content: string
        try {
          content = readLogFile(upath.join(dir, logFile), cache)
        } catch {
          continue
        }

        const diag = extractGithubJobDiagMetadata(content)
        const trusted = isGithubDiagMetadataTrusted(diag, envOrchId)
        if (trusted) {
          foundTrustedJobLog = true
        }

        // Extract jobDisplayName using the existing regex
        const displayNameMatch = content.match(githubJobDisplayNameRegex)
        if (!displayNameMatch || !displayNameMatch[1]) {
          continue
        }
        const jobDisplayName = unescapeJsonString(displayNameMatch[1])

        // Extract just the "steps" array from the Job message and find the matching step
        const declaredIndex = getStepIndexFromLog(content, githubAction)
        if (declaredIndex === -1) {
          if (trusted) {
            return undefined
          }
          continue
        }
        const stepIndex = declaredIndex + (process.env.ACTIONS_RUNNER_HOOK_JOB_STARTED ? 1 : 0)
        const info: GithubStepLogInfo = {
          jobDisplayName,
          stepIndex,
          checkRunId: diag?.checkRunId,
          trusted,
        }
        if (!envOrchId || trusted) {
          return info
        }
        if (!fallback) {
          fallback = info
        }
      }

      return undefined
    }

    const logsToCheck = getTargetWorkerLogFiles(
      context,
      dir,
      dirLogFiles,
      useTargetCache ? cache : undefined,
      !useTargetCache
    )
    const found = inspectLogs(logsToCheck)
    if (found || foundTrustedJobLog) {
      return found
    }
    if (envOrchId && checked.size < dirLogFiles.length) {
      return inspectLogs([...dirLogFiles].sort().reverse())
    }

    return undefined
  }

  const firstResult = getGithubWorkerLogFiles(context, cache)
  if (!firstResult) {
    throw new Error('Could not find GitHub diagnostic log files, cannot determine step index')
  }
  const [foundDiagDir, workerLogFiles] = firstResult

  let match = scanDirForStep(foundDiagDir, workerLogFiles, true)
  // If ACTIONS_ORCHESTRATION_ID is set and the first _diag directory only held stale logs, keep
  // searching later candidate directories for the current job's Worker log.
  if (!match && !foundTrustedJobLog && envOrchId) {
    for (const currentDir of getGithubDiagnosticDirCandidates()) {
      if (visitedDirs.has(currentDir)) {
        continue
      }
      try {
        const files = fs.readdirSync(currentDir, {withFileTypes: true})
        const potentialLogs = files
          .filter((file) => file.isFile() && file.name.startsWith('Worker_') && file.name.endsWith('.log'))
          .map((file) => file.name)
        if (potentialLogs.length > 0) {
          match = scanDirForStep(currentDir, potentialLogs, false)
          if (match || foundTrustedJobLog) {
            break
          }
        }
      } catch {
        // Best-effort: skip missing or unreadable candidate directories.
      }
    }
  }

  const resolved = match ?? (foundTrustedJobLog ? undefined : fallback)
  if (!resolved) {
    throw new Error('Could not find step info in GitHub diagnostic logs, cannot determine step index')
  }

  context.stdout.write(
    `Successfully extracted step info: jobDisplayName=${resolved.jobDisplayName}, stepIndex=${resolved.stepIndex}\n`
  )

  return resolved
}

export const getGithubStepInfoFromLogs = (
  context: BaseContext,
  cache?: GithubLogCache
): {jobDisplayName: string; stepIndex: number} => {
  const {jobDisplayName, stepIndex} = readGithubStepInfoFromLogs(context, cache)

  return {jobDisplayName, stepIndex}
}

/**
 * Finds the "steps" array inside the Job message section of the log,
 * parses only that array, and returns the 0-based index of the step
 * whose `contextName` matches `githubAction`. Returns -1 if not found.
 */
const getStepIndexFromLog = (content: string, githubAction: string): number => {
  // Scope to the Job message section
  const jobMessageIdx = content.indexOf('Job message:')
  if (jobMessageIdx === -1) {
    return -1
  }

  // Find "steps" key followed by an array within the Job message
  const stepsKeyIdx = content.indexOf('"steps"', jobMessageIdx)
  if (stepsKeyIdx === -1) {
    return -1
  }

  const bracketStart = content.indexOf('[', stepsKeyIdx)
  if (bracketStart === -1) {
    return -1
  }

  const steps = extractJsonArray(content, bracketStart)
  if (!steps) {
    return -1
  }

  return steps.findIndex((step) => {
    if (typeof step !== 'object' || !step) {
      return false
    }

    const contextName = (step as {contextName?: unknown}).contextName

    return typeof contextName === 'string' && contextName === githubAction
  })
}

/**
 * Extracts a JSON array from `content` starting at `bracketStart`
 * by tracking bracket depth to find the matching `]`, then parsing
 * only that substring. Returns undefined if parsing fails.
 */
const extractJsonArray = (content: string, bracketStart: number): unknown[] | undefined => {
  let depth = 0
  let quoted = false
  let escaped = false
  for (let i = bracketStart; i < content.length; i++) {
    const character = content[i]
    if (quoted) {
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        quoted = false
      }
    } else if (character === '"') {
      quoted = true
    } else if (character === '[') {
      depth++
    } else if (character === ']') {
      depth--
    }
    if (depth === 0) {
      try {
        const parsed: unknown = JSON.parse(content.substring(bracketStart, i + 1))

        return Array.isArray(parsed) ? parsed : undefined
      } catch {
        return undefined
      }
    }
  }

  return undefined
}

export interface GithubJobDiagMetadata {
  jobDisplayName?: string
  checkRunId?: string
  strategy?: {
    jobIndex?: number
    jobTotal?: number
  }
  hasMatrix: boolean
  systemGithubJob?: string
  systemOrchestrationId?: string
}

const skipJsonWhitespace = (content: string, idx: number): number => {
  let i = idx
  while (i < content.length) {
    const ch = content[i]
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      break
    }
    i++
  }

  return i
}

const findJsonStringEnd = (content: string, startQuote: number): number => {
  let escaped = false
  for (let i = startQuote + 1; i < content.length; i++) {
    const ch = content[i]
    if (escaped) {
      escaped = false
    } else if (ch === '\\') {
      escaped = true
    } else if (ch === '"') {
      return i
    }
  }

  return -1
}

const findJsonValueEnd = (content: string, start: number): number => {
  const first = content[start]
  if (first === '"') {
    const endQuote = findJsonStringEnd(content, start)

    return endQuote === -1 ? -1 : endQuote + 1
  }
  if (first === '{' || first === '[') {
    let depth = 0
    let quoted = false
    let escaped = false
    for (let i = start; i < content.length; i++) {
      const ch = content[i]
      if (quoted) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          quoted = false
        }
      } else if (ch === '"') {
        quoted = true
      } else if (ch === '{' || ch === '[') {
        depth++
      } else if (ch === '}' || ch === ']') {
        depth--
        if (depth === 0) {
          return i + 1
        }
      }
    }

    return -1
  }

  let pos = start
  while (pos < content.length) {
    const ch = content[pos]
    if (ch === ',' || ch === '}' || ch === ']' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      break
    }
    pos++
  }

  return pos > start ? pos : -1
}

const walkJsonObject = (
  content: string,
  openBraceIdx: number,
  onEntry: (key: string, valStart: number, valEnd: number) => void
): number => {
  if (content[openBraceIdx] !== '{') {
    return -1
  }
  let i = openBraceIdx + 1
  while (i < content.length) {
    i = skipJsonWhitespace(content, i)
    if (i >= content.length) {
      return -1
    }
    if (content[i] === '}') {
      return i + 1
    }
    if (content[i] === ',') {
      i++
      continue
    }
    if (content[i] !== '"') {
      return -1
    }
    const keyEnd = findJsonStringEnd(content, i)
    if (keyEnd === -1) {
      return -1
    }
    const key = content.slice(i + 1, keyEnd)
    i = skipJsonWhitespace(content, keyEnd + 1)
    if (content[i] !== ':') {
      return -1
    }
    const valStart = skipJsonWhitespace(content, i + 1)
    if (valStart >= content.length) {
      return -1
    }
    const valEnd = findJsonValueEnd(content, valStart)
    if (valEnd === -1) {
      return -1
    }
    onEntry(key, valStart, valEnd)
    i = valEnd
  }

  return -1
}

const unwrapPipelineContextNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'object' && value && 'n' in value) {
    const n = (value as {n?: unknown}).n
    if (typeof n === 'number' && Number.isFinite(n)) {
      return n
    }
  }

  return undefined
}

// The job tag API parses a canonical positive signed 64-bit ID (no leading zeros).
// Keep string IDs exact beyond Number.MAX_SAFE_INTEGER.
export const isValidCheckRunId = (id: string | undefined): id is string =>
  Boolean(id && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n)

export const normalizeCheckRunId = (id: string | undefined): string | undefined => {
  const trimmed = id?.trim()

  return isValidCheckRunId(trimmed) ? trimmed : undefined
}

const MAX_INT32 = 2147483647

const unwrapPipelineContextNumericId = (value: unknown): string | undefined => {
  const num = unwrapPipelineContextNumber(value)
  if (num !== undefined) {
    return Number.isSafeInteger(num) && num > 0 ? String(num) : undefined
  }
  const raw = typeof value === 'object' && value && 's' in value ? value.s : value
  const id = typeof raw === 'string' ? raw.trim() : ''

  return isValidCheckRunId(id) ? id : undefined
}

const parseJobCheckRunIdContextData = (raw: unknown): string | undefined => {
  if (typeof raw !== 'object' || !raw) {
    return undefined
  }
  const obj = raw as Record<string, unknown>
  if (Array.isArray(obj.d)) {
    for (const entry of obj.d) {
      if (typeof entry !== 'object' || !entry) {
        continue
      }
      const {k, v} = entry as {k?: unknown; v?: unknown}
      if (k === 'check_run_id') {
        return unwrapPipelineContextNumericId(v)
      }
    }

    return undefined
  }

  return unwrapPipelineContextNumericId(obj.check_run_id)
}

const parseStrategyContextData = (raw: unknown): {jobIndex?: number; jobTotal?: number} | undefined => {
  if (typeof raw !== 'object' || !raw) {
    return undefined
  }
  const obj = raw as Record<string, unknown>
  if (Array.isArray(obj.d)) {
    let dictJobIndex: number | undefined
    let dictJobTotal: number | undefined
    for (const entry of obj.d) {
      if (typeof entry !== 'object' || !entry) {
        continue
      }
      const {k, v} = entry as {k?: unknown; v?: unknown}
      if (k === 'job-index') {
        dictJobIndex = unwrapPipelineContextNumber(v)
      } else if (k === 'job-total') {
        dictJobTotal = unwrapPipelineContextNumber(v)
      }
    }

    if (dictJobIndex !== undefined || dictJobTotal !== undefined) {
      return {jobIndex: dictJobIndex, jobTotal: dictJobTotal}
    }

    return undefined
  }

  const jobIndex = unwrapPipelineContextNumber(obj['job-index'])
  const jobTotal = unwrapPipelineContextNumber(obj['job-total'])
  if (jobIndex !== undefined || jobTotal !== undefined) {
    return {jobIndex, jobTotal}
  }

  return undefined
}

const parseNonSecretVariableValue = (rawJson: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (
      typeof parsed === 'object' &&
      parsed &&
      !(parsed as {isSecret?: unknown}).isSecret &&
      typeof (parsed as {value?: unknown}).value === 'string'
    ) {
      return (parsed as {value: string}).value
    }
  } catch {
    // Ignore malformed variable entries
  }

  return undefined
}

/**
 * Extracts only the matrix/strategy metadata from a GitHub Actions Worker log's
 * `Job message:` section without JSON-parsing the full job message (which holds
 * runner variables, masks, and resources).
 */
export const extractGithubJobDiagMetadata = (content: string): GithubJobDiagMetadata | undefined => {
  const jobMessageIdx = content.indexOf('Job message:')
  if (jobMessageIdx === -1) {
    return undefined
  }
  const objStart = content.indexOf('{', jobMessageIdx)
  if (objStart === -1) {
    return undefined
  }

  let jobDisplayName: string | undefined
  let checkRunId: string | undefined
  let strategy: {jobIndex?: number; jobTotal?: number} | undefined
  let hasMatrix = false
  let systemGithubJob: string | undefined
  let systemOrchestrationId: string | undefined

  const endIdx = walkJsonObject(content, objStart, (key, valStart, valEnd) => {
    if (key === 'jobDisplayName' && content[valStart] === '"') {
      jobDisplayName = unescapeJsonString(content.slice(valStart + 1, valEnd - 1))
    } else if (key === 'variables' && content[valStart] === '{') {
      walkJsonObject(content, valStart, (varKey, vStart, vEnd) => {
        if (varKey === 'system.github.job') {
          systemGithubJob = parseNonSecretVariableValue(content.slice(vStart, vEnd))
        } else if (varKey === 'system.orchestrationId') {
          systemOrchestrationId = parseNonSecretVariableValue(content.slice(vStart, vEnd))
        }
      })
    } else if (key === 'contextData' && content[valStart] === '{') {
      walkJsonObject(content, valStart, (ctxKey, vStart, vEnd) => {
        if (ctxKey === 'job' && content[vStart] === '{') {
          try {
            checkRunId = parseJobCheckRunIdContextData(JSON.parse(content.slice(vStart, vEnd)))
          } catch {
            // Ignore malformed job context payload
          }
        } else if (ctxKey === 'strategy' && content[vStart] === '{') {
          try {
            strategy = parseStrategyContextData(JSON.parse(content.slice(vStart, vEnd)))
          } catch {
            // Ignore malformed strategy payload
          }
        } else if (ctxKey === 'matrix') {
          hasMatrix = parseMatrixContextData(content.slice(vStart, vEnd))
        }
      })
    }
  })

  if (
    endIdx === -1 &&
    !jobDisplayName &&
    !checkRunId &&
    !strategy &&
    !hasMatrix &&
    !systemGithubJob &&
    !systemOrchestrationId
  ) {
    return undefined
  }

  return {
    jobDisplayName,
    checkRunId,
    strategy,
    hasMatrix,
    systemGithubJob,
    systemOrchestrationId,
  }
}

const parseMatrixContextData = (rawJson: string): boolean => {
  if (rawJson === 'null') {
    return false
  }
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!parsed) {
      return false
    }
    if (typeof parsed === 'string') {
      return parsed.trim() !== ''
    }
    if (typeof parsed === 'object') {
      if (Array.isArray(parsed)) {
        return parsed.length > 0
      }
      const dict = (parsed as {d?: unknown}).d
      if (Array.isArray(dict)) {
        return dict.length > 0
      }

      return Object.keys(parsed).length > 0
    }

    return true
  } catch {
    return false
  }
}

const isGithubDiagMetadataTrusted = (
  diag: GithubJobDiagMetadata | undefined,
  envOrchestrationId: string | undefined
): boolean => {
  const trimmedEnvOrchId = envOrchestrationId?.trim() || undefined
  // Require ACTIONS_ORCHESTRATION_ID matching system.orchestrationId: system.github.job is shared
  // across runs and matrix legs, so without orchestrationId a persistent runner could pair the
  // current job with a stale check_run_id or another leg's matrix position.

  return Boolean(trimmedEnvOrchId && diag?.systemOrchestrationId?.trim() === trimmedEnvOrchId)
}

const getGithubJobDiagMetadata = (context: BaseContext, cache?: GithubLogCache): GithubJobDiagMetadata | undefined => {
  if (getCIProvider() !== CI_ENGINES.GITHUB) {
    return undefined
  }
  if (cache?.jobDiagMetadataResolved) {
    return cache.jobDiagMetadata
  }

  const envOrchId = process.env.ACTIONS_ORCHESTRATION_ID
  if (!envOrchId?.trim()) {
    if (cache) {
      cache.jobDiagMetadataResolved = true
      cache.jobDiagMetadata = undefined
    }

    return undefined
  }

  let diag: GithubJobDiagMetadata | undefined
  const visitedDirs = new Set<string>()
  const scanDir = (dir: string, workerLogFiles: string[], useTargetCache: boolean): boolean => {
    visitedDirs.add(dir)
    const checked = new Set<string>()
    const inspectLogs = (logs: string[]): boolean => {
      for (const logFile of logs) {
        if (checked.has(logFile)) {
          continue
        }
        checked.add(logFile)
        try {
          const filePath = upath.join(dir, logFile)
          const content = readLogFile(filePath, cache)
          const extracted = extractGithubJobDiagMetadata(content)
          if (!extracted) {
            continue
          }
          if (isGithubDiagMetadataTrusted(extracted, envOrchId)) {
            diag = extracted

            return true
          }
          if (!diag) {
            diag = extracted
          }
        } catch {
          // Best-effort: unreadable worker logs must not block tag/measure submission.
        }
      }

      return false
    }

    const logsToCheck = getTargetWorkerLogFiles(context, dir, workerLogFiles, useTargetCache ? cache : undefined, true)
    if (inspectLogs(logsToCheck)) {
      return true
    }
    // If a false-positive substring match narrowed logsToCheck to the wrong file, still scan the
    // remaining Worker logs in this directory newest-first before giving up on the directory.
    if (checked.size < workerLogFiles.length) {
      return inspectLogs([...workerLogFiles].sort().reverse())
    }

    return false
  }

  let matched = false
  try {
    const firstResult = getGithubWorkerLogFiles(context, cache, true)
    if (firstResult) {
      matched = scanDir(firstResult[0], firstResult[1], true)
    }
  } catch {
    // Best-effort: continue searching remaining candidate directories.
  }

  // If the first _diag directory only had historical/unreadable logs, keep searching later
  // candidates until we find the log matching the current job's orchestration ID.
  if (!matched) {
    for (const currentDir of getGithubDiagnosticDirCandidates()) {
      if (visitedDirs.has(currentDir)) {
        continue
      }
      try {
        const files = fs.readdirSync(currentDir, {withFileTypes: true})
        const potentialLogs = files
          .filter((file) => file.isFile() && file.name.startsWith('Worker_') && file.name.endsWith('.log'))
          .map((file) => file.name)
        if (potentialLogs.length > 0 && scanDir(currentDir, potentialLogs, false)) {
          break
        }
      } catch {
        // Best-effort: skip missing or unreadable candidate directories.
      }
    }
  }

  if (cache) {
    cache.jobDiagMetadataResolved = true
    cache.jobDiagMetadata = diag
  }

  return diag
}

/**
 * Official GitHub contexts passed through `env:` (no `_diag` dependency):
 * `DD_GITHUB_JOB_INDEX: ${{ strategy.job-index }}`, `DD_GITHUB_JOB_TOTAL: ${{ strategy.job-total }}`,
 * `DD_GITHUB_MATRIX: ${{ toJSON(matrix) }}` and optional `DD_GITHUB_JOB_GROUP`.
 */
export interface GithubOfficialJobContext {
  jobIndex?: string
  jobTotal?: string
  matrix?: string
  jobGroup?: string
}

const getGithubOfficialJobContext = (): GithubOfficialJobContext => ({
  jobIndex: process.env.DD_GITHUB_JOB_INDEX,
  jobTotal: process.env.DD_GITHUB_JOB_TOTAL,
  matrix: process.env.DD_GITHUB_MATRIX,
  jobGroup: process.env.DD_GITHUB_JOB_GROUP,
})

const parseGithubSafeInteger = (value: string | undefined): number | undefined => {
  const trimmed = value?.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return undefined
  }
  const parsed = Number(trimmed)

  return Number.isSafeInteger(parsed) && parsed <= MAX_INT32 ? parsed : undefined
}

// `toJSON(matrix)` is `null` (or `{}`) outside a matrix: only a non-empty value proves a matrix leg.
const isGithubMatrixJson = (value: string | undefined): boolean => {
  try {
    const parsed: unknown = JSON.parse(value ?? '')
    if (!parsed) {
      return false
    }
    if (typeof parsed === 'string') {
      return parsed.trim() !== ''
    }
    if (typeof parsed === 'object') {
      return Array.isArray(parsed) ? parsed.length > 0 : Object.keys(parsed).length > 0
    }

    return true
  } catch {
    return false
  }
}

const hasOfficialGithubJobContext = (official: GithubOfficialJobContext): boolean =>
  [official.jobIndex, official.jobTotal, official.matrix].some((v) => v !== undefined && v.trim() !== '')

/**
 * Derives job parallelization tags for GitHub Actions matrix jobs using the
 * orchestration ID (`ACTIONS_ORCHESTRATION_ID` / `system.orchestrationId`) and
 * runner `_diag` metadata (`strategy` + `matrix`).
 *
 * Orchestration ID grammar: `<planId>.<callerSegments...>.<leafJobId>.<leafLeg>`
 * where a non-matrix caller adds 1 segment and a matrix caller adds 2 segments.
 *
 * Official step contexts (`official`, see `getGithubOfficialJobContext`) take precedence over `_diag`
 * strategy/matrix when any of index/total/matrix is set.
 *
 * Returns an empty object for non-matrix jobs or when signals are ambiguous.
 */
export const deriveGithubParallelJobTags = (
  envOrchestrationId: string | undefined,
  diag: GithubJobDiagMetadata | undefined,
  fallbackDisplayName?: string,
  envGithubJob?: string,
  official: GithubOfficialJobContext = {}
): Record<string, string> => {
  const officialGroup = official.jobGroup?.trim() || undefined
  const trimmedEnvOrchId = envOrchestrationId?.trim() || undefined
  const trustedDiag = isGithubDiagMetadataTrusted(diag, envOrchestrationId) ? diag : undefined
  const orchId = trimmedEnvOrchId || trustedDiag?.systemOrchestrationId?.trim()
  const parts = orchId ? orchId.split('.') : []
  const validOrch = parts.length >= 3 && parts.every((part) => part.length > 0)
  const orchLeg = validOrch ? parts[parts.length - 1] : undefined
  const leafJob = validOrch ? parts[parts.length - 2] : undefined
  const ancestors = validOrch ? parts.slice(1, -2) : []

  const deriveCallerOnly = (): Record<string, string> => {
    if (ancestors.length < 2 || !leafJob) {
      return {}
    }
    // Each caller adds 1 segment (non-matrix) or 2 (matrix). Only infer when the display name gives the call depth
    // and every caller is a matrix leg; otherwise `plan.outer.first.leaf` may be a nested non-matrix chain.
    const displayName = trustedDiag?.jobDisplayName || fallbackDisplayName
    const callDepth = displayName ? displayName.split(' / ').length - 1 : 0
    if (callDepth < 1 || ancestors.length !== 2 * callDepth) {
      return {}
    }
    const group = officialGroup || [...ancestors.slice(0, -1), leafJob].join('.')

    return {
      [CI_JOB_GROUP]: group,
      [CI_JOB_PARALLEL_TYPE]: 'matrix',
    }
  }

  const hasOfficial = hasOfficialGithubJobContext(official)
  const officialTotal = parseGithubSafeInteger(official.jobTotal)
  const source: GithubJobDiagMetadata | undefined = hasOfficial
    ? {
        strategy: {jobIndex: parseGithubSafeInteger(official.jobIndex), jobTotal: officialTotal},
        hasMatrix: isGithubMatrixJson(official.matrix),
        systemGithubJob: envGithubJob?.trim() || undefined,
      }
    : trustedDiag !== undefined && (trustedDiag.strategy !== undefined || trustedDiag.hasMatrix)
      ? trustedDiag
      : undefined

  const orchGroup = validOrch ? parts.slice(1, -1).join('.') : undefined

  if (source) {
    const total = source.strategy?.jobTotal
    const index = source.strategy?.jobIndex
    const isMatrix = source.hasMatrix || (typeof total === 'number' && Number.isSafeInteger(total) && total > 1)
    if (!isMatrix) {
      return orchLeg === '__default' ? deriveCallerOnly() : {}
    }
    const group = officialGroup || orchGroup || source.systemGithubJob
    if (!group) {
      return {}
    }
    const tags: Record<string, string> = {
      [CI_JOB_GROUP]: group,
      [CI_JOB_PARALLEL_TYPE]: 'matrix',
    }
    if (
      typeof index === 'number' &&
      typeof total === 'number' &&
      Number.isSafeInteger(index) &&
      Number.isSafeInteger(total) &&
      index >= 0 &&
      total >= 1 &&
      total <= MAX_INT32 &&
      index < total
    ) {
      tags[CI_JOB_PARALLEL_NODE_INDEX] = String(index + 1)
      tags[CI_JOB_PARALLEL_NODE_TOTAL] = String(total)
    }

    return tags
  }

  // No readable _diag strategy/matrix (e.g. container job): use ACTIONS_ORCHESTRATION_ID for group only.
  if (!orchGroup) {
    return {}
  }
  if (orchLeg === '__default') {
    return deriveCallerOnly()
  }

  return {
    [CI_JOB_GROUP]: officialGroup || orchGroup,
    [CI_JOB_PARALLEL_TYPE]: 'matrix',
  }
}

/**
 * Best-effort automatic parallelization tags for GitHub Actions job spans.
 * Reuses the per-execution `GithubLogCache` when provided so `_diag` is read at most once.
 */
export const getGithubParallelJobTags = (context: BaseContext, cache?: GithubLogCache): Record<string, string> => {
  try {
    if (getCIProvider() !== CI_ENGINES.GITHUB) {
      return {}
    }

    const official = getGithubOfficialJobContext()
    let diag = cache?.jobDiagMetadata
    if (!hasOfficialGithubJobContext(official)) {
      try {
        diag = getGithubJobDiagMetadata(context, cache)
      } catch {
        // Best-effort: still allow ACTIONS_ORCHESTRATION_ID fallback when _diag is unreadable.
      }
    }

    return deriveGithubParallelJobTags(
      process.env.ACTIONS_ORCHESTRATION_ID,
      diag,
      process.env[envDDGithubJobName],
      process.env.GITHUB_JOB,
      official
    )
  } catch {
    return {}
  }
}

export const getGithubJobIDFromLogs = (context: BaseContext, cache?: GithubLogCache): string | undefined => {
  if (!shouldGetGithubJobID()) {
    return
  }

  context.stdout.write('Determining GitHub job ID\n')

  const diag = getGithubJobDiagMetadata(context, cache)
  const jobID = isGithubDiagMetadataTrusted(diag, process.env.ACTIONS_ORCHESTRATION_ID) ? diag?.checkRunId : undefined

  if (!jobID) {
    context.stderr.write(`${chalk.yellow.bold('[WARNING]')} could not find "jobID" attribute in GitHub diagnostic logs`)
  } else {
    context.stdout.write(`Successfully extracted job ID: ${jobID}\n`)

    return jobID
  }
}
