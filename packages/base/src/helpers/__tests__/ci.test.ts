import fs from 'fs'

import type {MockCommandContext, SpanTags} from '../interfaces'
import type {BaseContext} from 'clipanion'
import type {Mocked, MockedFunction} from 'vitest'

import upath from 'upath'

vi.mock('../glob', async () => {
  const actual = await vi.importActual('../glob')

  return {
    ...actual,
    globSync: vi.fn<(pattern: string) => string[]>(() => []),
  }
})

import {
  CI_LEVELS,
  createGithubLogCache,
  deriveGithubParallelJobTags,
  enrichCIEnvFromGithubLogs,
  extractGithubJobDiagMetadata,
  getCIEnv,
  getCIMetadata,
  getCISpanTags,
  getGithubJobIDFromLogs,
  getGithubJobNameFromLogs,
  getGithubParallelJobTags,
  getGithubStepInfoFromLogs,
  githubWellKnownDiagnosticDirPatternsUnix,
  githubWellKnownDiagnosticDirPatternsWin,
  githubWellKnownDiagnosticDirsUnix,
  githubWellKnownDiagnosticDirsWin,
  isGithubWindowsRunner,
  isInteractive,
  isValidCheckRunId,
  normalizeCheckRunId,
  parseLevels,
  processLevels,
  resolveGithubJobIdentity,
  shouldGetGithubJobDisplayName,
} from '../ci'
import {globSync} from '../glob'
import {
  CI_ENV_VARS,
  CI_GIT_MERGE_COMMIT_SHA,
  CI_NODE_LABELS,
  CI_NODE_NAME,
  CI_PIPELINE_DISPLAY_NAME,
  GIT_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_SHA,
  PR_NUMBER,
} from '../tags'
import {getUserCISpanTags, getUserGitSpanTags} from '../user-provided-git'

import {createMockContext} from './testing-tools'

const mockedGlobSync = globSync as MockedFunction<typeof globSync>

// Synthetic hosted-runner diag dirs used to exercise the glob-expansion path.
// The real patterns live in githubWellKnownDiagnosticDirPatternsUnix/Win; these
// are the paths that globSync is made to "expand" to in tests.
const HOSTED_SAAS_DIAG_DIR_UNIX = '/home/runner/actions-runner/cached/2.334.0/_diag'
const HOSTED_SAAS_DIAG_DIR_WIN = 'C:/actions-runner/cached/2.334.0/_diag'

const CI_PROVIDERS = fs.readdirSync(upath.join(import.meta.dirname, 'ci-env'))

const ddMetadataToSpanTags = (ddMetadata: {[key: string]: string}): SpanTags => {
  const spanTags: SpanTags = {}
  Object.entries(ddMetadata).map(([key, value]) => {
    let tagKey = key.split('_').slice(1).join('.').toLocaleLowerCase() // Split and remove DD prefix

    if (tagKey === 'git.repository.url') {
      tagKey = 'git.repository_url'
    } else if (tagKey === 'git.pull.request.base.branch') {
      tagKey = 'git.pull_request.base_branch'
    } else if (tagKey === 'git.pull.request.base.branch.sha') {
      tagKey = 'git.pull_request.base_branch_sha'
    } else if (tagKey === 'ci.workspace.path') {
      tagKey = 'ci.workspace_path'
    } else if (tagKey === 'ci.git.merge.commit.sha') {
      tagKey = 'ci.git.merge_commit_sha'
    }

    spanTags[tagKey as keyof SpanTags] = value
  })

  return spanTags
}

describe('getCIMetadata', () => {
  test('non-recognized CI returns undefined', () => {
    process.env = {}
    expect(getCIMetadata()).toBeUndefined()
  })

  test('pipeline number is parsed to int or ignored', () => {
    process.env = {GITLAB_CI: 'gitlab'}

    process.env.CI_PIPELINE_IID = '0'
    expect(getCIMetadata()?.ci.pipeline.number).toBe(0)
    process.env.CI_PIPELINE_IID = ' \n\r 12345 \n\n '
    expect(getCIMetadata()?.ci.pipeline.number).toBe(12345)
    process.env.CI_PIPELINE_IID = '123.45'
    expect(getCIMetadata()?.ci.pipeline.number).toBe(123)
    process.env.CI_PIPELINE_IID = '999b'
    expect(getCIMetadata()?.ci.pipeline.number).toBe(999)
    process.env.CI_PIPELINE_IID = '-1'
    expect(getCIMetadata()?.ci.pipeline.number).toBe(-1)

    process.env.CI_PIPELINE_IID = ''
    expect(getCIMetadata()?.ci.pipeline.number).toBeUndefined()
    process.env.CI_PIPELINE_IID = 'not a number'
    expect(getCIMetadata()?.ci.pipeline.number).toBeUndefined()
    process.env.CI_PIPELINE_IID = '$1'
    expect(getCIMetadata()?.ci.pipeline.number).toBeUndefined()
  })

  test('tags are properly truncated when required', () => {
    const bigString = ''.padEnd(1600, 'a')
    process.env = {GITLAB_CI: 'gitlab'}

    process.env.CI_COMMIT_MESSAGE = bigString
    process.env.CI_COMMIT_TAG = bigString
    expect(getCIMetadata()?.git.commit.message).toBe(bigString)
    expect(getCIMetadata()?.git.tag).toBe(bigString)

    const tagSizeLimits = {
      'git.commit.message': 500,
    }
    expect(getCIMetadata(tagSizeLimits)?.git.commit.message).toBe(bigString.substring(0, 500))
    expect(getCIMetadata(tagSizeLimits)?.git.tag).toBe(bigString)
  })

  describe.each(CI_PROVIDERS)('%s', (ciProvider) => {
    const assertions = JSON.parse(fs.readFileSync(upath.join(import.meta.dirname, 'ci-env', ciProvider), 'utf8')) as [
      {[key: string]: string},
      {[tag: string]: string},
    ][]

    for (const assertion of assertions) {
      const env = assertion[0]
      for (const [k, v] of Object.entries(env)) {
        if (typeof v !== 'string') {
          env[k] = String(v)
        }
      }
    }

    test.each(assertions)('spec %#', (env, expectedTags: SpanTags) => {
      process.env = env

      const tags = getTags()

      const {[CI_ENV_VARS]: envVars, [CI_NODE_LABELS]: nodeLabels, ...restOfTags} = tags
      const {[CI_ENV_VARS]: expectedEnvVars, [CI_NODE_LABELS]: expectedNodeLabels, ...restOfExpectedTags} = expectedTags
      expect(restOfTags).toEqual(restOfExpectedTags)

      // `CI_ENV_VARS` key contains a dictionary, so we JSON parse it
      if (envVars && expectedEnvVars) {
        // eslint-disable-next-line vitest/no-conditional-expect
        expect(JSON.parse(envVars)).toEqual(JSON.parse(expectedEnvVars))
      }
      // `CI_NODE_LABELS` key contains an array, so we JSON parse it
      if (nodeLabels && expectedNodeLabels) {
        // eslint-disable-next-line vitest/no-conditional-expect
        expect(JSON.parse(nodeLabels)).toEqual(expect.arrayContaining(JSON.parse(expectedNodeLabels)))
      }
    })
  })

  describe.each(CI_PROVIDERS)('Ensure DD env variables override %s env variables', (ciProvider) => {
    const DD_METADATA = {
      DD_CI_GIT_MERGE_COMMIT_SHA: '1234567890abcdef1234567890abcdef12345678',
      DD_CI_JOB_ID: 'DD_CI_JOB_ID',
      DD_CI_JOB_NAME: 'DD_CI_JOB_NAME',
      DD_CI_JOB_URL: 'DD_CI_JOB_URL',
      DD_CI_PIPELINE_ID: 'DD_CI_PIPELINE_ID',
      DD_CI_PIPELINE_NAME: 'DD_CI_PIPELINE_NAME',
      DD_CI_PIPELINE_NUMBER: 'DD_CI_PIPELINE_NUMBER',
      DD_CI_PIPELINE_URL: 'DD_CI_PIPELINE_URL',
      DD_CI_PROVIDER_NAME: 'DD_CI_PROVIDER_NAME',
      DD_CI_STAGE_NAME: 'DD_CI_STAGE_NAME',
      DD_CI_WORKSPACE_PATH: 'DD_CI_WORKSPACE_PATH',
      DD_GIT_BRANCH: 'DD_GIT_BRANCH',
      DD_GIT_COMMIT_AUTHOR_DATE: 'DD_GIT_COMMIT_AUTHOR_DATE',
      DD_GIT_COMMIT_AUTHOR_EMAIL: 'DD_GIT_COMMIT_AUTHOR_EMAIL',
      DD_GIT_COMMIT_AUTHOR_NAME: 'DD_GIT_COMMIT_AUTHOR_NAME',
      DD_GIT_COMMIT_COMMITTER_DATE: 'DD_GIT_COMMIT_COMMITTER_DATE',
      DD_GIT_COMMIT_COMMITTER_EMAIL: 'DD_GIT_COMMIT_COMMITTER_EMAIL',
      DD_GIT_COMMIT_COMMITTER_NAME: 'DD_GIT_COMMIT_COMMITTER_NAME',
      DD_GIT_COMMIT_MESSAGE: 'DD_GIT_COMMIT_MESSAGE',
      DD_GIT_COMMIT_SHA: 'DD_GIT_COMMIT_SHA',
      DD_GIT_REPOSITORY_URL: 'DD_GIT_REPOSITORY_URL',
      DD_GIT_TAG: 'DD_GIT_TAG',
      DD_GIT_COMMIT_HEAD_SHA: 'DD_GIT_COMMIT_HEAD_SHA',
      DD_GIT_PULL_REQUEST_BASE_BRANCH: 'DD_GIT_PULL_REQUEST_BASE_BRANCH',
      DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA: 'DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA',
    }

    const expectedMetadata = ddMetadataToSpanTags(DD_METADATA)

    const assertions = JSON.parse(fs.readFileSync(upath.join(import.meta.dirname, 'ci-env', ciProvider), 'utf8')) as [
      {[key: string]: string},
      {[tag: string]: string},
    ][]

    it.each(assertions)('spec %#', (env, tags: SpanTags) => {
      process.env = {...env, ...DD_METADATA}
      const ciMetadata = getTags()
      // the tags below are deleted as they cannot be overridden by DD env variables
      // so we should ignore them in the comparison
      delete ciMetadata?.[CI_ENV_VARS]
      delete ciMetadata?.[CI_NODE_LABELS]
      delete ciMetadata?.[CI_NODE_NAME]
      delete ciMetadata?.[PR_NUMBER]
      delete ciMetadata?.[GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]
      // there is no DD_CI_PIPELINE_DISPLAY_NAME override, so this tag cannot be overridden by DD env variables
      delete ciMetadata?.[CI_PIPELINE_DISPLAY_NAME]
      expect(ciMetadata).toEqual(expectedMetadata)
    })
  })
})

describe('ci spec', () => {
  test('returns an empty object if the CI is not supported', () => {
    process.env = {}
    const tags = {
      ...getCISpanTags(),
      ...getUserCISpanTags(),
      ...getUserGitSpanTags(),
    }
    expect(tags).toEqual({})
  })

  CI_PROVIDERS.forEach((ciProvider) => {
    const assertions = JSON.parse(fs.readFileSync(upath.join(import.meta.dirname, 'ci-env', ciProvider), 'utf8')) as [
      {[key: string]: string},
      {[key: string]: string},
    ][]

    assertions.forEach(([env, expectedSpanTags], index) => {
      test(`reads env info for spec ${index} from ${ciProvider}`, () => {
        process.env = env
        const tags = {
          ...getCISpanTags(),
          ...getUserGitSpanTags(),
        }

        const {[CI_ENV_VARS]: envVars, [CI_NODE_LABELS]: nodeLabels, ...restOfTags} = tags
        const {
          [CI_ENV_VARS]: expectedEnvVars,
          [CI_NODE_LABELS]: expectedNodeLabels,
          ...restOfExpectedTags
        } = expectedSpanTags
        expect(restOfTags).toEqual(restOfExpectedTags)

        // `CI_ENV_VARS` key contains a dictionary, so we JSON parse it
        if (envVars && expectedEnvVars) {
          // eslint-disable-next-line vitest/no-conditional-expect
          expect(JSON.parse(envVars)).toEqual(JSON.parse(expectedEnvVars))
        }
        // `CI_NODE_LABELS` key contains an array, so we JSON parse it
        if (nodeLabels && expectedNodeLabels) {
          // eslint-disable-next-line vitest/no-conditional-expect
          expect(JSON.parse(nodeLabels)).toEqual(expect.arrayContaining(JSON.parse(expectedNodeLabels)))
        }
      })
    })
  })

  const githubAssertions = JSON.parse(
    fs.readFileSync(upath.join(import.meta.dirname, 'ci-env', 'github.json'), 'utf8')
  ) as [{[key: string]: string}, {[key: string]: string}][]

  describe('github actions pull request events', () => {
    afterEach(() => {
      delete process.env.GITHUB_BASE_REF
      delete process.env.GITHUB_EVENT_PATH
    })
    // We grab the first assertion because we only need to test one
    const [env] = githubAssertions[0]

    it('can read pull request data from GitHub Actions', () => {
      process.env = env
      process.env.GITHUB_BASE_REF = 'datadog:main'
      process.env.GITHUB_EVENT_PATH = upath.join(import.meta.dirname, 'ci-fixtures', 'github_event_payload.json')
      const {
        [GIT_PULL_REQUEST_BASE_BRANCH]: pullRequestBaseBranch,
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: pullRequestBaseBranchHeadSha,
        [GIT_HEAD_SHA]: headCommitSha,
        [PR_NUMBER]: prNumber,
      } = getCISpanTags() as SpanTags

      expect({
        pullRequestBaseBranch,
        pullRequestBaseBranchHeadSha,
        headCommitSha,
        prNumber,
      }).toEqual({
        pullRequestBaseBranch: 'datadog:main',
        pullRequestBaseBranchHeadSha: '52e0974c74d41160a03d59ddc73bb9f5adab054b',
        headCommitSha: 'df289512a51123083a8e6931dd6f57bb3883d4c4',
        prNumber: '1',
      })
    })

    it('does not crash if GITHUB_EVENT_PATH is not a valid JSON file', () => {
      process.env = env
      process.env.GITHUB_BASE_REF = 'datadog:main'
      process.env.GITHUB_EVENT_PATH = upath.join(import.meta.dirname, 'fixtures', 'github_event_payload_malformed.json')
      const {
        [GIT_PULL_REQUEST_BASE_BRANCH]: pullRequestBaseBranch,
        [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: pullRequestBaseBranchSha,
        [GIT_HEAD_SHA]: headCommitSha,
      } = getCISpanTags() as SpanTags

      expect(pullRequestBaseBranch).toEqual('datadog:main')
      expect(pullRequestBaseBranchSha).toBeUndefined()
      expect(headCommitSha).toBeUndefined()
    })

    it('does not crash if GITHUB_EVENT_PATH is not a file', () => {
      process.env = env
      process.env.GITHUB_BASE_REF = 'datadog:main'
      process.env.GITHUB_EVENT_PATH = upath.join(import.meta.dirname, 'fixtures', 'does_not_exist.json')
      const {
        [GIT_PULL_REQUEST_BASE_BRANCH]: pullRequestBaseBranch,
        [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: pullRequestBaseBranchSha,
        [GIT_HEAD_SHA]: headCommitSha,
      } = getCISpanTags() as SpanTags

      expect(pullRequestBaseBranch).toEqual('datadog:main')
      expect(pullRequestBaseBranchSha).toBeUndefined()
      expect(headCommitSha).toBeUndefined()
    })
  })
})

describe('CI merge commit metadata', () => {
  const mergeSha = 'B9F0FB3FDBb94c9d24b2c75b49663122a529e123'
  const headSha = '724FACA55Efebf66fc15bfccc34577c64c5480bd'

  test.each([
    {GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/pull/not-a-number/merge', GITHUB_SHA: mergeSha},
    {GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/pull/42/merge', GITHUB_SHA: 'invalid'},
    {GITLAB_CI: 'true', CI_MERGE_REQUEST_EVENT_TYPE: 'merged_result', CI_COMMIT_SHA: mergeSha},
    {
      GITLAB_CI: 'true',
      CI_MERGE_REQUEST_EVENT_TYPE: 'merge_train',
      CI_MERGE_REQUEST_IID: '42',
      CI_COMMIT_SHA: 'invalid',
    },
    {TRAVIS: 'true', TRAVIS_EVENT_TYPE: 'pull_request', TRAVIS_PULL_REQUEST: 'false', TRAVIS_COMMIT: mergeSha},
  ])('does not infer a merge commit from incomplete or invalid context: %j', (env) => {
    process.env = {...env}
    expect(getCISpanTags()?.[CI_GIT_MERGE_COMMIT_SHA]).toBeUndefined()
  })

  test.each([
    {APPVEYOR_REPO_PROVIDER: 'bitbucket'},
    {APPVEYOR_PULL_REQUEST_NUMBER: undefined},
    {APPVEYOR_PULL_REQUEST_NUMBER: 'not-a-number'},
    {APPVEYOR_PULL_REQUEST_HEAD_COMMIT: undefined},
    {APPVEYOR_PULL_REQUEST_HEAD_COMMIT: 'invalid'},
    {APPVEYOR_PULL_REQUEST_HEAD_COMMIT: mergeSha.toLowerCase()},
    {APPVEYOR_REPO_COMMIT: 'invalid'},
  ])('does not infer an AppVeyor merge without distinct valid GitHub PR SHAs: %j', (env) => {
    process.env = {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'github',
      APPVEYOR_PULL_REQUEST_NUMBER: '42',
      APPVEYOR_REPO_COMMIT: mergeSha,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT: headSha,
      ...env,
    }
    expect(getCISpanTags()?.[CI_GIT_MERGE_COMMIT_SHA]).toBeUndefined()
  })

  test('keeps the CI merge SHA separate from an explicit commit override', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_REF: 'refs/pull/42/merge',
      GITHUB_SHA: mergeSha,
      DD_GIT_COMMIT_SHA: headSha,
    }
    expect(getTags()).toMatchObject({
      [GIT_SHA]: headSha.toLowerCase(),
      [CI_GIT_MERGE_COMMIT_SHA]: mergeSha.toLowerCase(),
    })
  })
})

describe('getCIEnv', () => {
  test('unsupported CI provider', () => {
    process.env = {APPVEYOR: 'true'}
    expect(() => {
      getCIEnv()
    }).toThrow('Only providers [GitHub, GitLab, CircleCI, Buildkite, Jenkins, TeamCity, AzurePipelines] are supported')
  })

  test('buildkite', () => {
    process.env = {BUILDKITE: 'true'}
    expect(() => {
      getCIEnv()
    }).toThrow('Missing environment variables [BUILDKITE_BUILD_ID,BUILDKITE_JOB_ID]')

    process.env = {BUILDKITE: 'true', BUILDKITE_BUILD_ID: 'build-id', BUILDKITE_JOB_ID: 'job-id'}
    expect(getCIEnv()).toEqual({
      ciEnv: {BUILDKITE_BUILD_ID: 'build-id', BUILDKITE_JOB_ID: 'job-id'},
      provider: 'buildkite',
    })
  })

  test('circleci', () => {
    process.env = {CIRCLECI: 'true'}
    expect(() => {
      getCIEnv()
    }).toThrow('Missing environment variables [CIRCLE_WORKFLOW_ID,CIRCLE_BUILD_NUM]')

    process.env = {CIRCLECI: 'true', CIRCLE_WORKFLOW_ID: 'build-id', CIRCLE_BUILD_NUM: '10'}
    expect(getCIEnv()).toEqual({
      ciEnv: {CIRCLE_WORKFLOW_ID: 'build-id', CIRCLE_BUILD_NUM: '10'},
      provider: 'circleci',
    })
  })

  test('gitlab', () => {
    process.env = {GITLAB_CI: 'true'}
    expect(() => {
      getCIEnv()
    }).toThrow('Missing environment variables [CI_PROJECT_URL,CI_PIPELINE_ID,CI_JOB_ID,CI_JOB_STAGE]')

    process.env = {
      GITLAB_CI: 'true',
      CI_PIPELINE_ID: 'build-id',
      CI_JOB_ID: '10',
      CI_PROJECT_URL: 'url',
      CI_JOB_STAGE: 'test',
    }
    expect(getCIEnv()).toEqual({
      ciEnv: {CI_PIPELINE_ID: 'build-id', CI_JOB_ID: '10', CI_PROJECT_URL: 'url', CI_JOB_STAGE: 'test'},
      provider: 'gitlab',
    })
  })

  test('jenkins', () => {
    process.env = {JENKINS_URL: 'something'}
    expect(() => {
      getCIEnv()
    }).toThrow('Missing environment variables [DD_CUSTOM_PARENT_ID,DD_CUSTOM_TRACE_ID]')

    process.env = {JENKINS_URL: 'something', DD_CUSTOM_PARENT_ID: 'span-id', DD_CUSTOM_TRACE_ID: 'trace-id'}
    expect(getCIEnv()).toEqual({
      ciEnv: {DD_CUSTOM_PARENT_ID: 'span-id', DD_CUSTOM_TRACE_ID: 'trace-id'},
      provider: 'jenkins',
    })

    // DD_CUSTOM_STAGE_ID is optional (allowed to be missing)
    process.env = {
      JENKINS_URL: 'something',
      DD_CUSTOM_PARENT_ID: 'span-id',
      DD_CUSTOM_TRACE_ID: 'trace-id',
      DD_CUSTOM_STAGE_ID: 'stage-id',
    }
    expect(getCIEnv()).toEqual({
      ciEnv: {DD_CUSTOM_PARENT_ID: 'span-id', DD_CUSTOM_TRACE_ID: 'trace-id', DD_CUSTOM_STAGE_ID: 'stage-id'},
      provider: 'jenkins',
    })
  })

  test('teamcity', () => {
    process.env = {TEAMCITY_VERSION: 'something'}
    expect(() => {
      getCIEnv()
    }).toThrow('Missing environment variables [DATADOG_BUILD_ID]')

    process.env = {TEAMCITY_VERSION: 'something', DATADOG_BUILD_ID: 'build-id'}
    expect(getCIEnv()).toEqual({
      ciEnv: {DATADOG_BUILD_ID: 'build-id'},
      provider: 'teamcity',
    })
  })

  test('github', () => {
    process.env = {GITHUB_ACTIONS: 'true'}
    expect(() => {
      getCIEnv()
    }).toThrow(
      'Missing environment variables [GITHUB_SERVER_URL,GITHUB_REPOSITORY,GITHUB_RUN_ID,GITHUB_RUN_ATTEMPT,GITHUB_JOB]'
    )

    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'build',
    }
    expect(getCIEnv()).toEqual({
      ciEnv: {
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'build',
      },
      provider: 'github',
    })

    // DD_GITHUB_JOB_NAME and JOB_CHECK_RUN_ID are optional (allowed to be missing)
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'build',
      DD_GITHUB_JOB_NAME: 'my-job',
      JOB_CHECK_RUN_ID: '987654321',
    }
    expect(getCIEnv()).toEqual({
      ciEnv: {
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'build',
        DD_GITHUB_JOB_NAME: 'my-job',
        JOB_CHECK_RUN_ID: '987654321',
      },
      provider: 'github',
    })
  })

  test('azurepipelines', () => {
    process.env = {TF_BUILD: 'something'}
    expect(() => {
      getCIEnv()
    }).toThrow(
      'Missing environment variables [SYSTEM_TEAMPROJECTID,BUILD_BUILDID,SYSTEM_JOBID,SYSTEM_STAGENAME,SYSTEM_STAGEATTEMPT]'
    )

    process.env = {
      TF_BUILD: 'something',
      SYSTEM_TEAMPROJECTID: 'project-id',
      BUILD_BUILDID: '55',
      SYSTEM_JOBID: 'job-id',
      SYSTEM_STAGENAME: 'Build',
      SYSTEM_STAGEATTEMPT: '1',
    }
    expect(getCIEnv()).toEqual({
      ciEnv: {
        SYSTEM_TEAMPROJECTID: 'project-id',
        BUILD_BUILDID: '55',
        SYSTEM_JOBID: 'job-id',
        SYSTEM_STAGENAME: 'Build',
        SYSTEM_STAGEATTEMPT: '1',
      },
      provider: 'azurepipelines',
    })
  })
})

describe('isInteractive', () => {
  let originalEnv: NodeJS.ProcessEnv
  let mockStream: Partial<NodeJS.WriteStream>

  beforeEach(() => {
    originalEnv = {...process.env}
    mockStream = {isTTY: true}
  })

  afterEach(() => {
    process.env = originalEnv
  })

  test('returns true when not in CI, TERM is not "dumb", and stream isTTY is true', () => {
    delete process.env.CI
    process.env.TERM = 'xterm'

    expect(isInteractive({stream: mockStream as NodeJS.WriteStream})).toBe(true)
  })

  test('returns false when in CI', () => {
    process.env.CI = 'true'
    process.env.TERM = 'xterm'

    expect(isInteractive({stream: mockStream as NodeJS.WriteStream})).toBe(false)
  })

  test('returns false when TERM is "dumb"', () => {
    delete process.env.CI
    process.env.TERM = 'dumb'

    expect(isInteractive({stream: mockStream as NodeJS.WriteStream})).toBe(false)
  })

  test('returns false when stream is not a TTY', () => {
    delete process.env.CI
    process.env.TERM = 'xterm'
    mockStream.isTTY = false

    expect(isInteractive({stream: mockStream as NodeJS.WriteStream})).toBe(false)
  })

  test('returns false when stream is undefined', () => {
    delete process.env.CI
    process.env.TERM = 'xterm'

    expect(isInteractive({stream: undefined})).toBe(false)
  })

  test('uses default process.stdout when no stream is provided', () => {
    delete process.env.CI
    process.env.TERM = 'xterm'
    process.stdout.isTTY = true

    expect(isInteractive()).toBe(true)
  })

  test('returns false when process.stdout is not a TTY and no stream is provided', () => {
    delete process.env.CI
    process.env.TERM = 'xterm'
    process.stdout.isTTY = false

    expect(isInteractive()).toBe(false)
  })
})

describe('getGithubJobDisplayNameFromLogs', () => {
  const mockedFs = fs as Mocked<typeof fs>

  beforeEach(() => {
    process.env = {
      GITHUB_ACTIONS: 'true',
    }
    // Default: SaaS patterns expand to the synthetic hosted dirs; everything
    // else expands to nothing. Individual tests can override.
    mockedGlobSync.mockImplementation((pattern: string) => {
      if (githubWellKnownDiagnosticDirPatternsUnix.includes(pattern)) {
        return [HOSTED_SAAS_DIAG_DIR_UNIX]
      }
      if (githubWellKnownDiagnosticDirPatternsWin.includes(pattern)) {
        return [HOSTED_SAAS_DIAG_DIR_WIN]
      }

      return []
    })
  })
  afterEach(() => {
    vi.resetAllMocks()
  })

  const getNotFoundFsError = (): Error => {
    const error = new Error('not found')
    Object.assign(error, {code: 'ENOENT'})

    return error
  }

  const mockLogFileDirent = (logFileName: string) => {
    return {
      name: logFileName as any,
      isFile: () => true,
      isDirectory: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      parentPath: '',
      path: '',
    }
  }

  const sampleLogContent = (jobDisplayName: string): string => `
    [2025-09-15 10:14:00Z INFO Worker] Waiting to receive the job message from the channel.
    [2025-09-15 10:14:00Z INFO ProcessChannel] Receiving message of length 22985, with hash 'abcdef'
    [2025-09-15 10:14:00Z INFO Worker] Message received.
    [2025-09-15 10:14:00Z INFO Worker] Job message:
    {
      "jobId": "95a4619c-e316-542f-8a21-74cd5a8ac9ca",
      "jobDisplayName": ${JSON.stringify(jobDisplayName)},
      "jobName": "__default"
    }`

  // Variant with system.orchestrationId variable — reflects real runner log format.
  // ACTIONS_ORCHESTRATION_ID is sourced from this variable, so they always share the same value.
  const sampleLogContentWithOrchestrationId = (jobDisplayName: string, orchestrationId: string): string => `
    [2025-09-15 10:14:00Z INFO Worker] Waiting to receive the job message from the channel.
    [2025-09-15 10:14:00Z INFO ProcessChannel] Receiving message of length 22985, with hash 'abcdef'
    [2025-09-15 10:14:00Z INFO Worker] Message received.
    [2025-09-15 10:14:00Z INFO Worker] Job message:
    {
      "jobId": "95a4619c-e316-542f-8a21-74cd5a8ac9ca",
      "jobDisplayName": ${JSON.stringify(jobDisplayName)},
      "jobName": "__default",
      "variables": {
        "system.orchestrationId": {
          "value": "${orchestrationId}",
          "isSecret": false
        }
      }
    }`

  const sampleLogFileName = 'Worker_20251014-083000.log'
  const sampleJobDisplayName = 'build-and-test'

  const mockReaddirSync = (targetDir: fs.PathLike, logFileName: string) => {
    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      if (String(pathToRead) === String(targetDir)) {
        return [mockLogFileDirent(logFileName)]
      }
      throw getNotFoundFsError()
    })
  }

  test('should find and return the job display name (SaaS)', () => {
    const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX // SaaS directory
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
    expect(mockedFs.readFileSync).toHaveBeenCalledWith(`${targetDir}/${sampleLogFileName}`, 'utf-8')
  })

  test('should find and return the job display name (self-hosted)', () => {
    const targetDir = githubWellKnownDiagnosticDirsUnix[0] // self-hosted directory
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
    expect(mockedFs.readFileSync).toHaveBeenCalledWith(`${targetDir}/${sampleLogFileName}`, 'utf-8')
  })

  test('should find and return the job display name in opt directory', () => {
    const targetDir = githubWellKnownDiagnosticDirsUnix[1]
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
    expect(mockedFs.readFileSync).toHaveBeenCalledWith(`${targetDir}/${sampleLogFileName}`, 'utf-8')
  })

  test('should find the job display name at <runnerRoot>/_diag derived from RUNNER_TEMP', () => {
    process.env.RUNNER_TEMP = '/home/runner/_work/_temp'
    const targetDir = '/home/runner/_diag'
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
    expect(mockedFs.readFileSync).toHaveBeenCalledWith(`${targetDir}/${sampleLogFileName}`, 'utf-8')
  })

  test('should find the job display name at /home/runner/_diag when RUNNER_TEMP resolves to root', () => {
    process.env.RUNNER_TEMP = '/__w/_temp'
    const targetDir = '/home/runner/_diag'
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
  })

  test('should find the job display name at $HOME/_diag on a non-standard runner home', () => {
    process.env.HOME = '/custom/runner-home'
    const targetDir = '/custom/runner-home/_diag'
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
  })

  test('should read a duplicated candidate directory only once', () => {
    process.env.RUNNER_TEMP = '/home/runner/_work/_temp'
    process.env.HOME = '/home/runner'

    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      if (String(pathToRead) === '/home/runner/_diag') {
        return []
      }
      throw getNotFoundFsError()
    })

    getGithubJobNameFromLogs(createMockContext() as BaseContext)

    const reads = mockedFs.readdirSync.mock.calls.filter((call) => String(call[0]) === '/home/runner/_diag')
    expect(reads).toHaveLength(1)
  })

  test('should find and return the job display name windows (SaaS)', () => {
    process.env.RUNNER_OS = 'Windows'
    const targetDir = HOSTED_SAAS_DIAG_DIR_WIN
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
    expect(mockedFs.readFileSync).toHaveBeenCalledWith(`${targetDir}/${sampleLogFileName}`, 'utf-8')
  })

  test('should find and return the job display name windows (self-hosted)', () => {
    process.env.RUNNER_OS = 'Windows'
    const targetDir = githubWellKnownDiagnosticDirsWin[0]
    const logContent = sampleLogContent(sampleJobDisplayName)

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe(sampleJobDisplayName)
    expect(mockedFs.readdirSync).toHaveBeenCalledWith(targetDir, {withFileTypes: true})
    expect(mockedFs.readFileSync).toHaveBeenCalledWith(`${targetDir}/${sampleLogFileName}`, 'utf-8')
  })

  test('should check multiple log files until the display name is found', () => {
    const logContent1 = 'no job display name here'
    const logContent2 = 'nor here'
    const logContent3 = sampleLogContent('my job name')

    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      return [mockLogFileDirent('Worker_1.log'), mockLogFileDirent('Worker_2.log'), mockLogFileDirent('Worker_3.log')]
    })
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent1)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent2)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent3)

    const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

    expect(jobName).toBe('my job name')
  })

  test('no diagnostic log directories found', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      throw getNotFoundFsError()
    })

    const context = createMockContext() as BaseContext & MockCommandContext
    const jobName = getGithubJobNameFromLogs(context)

    expect(jobName).toBe(undefined)
    expect(context.stderr.toString()).toContain('could not find GitHub diagnostic log files')
  })

  test('no worker log files found in any directory', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      return [mockLogFileDirent('random_file_1'), mockLogFileDirent('random_file_2')]
    })

    const context = createMockContext() as BaseContext & MockCommandContext
    const jobName = getGithubJobNameFromLogs(context)

    expect(jobName).toBe(undefined)
    expect(context.stderr.toString()).toContain('could not find GitHub diagnostic log files')
  })

  describe.each([
    ['diag dir', '_diag'],
    ['cached diag dir', 'cached', '_diag'],
    ['actions-runner cached diag dir', 'actions-runner', 'cached', '_diag'],
    ['actions-runner diag dir', 'actions-runner', '_diag'],
  ])('should derive and try the %s from RUNNER_TEMP', (_description, ...routeParts) => {
    beforeEach(() => {
      const runnerTemp = '/home/actions/actions-runner/_work/_temp'
      process.env.RUNNER_TEMP = runnerTemp
      const runnerRoot = upath.resolve(runnerTemp, '..', '..')
      const derivedDiagDir = upath.join(runnerRoot, ...routeParts)
      const logContent = sampleLogContent(sampleJobDisplayName)

      // The bounded-depth globs emitted by getGithubDiagnosticDirsFromEnv are
      // the only way paths with intermediate segments (e.g. cached/_diag) are
      // reached now, so expand them to the test's target when the route
      // contains an intermediate segment.
      const cachedPatterns = new Set([
        `${runnerRoot}/*/_diag`,
        `${runnerRoot}/*/*/_diag`,
        `${runnerRoot}/actions-runner/*/_diag`,
        `${runnerRoot}/actions-runner/*/*/_diag`,
        ...githubWellKnownDiagnosticDirPatternsUnix,
        ...githubWellKnownDiagnosticDirPatternsWin,
      ])
      mockedGlobSync.mockImplementation((pattern: string) => {
        if (routeParts.includes('cached') && cachedPatterns.has(pattern)) {
          return [derivedDiagDir]
        }

        return []
      })

      mockReaddirSync(derivedDiagDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)
    })

    test('and read the GitHub job display name from logs', () => {
      const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)
      expect(jobName).toBe(sampleJobDisplayName)
    })
  })

  test('log files found but none contain the display name', () => {
    const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
    const logContent = 'This log does not have the job display name.'

    mockReaddirSync(targetDir, sampleLogFileName)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

    const context = createMockContext() as BaseContext & MockCommandContext
    const jobName = getGithubJobNameFromLogs(context)

    expect(jobName).toBe(undefined)
    expect(context.stderr.toString()).toContain('could not find "jobDisplayName" attribute in GitHub diagnostic logs')
  })

  test('reading a directory throws an unexpected error', () => {
    const accessDeniedError = new Error('access denied')
    Object.assign(accessDeniedError, {code: 'EACCES'})

    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      throw accessDeniedError
    })

    const context = createMockContext() as BaseContext & MockCommandContext
    const jobName = getGithubJobNameFromLogs(context)

    expect(jobName).toBe(undefined)
    expect(context.stderr.toString()).toContain('error reading GitHub diagnostic log files: access denied')
  })

  test('other unexpected errors', () => {
    const err = Error('some error')

    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      throw err
    })

    const context = createMockContext() as BaseContext & MockCommandContext
    let jobName = getGithubJobNameFromLogs(context)

    expect(jobName).toBe(undefined)
    expect(context.stderr.toString()).toContain('error reading GitHub diagnostic log files: some error')

    const stringErr = 'hello error'
    vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw stringErr
    })

    jobName = getGithubJobNameFromLogs(context)
    expect(jobName).toBe(undefined)
    expect(context.stderr.toString()).toContain('error reading GitHub diagnostic log files: hello error')
  })

  // Comprehensive tests for job names with special characters
  describe('job names with quotes', () => {
    test('should parse job name with single quoted word', () => {
      const jobName = 'Build "production" artifacts'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with multiple quotes', () => {
      const jobName = 'Test "foo" and "bar"'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse complex job name with quotes and special chars', () => {
      const jobName = 'End-to-End Tests (@org/backend, "features/a*", apps/backend)'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })
  })

  describe('job names with backslashes', () => {
    test('should parse job name with Windows paths', () => {
      const jobName = 'Path\\\\to\\\\file'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with regex patterns', () => {
      const jobName = 'Regex \\\\d+ test'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with literal escape sequences', () => {
      const jobName = 'Literal \\\\n and \\\\t'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })
  })

  describe('matrix jobs', () => {
    test('should parse basic matrix job', () => {
      const jobName = 'Build (ubuntu-latest, 18.x)'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse matrix job with quotes', () => {
      const jobName = 'Test (macos, "3.9")'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })
  })

  describe('reusable workflows', () => {
    test('should parse job name with slashes', () => {
      const jobName = 'Terraform CI / Validate'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with multiple levels', () => {
      const jobName = 'CI / CD / Deploy'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })
  })

  describe('unicode and emojis', () => {
    test('should parse job name with emojis', () => {
      const jobName = '🚀 Deploy to production'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with Chinese characters', () => {
      const jobName = '测试任务'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with Japanese characters', () => {
      const jobName = 'テストジョブ'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with Arabic characters', () => {
      const jobName = 'اختبار العمل'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with Cyrillic characters', () => {
      const jobName = 'Тестовое задание'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })
  })

  describe('special characters', () => {
    test('should parse job name with parentheses and brackets', () => {
      const jobName = 'Test [feature] (branch)'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })

    test('should parse job name with symbols', () => {
      const jobName = 'Build @scope/package #123'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })
  })

  describe('complex combinations', () => {
    test('should parse job name with everything combined', () => {
      const jobName = '🔧 Build "app-v2.0" (@org/repo, ubuntu-latest, node-18.x) ✅'
      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      const logContent = sampleLogContent(jobName)

      mockReaddirSync(targetDir, sampleLogFileName)
      vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)

      const result = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(result).toBe(jobName)
    })
  })

  describe('Worker log identification with ACTIONS_ORCHESTRATION_ID', () => {
    // ACTIONS_ORCHESTRATION_ID is set by the runner (>= v2.331.0, feature-flag gated) from the
    // system.orchestrationId variable in the job message. The runner serializes that variable
    // into the Worker log, so matching the full value is a unique-per-job identifier.
    // When ACTIONS_ORCHESTRATION_ID is not set (older runners), we fall back to the original
    // behavior: return all logs and iterate until jobDisplayName is found.
    //
    // Value format (server-generated, opaque to the runner):
    //   Non-matrix job:        <planId>.<yaml-job-key>.__default
    //     e.g. 9f25551c-ce16-4f8f-a662-8575df3d1354.build-and-test.__default
    //   Single-dimension matrix: <planId>.<yaml-job-key>.<matrix-value>
    //     e.g. 9f25551c-ce16-4f8f-a662-8575df3d1354.build-and-test.22
    //   Multi-dimension matrix: <planId>.<yaml-job-key>.<val1>.<val2>[...]
    //     e.g. 9f25551c-ce16-4f8f-a662-8575df3d1354.test.ubuntu-22.04.20
    //
    // planId is a GUID that is shared across all jobs in the same workflow run. It is NOT
    // unique per job, which is why we match on the full orchestration ID rather than planId alone.

    test('should find the correct Worker log via system.orchestrationId', () => {
      // Non-matrix job format: <planId>.<yaml-job-key>.__default
      const orchestrationId = '9f25551c-ce16-4f8f-a662-8575df3d1354.build-and-test.__default'
      const originalEnv = process.env
      process.env = {...originalEnv, ACTIONS_ORCHESTRATION_ID: orchestrationId}

      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX
      mockReaddirSync(targetDir, 'Worker_20251014-083000.log')
      vi.spyOn(fs, 'readFileSync').mockReturnValue(
        sampleLogContentWithOrchestrationId('correct-job-name', orchestrationId)
      )

      const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      expect(jobName).toBe('correct-job-name')
      process.env = originalEnv
    })

    test('should check logs newest-first when ACTIONS_ORCHESTRATION_ID is not set (runner < v2.331.0)', () => {
      // Runners older than v2.331.0 (or without the feature flag) do not set ACTIONS_ORCHESTRATION_ID.
      // On a multi-runner, multiple Worker logs exist. Iterating newest-first ensures the current
      // job's log (most recent) is found first.
      const originalEnv = process.env
      process.env = {...originalEnv}
      delete process.env.ACTIONS_ORCHESTRATION_ID

      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX

      vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
        if (String(pathToRead) === String(targetDir)) {
          return [
            mockLogFileDirent('Worker_20251014-083000.log'), // previous job (older timestamp)
            mockLogFileDirent('Worker_20251014-090000.log'), // current job (newer timestamp)
          ]
        }
        throw getNotFoundFsError()
      })

      vi.spyOn(fs, 'readFileSync').mockImplementation((filePath: any) => {
        const filePathStr = String(filePath)
        if (filePathStr.includes('Worker_20251014-083000.log')) {
          return sampleLogContent('previous-job-name')
        }
        if (filePathStr.includes('Worker_20251014-090000.log')) {
          return sampleLogContent('current-job-name')
        }

        return ''
      })

      const jobName = getGithubJobNameFromLogs(createMockContext() as BaseContext)

      // The newest log (090000) is the current job's log and must be returned first
      expect(jobName).toBe('current-job-name')
      process.env = originalEnv
    })

    test('should check logs newest-first when system.orchestrationId is not found in any log', () => {
      // ACTIONS_ORCHESTRATION_ID is set but system.orchestrationId is absent from all logs
      // (e.g., a runner that sets the env var but does not yet write it to the log).
      // We emit a warning and fall back to newest-first iteration so multi-runners still
      // pick the current job's log correctly.
      // Non-matrix format: <planId>.<yaml-job-key>.__default
      const orchestrationId = '9f25551c-ce16-4f8f-a662-8575df3d1354.build-and-test.__default'
      const originalEnv = process.env
      process.env = {...originalEnv, ACTIONS_ORCHESTRATION_ID: orchestrationId}

      const targetDir = HOSTED_SAAS_DIAG_DIR_UNIX

      vi.spyOn(fs, 'readdirSync').mockImplementation((pathToRead) => {
        if (String(pathToRead) === String(targetDir)) {
          return [
            mockLogFileDirent('Worker_20251014-083000.log'), // previous job (older timestamp)
            mockLogFileDirent('Worker_20251014-090000.log'), // current job (newer timestamp)
          ]
        }
        throw getNotFoundFsError()
      })

      vi.spyOn(fs, 'readFileSync').mockImplementation((filePath: any) => {
        const filePathStr = String(filePath)
        // Neither log contains system.orchestrationId
        if (filePathStr.includes('Worker_20251014-083000.log')) {
          return sampleLogContent('previous-job-name')
        }
        if (filePathStr.includes('Worker_20251014-090000.log')) {
          return sampleLogContent('current-job-name')
        }

        return ''
      })

      const context = createMockContext() as BaseContext & MockCommandContext
      const jobName = getGithubJobNameFromLogs(context)

      expect(jobName).toBe('current-job-name')
      expect(context.stderr.toString()).toContain('Could not find Worker log via system.orchestrationId')
      process.env = originalEnv
    })
  })
})

describe('shouldGetGitHubJobDisplayName', () => {
  test('should get github display name', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
    }
    expect(shouldGetGithubJobDisplayName()).toBe(true)
  })

  test('should not get github display name if set manually', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      DD_GITHUB_JOB_NAME: 'value set by user',
    }
    expect(shouldGetGithubJobDisplayName()).toBe(false)
  })

  test('should not get github display name if not from GitHub', () => {
    process.env = {
      CIRCLECI: 'true',
    }
    expect(shouldGetGithubJobDisplayName()).toBe(false)
  })
})

describe('getGithubStepInfoFromLogs', () => {
  const makeLogContent = (jobMessage: object) =>
    `[2025-09-15 10:14:00Z INFO Worker] Job message:\n${JSON.stringify(jobMessage)}`

  const mockDiagDir = (logContent: string) => {
    vi.spyOn(fs, 'readdirSync').mockReturnValue([
      {
        name: 'Worker_1.log' as any,
        isFile: () => true,
        isDirectory: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        isSymbolicLink: () => false,
        isFIFO: () => false,
        isSocket: () => false,
        parentPath: '',
        path: '',
      },
    ])
    vi.spyOn(fs, 'readFileSync').mockReturnValue(logContent)
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('returns step info when GITHUB_ACTION matches a contextName', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTION: '__run_2',
    }
    const logContent = makeLogContent({
      jobDisplayName: 'build-and-test',
      steps: [{contextName: '__checkout'}, {contextName: '__run'}, {contextName: '__run_2'}, {contextName: '__run_3'}],
    })
    mockDiagDir(logContent)

    const result = getGithubStepInfoFromLogs(createMockContext() as BaseContext)
    expect(result).toEqual({jobDisplayName: 'build-and-test', stepIndex: 2})
  })

  test('returns stepIndex 0 when matching first step', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTION: '__run',
    }
    const logContent = makeLogContent({
      jobDisplayName: 'my-job',
      steps: [{contextName: '__run'}, {contextName: '__run_2'}],
    })
    mockDiagDir(logContent)

    const result = getGithubStepInfoFromLogs(createMockContext() as BaseContext)
    expect(result).toEqual({jobDisplayName: 'my-job', stepIndex: 0})
  })

  test('throws when GITHUB_ACTION does not match any step', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTION: '__run_99',
    }
    const logContent = makeLogContent({
      jobDisplayName: 'my-job',
      steps: [{contextName: '__run'}, {contextName: '__run_2'}],
    })
    mockDiagDir(logContent)

    expect(() => getGithubStepInfoFromLogs(createMockContext() as BaseContext)).toThrow(
      'Could not find step info in GitHub diagnostic logs'
    )
  })

  test('throws when steps array is missing', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTION: '__run',
    }
    const logContent = makeLogContent({
      jobDisplayName: 'my-job',
    })
    mockDiagDir(logContent)

    expect(() => getGithubStepInfoFromLogs(createMockContext() as BaseContext)).toThrow(
      'Could not find step info in GitHub diagnostic logs'
    )
  })

  test('throws when not GitHub provider', () => {
    process.env = {
      CIRCLECI: 'true',
      GITHUB_ACTION: '__run',
    }

    expect(() => getGithubStepInfoFromLogs(createMockContext() as BaseContext)).toThrow(
      'Step level is only supported for GitHub Actions'
    )
  })

  test('throws when GITHUB_ACTION is not set', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
    }

    expect(() => getGithubStepInfoFromLogs(createMockContext() as BaseContext)).toThrow(
      'GITHUB_ACTION environment variable is not set'
    )
  })

  test('throws for malformed JSON in log', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTION: '__run',
    }
    mockDiagDir('[2025-09-15 10:14:00Z INFO Worker] Job message:\n{not valid json')

    expect(() => getGithubStepInfoFromLogs(createMockContext() as BaseContext)).toThrow(
      'Could not find step info in GitHub diagnostic logs'
    )
  })

  test('correctly parses pretty-printed Job message with nested objects in steps', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTION: '__run_2',
    }
    // Realistic log with pretty-printed JSON, nested objects in steps, and
    // surrounding log lines that could contain misleading matches
    const logContent = [
      '[2025-09-15 10:14:00Z INFO Worker] Waiting to receive the job message from the channel.',
      '[2025-09-15 10:14:00Z INFO Worker] Message received.',
      '[2025-09-15 10:14:00Z INFO Worker] Job message:',
      ' {',
      '  "jobDisplayName": "build-and-test",',
      '  "steps": [',
      '    {',
      '      "type": "action",',
      '      "reference": { "type": "repository", "name": "actions/checkout" },',
      '      "contextName": "__actions_checkout",',
      '      "id": "step-1"',
      '    },',
      '    {',
      '      "type": "action",',
      '      "reference": { "type": "script" },',
      '      "displayNameToken": { "lit": "Run step 1" },',
      '      "contextName": "__run",',
      '      "inputs": { "type": 2, "map": [{ "key": "script", "value": { "lit": "echo hello" } }] },',
      '      "id": "step-2"',
      '    },',
      '    {',
      '      "type": "action",',
      '      "reference": { "type": "script" },',
      '      "contextName": "__run_2",',
      '      "id": "step-3"',
      '    }',
      '  ],',
      '  "variables": { "system.github.job": { "value": "build" } },',
      '  "contextData": { "github": { "t": 2 } }',
      ' }',
      '[2025-09-15 10:14:00Z INFO ExecutionContext] Publish step telemetry for current step {',
      '  "stepContextName": "__actions_checkout"',
      '}.',
    ].join('\n')
    mockDiagDir(logContent)

    const result = getGithubStepInfoFromLogs(createMockContext() as BaseContext)
    expect(result).toEqual({jobDisplayName: 'build-and-test', stepIndex: 2})
  })

  test('ignores contextName outside of Job message steps array', () => {
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTION: '__actions_checkout',
    }
    // The telemetry after the Job message also contains stepContextName,
    // but the steps array does NOT contain __actions_checkout
    const logContent = [
      '[2025-09-15 10:14:00Z INFO Worker] Job message:',
      ' {',
      '  "jobDisplayName": "my-job",',
      '  "steps": [',
      '    { "contextName": "__run", "id": "step-1" }',
      '  ]',
      ' }',
      '[2025-09-15 10:14:00Z INFO ExecutionContext] stepContextName: "__actions_checkout"',
    ].join('\n')
    mockDiagDir(logContent)

    // Should NOT match __actions_checkout from the telemetry line — should throw instead
    expect(() => getGithubStepInfoFromLogs(createMockContext() as BaseContext)).toThrow(
      'Could not find step info in GitHub diagnostic logs'
    )
  })
})

describe('isGithubWindowsRunner', () => {
  test('linux runner', () => {
    process.env = {
      RUNNER_OS: 'Linux',
    }
    expect(isGithubWindowsRunner()).toBe(false)
  })

  test('mac runner', () => {
    process.env = {
      RUNNER_OS: 'macOS',
    }
    expect(isGithubWindowsRunner()).toBe(false)
  })

  test('windows runner', () => {
    process.env = {
      RUNNER_OS: 'Windows',
    }
    expect(isGithubWindowsRunner()).toBe(true)
  })
})

describe('GitLab PR target branch names', () => {
  test.each([
    ['refs/heads/main', 'main'],
    ['release/tags/v1', 'release/tags/v1'],
    ['release/origin/v1', 'release/origin/v1'],
    ['refs/heads/release/tags/v1', 'release/tags/v1'],
    ['refs/heads/release/origin/v1', 'release/origin/v1'],
    ['feature/refs/heads/nested', 'feature/refs/heads/nested'],
    ['origin/main', 'origin/main'],
    ['tags/v1', 'tags/v1'],
  ])('preserves branch components in %s', (targetBranch, expected) => {
    process.env = {
      GITLAB_CI: 'true',
      CI_MERGE_REQUEST_IID: '42',
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: targetBranch,
    }
    expect(getCISpanTags()?.[GIT_PULL_REQUEST_BASE_BRANCH]).toBe(expected)
  })
})

describe('Bitbucket PR pipeline tags', () => {
  const BASE_ENV = {
    BITBUCKET_BRANCH: 'feature/my-branch',
    BITBUCKET_BUILD_NUMBER: '42',
    BITBUCKET_CLONE_DIR: '/workspace',
    BITBUCKET_COMMIT: 'abc123def456abc123def456abc123def456abc1',
    BITBUCKET_GIT_HTTP_ORIGIN: 'https://bitbucket.org/myworkspace/myrepo.git',
    BITBUCKET_PIPELINE_UUID: '{pipeline-uuid}',
    BITBUCKET_REPO_FULL_NAME: 'myworkspace/myrepo',
    BITBUCKET_PR_ID: '10',
    BITBUCKET_PR_DESTINATION_BRANCH: 'main',
  }

  afterEach(() => {
    process.env = {}
  })

  it('sets base branch SHA from BITBUCKET_PR_DESTINATION_COMMIT when available', () => {
    process.env = {
      ...BASE_ENV,
      BITBUCKET_PR_DESTINATION_COMMIT: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    }
    const tags = getCISpanTags() as SpanTags
    expect(tags[GIT_PULL_REQUEST_BASE_BRANCH]).toBe('main')
    expect(tags[GIT_PULL_REQUEST_BASE_BRANCH_SHA]).toBe('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')
    expect(tags[PR_NUMBER]).toBe('10')
  })

  it('sets base branch without SHA when BITBUCKET_PR_DESTINATION_COMMIT is absent', () => {
    process.env = {...BASE_ENV}
    const tags = getCISpanTags() as SpanTags
    expect(tags[GIT_PULL_REQUEST_BASE_BRANCH]).toBe('main')
    expect(tags[GIT_PULL_REQUEST_BASE_BRANCH_SHA]).toBeUndefined()
    expect(tags[PR_NUMBER]).toBe('10')
  })
})

describe('parseLevels', () => {
  beforeEach(() => {
    // Buildkite supports the `pipeline` and `job` levels (no provider restriction on those).
    process.env = {BUILDKITE: 'true', BUILDKITE_BUILD_ID: 'id'}
  })

  test('parses a single level', () => {
    expect(parseLevels('pipeline')).toEqual({levels: ['pipeline']})
  })

  test('parses multiple levels, sorted by span depth regardless of input order', () => {
    expect(parseLevels('job,pipeline')).toEqual({levels: ['pipeline', 'job']})
  })

  test('dedupes repeated levels', () => {
    expect(parseLevels('pipeline,pipeline')).toEqual({levels: ['pipeline']})
  })

  test('trims whitespace around each member', () => {
    expect(parseLevels(' pipeline , job ')).toEqual({levels: ['pipeline', 'job']})
  })

  test.each([undefined, '', ',', ' , '])('errors on empty input %p', (input) => {
    const {levels, error} = parseLevels(input)
    expect(levels).toEqual([])
    expect(error).toBe('Level must be one of [pipeline, job, stage, step]')
  })

  test('errors when a member is unknown', () => {
    const {levels, error} = parseLevels('pipeline,bogus')
    expect(levels).toEqual([])
    expect(error).toBe('Level must be one of [pipeline, job, stage, step]')
  })

  test('errors when a member is unsupported for the current provider', () => {
    const {levels, error} = parseLevels('pipeline,stage')
    expect(levels).toEqual([])
    expect(error).toContain("Level 'stage' is only supported for providers")
  })
})

describe('processLevels', () => {
  const githubEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_SERVER_URL: 'url',
    GITHUB_REPOSITORY: 'repo',
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_JOB: 'build',
    GITHUB_ACTION: '__run',
  }

  const mockWorkerLog = (orchestrationId?: string) => {
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockReturnValue([
      {
        name: 'Worker_1.log' as any,
        isFile: () => true,
        isDirectory: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        isSymbolicLink: () => false,
        isFIFO: () => false,
        isSocket: () => false,
        parentPath: '',
        path: '',
      },
    ])
    const orchestrationLine = orchestrationId ? `"system.orchestrationId": "${orchestrationId}"\n` : ''
    const readFileSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue(
      `[2025-09-15 10:14:00Z INFO Worker] ${orchestrationLine}Job message:\n${JSON.stringify({
        jobDisplayName: 'real job name',
        steps: [{contextName: '__checkout'}, {contextName: '__run'}],
      })}`
    )

    return {readdirSpy, readFileSpy}
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('locates and reads the GitHub diagnostic logs once across levels', async () => {
    process.env = {...githubEnv}
    const {readdirSpy, readFileSpy} = mockWorkerLog()

    const anyFailed = await processLevels(createMockContext() as BaseContext, ['job', 'step'], {}, () =>
      Promise.resolve(0)
    )

    expect(anyFailed).toBe(false)
    // Without the shared cache, each of the job and step levels would re-glob and
    // re-read the same Worker log; the per-execution cache collapses that to one.
    expect(readdirSpy).toHaveBeenCalledTimes(1)
    expect(readFileSpy).toHaveBeenCalledTimes(1)
  })

  test('rethrows a fatal level error (annotated with the level) after sending earlier levels', async () => {
    // Force `step` enrichment to fail regardless of the host machine's filesystem layout
    // (real GitHub Actions runners may have Worker_*.log files under the well-known fallback dirs).
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    })
    process.env = {...githubEnv}
    const context = createMockContext() as BaseContext & MockCommandContext
    const sentLevels: number[] = []

    await expect(
      processLevels(context, ['pipeline', 'step'], {}, (_levelEnv, levelNumber) => {
        sentLevels.push(levelNumber)

        return Promise.resolve(0)
      })
    ).rejects.toThrow("level 'step'")

    expect(sentLevels).toEqual([0]) // pipeline was sent before the step level threw
  })

  test('selects the orchestrationId target log once across levels (cached)', async () => {
    process.env = {...githubEnv, ACTIONS_ORCHESTRATION_ID: 'orch-1'}
    mockWorkerLog('orch-1')
    const context = createMockContext() as BaseContext & MockCommandContext

    const anyFailed = await processLevels(context, ['job', 'step'], {}, () => Promise.resolve(0))

    expect(anyFailed).toBe(false)
    // The orchestrationId match runs once for the whole command, not once per level.
    expect(context.stdout.toString().match(/Found Worker log via system\.orchestrationId/g)).toHaveLength(1)
  })
})

describe('GitHub Actions parallel job tags', () => {
  const originalEnv = process.env
  const fixturesDir = upath.join(import.meta.dirname, 'fixtures', 'github-parallel')
  const readFixture = (name: string) => fs.readFileSync(upath.join(fixturesDir, name), 'utf8')

  const mockDiagFixture = (fixtureContent: string) => {
    vi.spyOn(fs, 'readdirSync').mockReturnValue([
      {
        name: 'Worker_20260101-000001-utc.log' as any,
        isFile: () => true,
        isDirectory: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        isSymbolicLink: () => false,
        isFIFO: () => false,
        isSocket: () => false,
        parentPath: '',
        path: '',
      },
    ])
    vi.spyOn(fs, 'readFileSync').mockReturnValue(fixtureContent)
  }

  afterEach(() => {
    process.env = originalEnv
    vi.restoreAllMocks()
  })

  test('extractGithubJobDiagMetadata extracts strategy, matrix presence, and non-secret vars without matching steps', () => {
    const metadata = extractGithubJobDiagMetadata(readFixture('worker-static-matrix.txt'))
    expect(metadata).toEqual({
      jobDisplayName: 'shard (2)',
      strategy: {jobIndex: 1, jobTotal: 4},
      hasMatrix: true,
      systemGithubJob: 'shard',
      systemOrchestrationId: '00000000-0000-0000-0000-000000000001.shard._2',
    })
  })

  test('extractGithubJobDiagMetadata treats matrix: null as hasMatrix=false', () => {
    const metadata = extractGithubJobDiagMetadata(readFixture('worker-nomatrix.txt'))
    expect(metadata).toEqual({
      jobDisplayName: 'nomatrix',
      strategy: {jobIndex: 0, jobTotal: 1},
      hasMatrix: false,
      systemGithubJob: 'nomatrix',
      systemOrchestrationId: '00000000-0000-0000-0000-000000000001.nomatrix.__default',
    })
  })

  test('extractGithubJobDiagMetadata returns undefined when Job message is absent', () => {
    expect(extractGithubJobDiagMetadata('{"jobDisplayName": "foo"}')).toBeUndefined()
  })

  test('extractGithubJobDiagMetadata ignores secret system variables', () => {
    const log = `Job message: ${JSON.stringify({
      jobDisplayName: 'secret-test',
      variables: {
        'system.github.job': {value: 'secret-job', isSecret: true},
        'system.orchestrationId': {value: 'plan.secret._1', isSecret: true},
      },
      contextData: {
        strategy: {'job-index': 0, 'job-total': 2},
        matrix: {a: 1},
      },
    })}`
    expect(extractGithubJobDiagMetadata(log)).toEqual({
      jobDisplayName: 'secret-test',
      strategy: {jobIndex: 0, jobTotal: 2},
      hasMatrix: true,
      systemGithubJob: undefined,
      systemOrchestrationId: undefined,
    })
  })

  test.each([
    {
      name: 'static matrix (shard)',
      fixture: 'worker-static-matrix.txt',
      orchId: '00000000-0000-0000-0000-000000000001.shard._2',
      expected: {
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '4',
      },
    },
    {
      name: 'static combo matrix (include/exclude, dot normalized)',
      fixture: 'worker-combo-matrix.txt',
      orchId: '00000000-0000-0000-0000-000000000001.combo.ubuntu-22_04_20',
      expected: {
        'ci.job.group': 'combo',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '3',
        'ci.job.parallel.node.total': '3',
      },
    },
    {
      name: 'custom named matrix (YAML key preserved as group)',
      fixture: 'worker-named-matrix.txt',
      orchId: '00000000-0000-0000-0000-000000000001.named._2',
      expected: {
        'ci.job.group': 'named',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '2',
      },
    },
    {
      name: 'dynamic matrix (fromJSON)',
      fixture: 'worker-dynamic-matrix.txt',
      orchId: '00000000-0000-0000-0000-000000000001.dynamic.integ_2',
      expected: {
        'ci.job.group': 'dynamic',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '3',
      },
    },
    {
      name: 'reusable workflow with inner matrix',
      fixture: 'worker-reusable-inner.txt',
      orchId: '00000000-0000-0000-0000-000000000001.reusable.a.inner.y',
      expected: {
        'ci.job.group': 'reusable.a.inner',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '2',
      },
    },
    {
      name: 'reusable workflow with caller-only matrix (group + type only)',
      fixture: 'worker-reusable-caller-only.txt',
      orchId: '00000000-0000-0000-0000-000000000001.callerOnly.java_lambda.get_parameters.__default',
      expected: {
        'ci.job.group': 'callerOnly.get_parameters',
        'ci.job.parallel.type': 'matrix',
      },
    },
    {
      name: 'non-matrix top-level control',
      fixture: 'worker-nomatrix.txt',
      orchId: '00000000-0000-0000-0000-000000000001.nomatrix.__default',
      expected: {},
    },
    {
      name: 'non-matrix reusable workflow control',
      fixture: 'worker-plain-reusable.txt',
      orchId: '00000000-0000-0000-0000-000000000001.plainReusable.get_parameters.__default',
      expected: {},
    },
  ])('getGithubParallelJobTags handles $name', ({fixture, orchId, expected}) => {
    const content = readFixture(fixture)
    mockDiagFixture(content)
    process.env = {
      GITHUB_ACTIONS: 'true',
      ACTIONS_ORCHESTRATION_ID: orchId,
    }
    const context = createMockContext() as BaseContext & MockCommandContext

    expect(getGithubParallelJobTags(context)).toEqual(expected)
    expect(context.stderr.toString()).toBe('')
  })

  test('fails closed on _diag parallel metadata when ACTIONS_ORCHESTRATION_ID is absent', () => {
    const diag = {
      jobDisplayName: 'shard (2)',
      strategy: {jobIndex: 1, jobTotal: 4},
      hasMatrix: true,
      systemGithubJob: 'shard',
      systemOrchestrationId: undefined,
    }
    expect(deriveGithubParallelJobTags(undefined, diag, undefined, 'shard')).toEqual({})
  })

  test('emits 1/1 for single-leg matrix (total=1, hasMatrix=true)', () => {
    const diag = {
      jobDisplayName: 'single (only)',
      strategy: {jobIndex: 0, jobTotal: 1},
      hasMatrix: true,
      systemGithubJob: 'single',
      systemOrchestrationId: 'plan.single.only',
    }
    expect(deriveGithubParallelJobTags('plan.single.only', diag)).toEqual({
      'ci.job.group': 'single',
      'ci.job.parallel.type': 'matrix',
      'ci.job.parallel.node.index': '1',
      'ci.job.parallel.node.total': '1',
    })
  })

  test.each([
    {
      name: '2-level all-non-matrix reusable skipped',
      orchId: 'plan.c0.c1.leaf.__default',
      displayName: 'c0 / c1 / leaf',
      expected: {},
    },
    {
      name: '2-level mixed reusable (outer matrix only) skipped as ambiguous',
      orchId: 'plan.c0.a.c1.leaf.__default',
      displayName: 'c0 (a) / c1 / leaf',
      expected: {},
    },
    {
      name: '2-level mixed reusable (inner caller matrix only) skipped as ambiguous',
      orchId: 'plan.c0.c1.x.leaf.__default',
      displayName: 'c0 / c1 (x) / leaf',
      expected: {},
    },
    {
      name: '2-level all-matrix reusable derived cleanly',
      orchId: 'plan.c0.a.c1.x.leaf.__default',
      displayName: 'c0 (a) / c1 (x) / leaf',
      expected: {
        'ci.job.group': 'c0.a.c1.leaf',
        'ci.job.parallel.type': 'matrix',
      },
    },
    {
      name: 'depth-1 caller with " / " in display name safely skipped (false negative)',
      orchId: 'plan.caller.java.leaf.__default',
      displayName: 'Build / Test (java) / leaf',
      expected: {},
    },
  ])('multi-level caller-only edge case: $name', ({orchId, displayName, expected}) => {
    const diag = {
      jobDisplayName: displayName,
      strategy: {jobIndex: 0, jobTotal: 1},
      hasMatrix: false,
      systemGithubJob: 'leaf',
      systemOrchestrationId: orchId,
    }
    expect(deriveGithubParallelJobTags(orchId, diag)).toEqual(expected)
  })

  test('container fallback without _diag uses ACTIONS_ORCHESTRATION_ID and DD_GITHUB_JOB_NAME silently', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const error = new Error('ENOTDIR') as NodeJS.ErrnoException
      error.code = 'ENOTDIR'
      throw error
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      ACTIONS_ORCHESTRATION_ID: 'plan.container_named._1',
      DD_GITHUB_JOB_NAME: 'container_named (1)',
    }
    const context = createMockContext() as BaseContext & MockCommandContext

    expect(getGithubParallelJobTags(context)).toEqual({
      'ci.job.group': 'container_named',
      'ci.job.parallel.type': 'matrix',
    })
    expect(context.stderr.toString()).toBe('')
  })

  test('container fallback uses DD_GITHUB_JOB_NAME for callDepth to skip 2-level non-matrix reusable', () => {
    expect(deriveGithubParallelJobTags('plan.c0.c1.leaf.__default', undefined, 'c0 / c1 / leaf')).toEqual({})
    expect(
      deriveGithubParallelJobTags(
        'plan.callerOnly.java.get_parameters.__default',
        undefined,
        'callerOnly (java) / get_parameters'
      )
    ).toEqual({
      'ci.job.group': 'callerOnly.get_parameters',
      'ci.job.parallel.type': 'matrix',
    })
  })

  test('skips caller-only inference when the display name (call depth) is unknown', () => {
    // Without a display name, `outer.first` may be a matrix caller leg or a nested non-matrix caller:
    // inferring would collapse distinct jobs (`plan.outer.first.leaf` and `plan.outer.second.leaf`) into `outer.leaf`.
    for (const orchId of ['plan.outer.first.leaf.__default', 'plan.outer.second.leaf.__default']) {
      expect(deriveGithubParallelJobTags(orchId, undefined, undefined)).toEqual({})
      const diag = {
        strategy: {jobIndex: 0, jobTotal: 1},
        hasMatrix: false,
        systemGithubJob: 'leaf',
        systemOrchestrationId: orchId,
      }
      expect(deriveGithubParallelJobTags(orchId, diag)).toEqual({})
    }
    // Known depth-1 caller matrix is still inferred
    expect(deriveGithubParallelJobTags('plan.outer.first.leaf.__default', undefined, 'outer (first) / leaf')).toEqual({
      'ci.job.group': 'outer.leaf',
      'ci.job.parallel.type': 'matrix',
    })
    // Segment count inconsistent with the call depth is skipped
    expect(deriveGithubParallelJobTags('plan.a.b.c.leaf.__default', undefined, 'a (b) / leaf')).toEqual({})
  })

  test('container fallback with no DD_GITHUB_JOB_NAME skips 1-level non-matrix reusable and tags direct matrix leg', () => {
    const plainReusableOrchId = '00000000-0000-0000-0000-000000000001.plainReusable.get_parameters.__default'
    expect(deriveGithubParallelJobTags(plainReusableOrchId, undefined, undefined)).toEqual({})
    expect(deriveGithubParallelJobTags('plan.container_unnamed._1', undefined, undefined)).toEqual({
      'ci.job.group': 'container_unnamed',
      'ci.job.parallel.type': 'matrix',
    })

    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      ACTIONS_ORCHESTRATION_ID: plainReusableOrchId,
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubParallelJobTags(context)).toEqual({})
    expect(context.stderr.toString()).toBe('')
  })

  test('ignores _diag strategy and matrix when ACTIONS_ORCHESTRATION_ID does not match system.orchestrationId', () => {
    const otherJobFixture = readFixture('worker-static-matrix.txt')
    const otherJobDiag = extractGithubJobDiagMetadata(otherJobFixture)!

    // Non-matrix job must not inherit another job's matrix tags (newest-log fallback / multi-runner host)
    expect(
      deriveGithubParallelJobTags('00000000-0000-0000-0000-000000000002.nomatrix.__default', otherJobDiag)
    ).toEqual({})
    // Missing system.orchestrationId in _diag is also ignored when ACTIONS_ORCHESTRATION_ID is set
    expect(
      deriveGithubParallelJobTags('00000000-0000-0000-0000-000000000002.nomatrix.__default', {
        ...otherJobDiag,
        systemOrchestrationId: undefined,
      })
    ).toEqual({})
    // Matrix job falls back to orchestration-ID-only tags rather than another job's index/total
    expect(deriveGithubParallelJobTags('00000000-0000-0000-0000-000000000002.other_matrix._1', otherJobDiag)).toEqual({
      'ci.job.group': 'other_matrix',
      'ci.job.parallel.type': 'matrix',
    })

    // End-to-end through getGithubParallelJobTags newest-log fallback
    mockDiagFixture(otherJobFixture)
    process.env = {
      GITHUB_ACTIONS: 'true',
      ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000002.nomatrix.__default',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubParallelJobTags(context)).toEqual({})
    expect(context.stderr.toString()).toBe('')
  })

  test('when ACTIONS_ORCHESTRATION_ID is absent, ignores _diag unless GITHUB_JOB matches system.github.job', () => {
    const otherJobFixture = readFixture('worker-static-matrix.txt')
    const otherJobDiag = extractGithubJobDiagMetadata(otherJobFixture)!

    // Non-matrix job reading another job's _diag (mismatched GITHUB_JOB) must get no parallel tags
    expect(deriveGithubParallelJobTags(undefined, otherJobDiag, 'nomatrix', 'nomatrix')).toEqual({})
    // Unset GITHUB_JOB must also ignore _diag
    expect(deriveGithubParallelJobTags(undefined, otherJobDiag, 'nomatrix', undefined)).toEqual({})
    // Missing system.github.job in _diag must also be ignored
    expect(
      deriveGithubParallelJobTags(undefined, {...otherJobDiag, systemGithubJob: undefined}, undefined, 'shard')
    ).toEqual({})

    // End-to-end probe: no ACTIONS_ORCHESTRATION_ID, GITHUB_JOB=nomatrix, newest Worker log belongs to shard (2)
    mockDiagFixture(otherJobFixture)
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'nomatrix',
      DD_GITHUB_JOB_NAME: 'nomatrix',
    }
    const mismatchContext = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubParallelJobTags(mismatchContext)).toEqual({})
    expect(mismatchContext.stderr.toString()).toBe('')

    // End-to-end probe: GITHUB_JOB unset
    process.env = {
      GITHUB_ACTIONS: 'true',
      DD_GITHUB_JOB_NAME: 'nomatrix',
    }
    const unsetContext = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubParallelJobTags(unsetContext)).toEqual({})
    expect(unsetContext.stderr.toString()).toBe('')
  })

  describe('official GitHub step contexts (DD_GITHUB_JOB_INDEX/TOTAL/MATRIX/GROUP)', () => {
    const noDiag = () =>
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        const error = new Error('ENOENT') as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      })
    const run = (env: Record<string, string>) => {
      process.env = {GITHUB_ACTIONS: 'true', ...env}
      const context = createMockContext() as BaseContext & MockCommandContext
      const tags = getGithubParallelJobTags(context)
      expect(context.stderr.toString()).toBe('')

      return tags
    }
    const full = (group: string, index: string, total: string) => ({
      'ci.job.group': group,
      'ci.job.parallel.type': 'matrix',
      'ci.job.parallel.node.index': index,
      'ci.job.parallel.node.total': total,
    })

    test('emits all four tags without _diag or ACTIONS_ORCHESTRATION_ID (container/self-hosted)', () => {
      noDiag()
      expect(
        run({GITHUB_JOB: 'test', DD_GITHUB_JOB_INDEX: '2', DD_GITHUB_JOB_TOTAL: '3', DD_GITHUB_MATRIX: '{"os":"a"}'})
      ).toEqual(full('test', '3', '3'))
      // total > 1 alone proves a matrix
      expect(run({GITHUB_JOB: 'test', DD_GITHUB_JOB_INDEX: '0', DD_GITHUB_JOB_TOTAL: '2'})).toEqual(
        full('test', '1', '2')
      )
      // non-empty matrix alone proves a matrix (single-leg included), no positions
      expect(run({GITHUB_JOB: 'test', DD_GITHUB_MATRIX: '{"os":"a"}'})).toEqual({
        'ci.job.group': 'test',
        'ci.job.parallel.type': 'matrix',
      })
      expect(
        run({GITHUB_JOB: 'test', DD_GITHUB_JOB_INDEX: '0', DD_GITHUB_JOB_TOTAL: '1', DD_GITHUB_MATRIX: '["x"]'})
      ).toEqual(full('test', '1', '1'))
    })

    test('group precedence: DD_GITHUB_JOB_GROUP > orchestration group > GITHUB_JOB', () => {
      noDiag()
      const env = {GITHUB_JOB: 'inner', DD_GITHUB_JOB_INDEX: '1', DD_GITHUB_JOB_TOTAL: '2'}
      expect(run({...env, ACTIONS_ORCHESTRATION_ID: 'plan.reusable.a.inner.y'})).toEqual(
        full('reusable.a.inner', '2', '2')
      )
      expect(
        run({...env, ACTIONS_ORCHESTRATION_ID: 'plan.reusable.a.inner.y', DD_GITHUB_JOB_GROUP: '  fam  '})
      ).toEqual(full('fam', '2', '2'))
      expect(run({...env, DD_GITHUB_JOB_GROUP: '   '})).toEqual(full('inner', '2', '2'))
      expect(run({DD_GITHUB_JOB_INDEX: '1', DD_GITHUB_JOB_TOTAL: '2'})).toEqual({})
    })

    test('official contexts override _diag strategy and matrix', () => {
      mockDiagFixture(readFixture('worker-static-matrix.txt'))
      const orch = {ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2'}
      expect(run({...orch, DD_GITHUB_JOB_INDEX: '3', DD_GITHUB_JOB_TOTAL: '5'})).toEqual(full('shard', '4', '5'))
      // Official non-matrix wins over a matrix _diag
      expect(run({...orch, DD_GITHUB_MATRIX: 'null', DD_GITHUB_JOB_INDEX: '0', DD_GITHUB_JOB_TOTAL: '1'})).toEqual({})
      // DD_GITHUB_JOB_GROUP alone renames the zero-config group and keeps _diag positions
      expect(run({...orch, DD_GITHUB_JOB_GROUP: 'fam'})).toEqual(full('fam', '2', '4'))
    })

    test.each(['null', 'false', '0', '{}', '[]', '', '   ', '""', '"  "', '{bad', 'undefined'])(
      'DD_GITHUB_MATRIX=%j does not count as a matrix',
      (matrix) => {
        noDiag()
        expect(run({GITHUB_JOB: 'job', DD_GITHUB_MATRIX: matrix})).toEqual({})
        expect(
          run({GITHUB_JOB: 'job', DD_GITHUB_MATRIX: matrix, DD_GITHUB_JOB_INDEX: '0', DD_GITHUB_JOB_TOTAL: '1'})
        ).toEqual({})
      }
    )

    test('non-blank primitive DD_GITHUB_MATRIX counts as a matrix', () => {
      noDiag()
      for (const matrix of ['1', 'true', '"x"']) {
        expect(run({GITHUB_JOB: 'job', DD_GITHUB_MATRIX: matrix})).toEqual({
          'ci.job.group': 'job',
          'ci.job.parallel.type': 'matrix',
        })
      }
    })

    test.each([
      ['-1', '3'],
      ['3', '3'],
      ['1.5', '3'],
      ['1', '3.0'],
      ['a', '3'],
      ['', '3'],
      ['0x1', '3'],
      ['1e0', '3'],
      ['9007199254740993', '9007199254740994'],
    ])('ignores invalid position index=%j total=%j but keeps matrix group', (index, total) => {
      noDiag()
      expect(
        run({GITHUB_JOB: 'job', DD_GITHUB_JOB_INDEX: index, DD_GITHUB_JOB_TOTAL: total, DD_GITHUB_MATRIX: '{"a":1}'})
      ).toEqual({'ci.job.group': 'job', 'ci.job.parallel.type': 'matrix'})
    })

    test('invalid or zero total does not prove a matrix', () => {
      noDiag()
      for (const total of ['0', '-2', 'abc', '2.5']) {
        expect(run({GITHUB_JOB: 'job', DD_GITHUB_JOB_INDEX: '0', DD_GITHUB_JOB_TOTAL: total})).toEqual({})
      }
    })

    test('official non-matrix still allows caller-only orchestration matrix', () => {
      noDiag()
      expect(
        run({
          ACTIONS_ORCHESTRATION_ID: 'plan.callerOnly.java.get_parameters.__default',
          DD_GITHUB_JOB_NAME: 'callerOnly (java) / get_parameters',
          DD_GITHUB_MATRIX: 'null',
          DD_GITHUB_JOB_INDEX: '0',
          DD_GITHUB_JOB_TOTAL: '1',
        })
      ).toEqual({'ci.job.group': 'callerOnly.get_parameters', 'ci.job.parallel.type': 'matrix'})
      expect(
        run({
          ACTIONS_ORCHESTRATION_ID: 'plan.plainReusable.get_parameters.__default',
          DD_GITHUB_MATRIX: '{}',
          DD_GITHUB_JOB_TOTAL: '1',
        })
      ).toEqual({})
    })
  })

  test('returns empty object on non-GitHub providers', () => {
    process.env = {
      GITLAB_CI: 'true',
      ACTIONS_ORCHESTRATION_ID: 'plan.shard._1',
    }
    expect(getGithubParallelJobTags(createMockContext() as BaseContext)).toEqual({})
  })

  test('extractGithubJobDiagMetadata extracts numeric check_run_id anchored on key and ignores invalid values', () => {
    const basicFixture = fs.readFileSync(upath.join(__dirname, 'fixtures', 'github-worker-basic.txt'), 'utf-8')
    expect(extractGithubJobDiagMetadata(basicFixture)?.checkRunId).toBe('200')

    // Anchored on check_run_id (ignores earlier numeric entry) and handles wrapped {t: 4, n: ...}
    const wrappedLog = `Job message: ${JSON.stringify({
      jobDisplayName: 'collide',
      contextData: {
        job: {
          t: 2,
          d: [
            {k: 'other_numeric', v: 999},
            {k: 'check_run_id', v: {t: 4, n: 123456789012.0}},
          ],
        },
      },
    })}`
    expect(extractGithubJobDiagMetadata(wrappedLog)?.checkRunId).toBe('123456789012')

    // Plain object and string check_run_id
    const plainLog = `Job message: ${JSON.stringify({contextData: {job: {check_run_id: '42'}}})}`
    expect(extractGithubJobDiagMetadata(plainLog)?.checkRunId).toBe('42')
    for (const checkRunId of [0, '0', {s: '9223372036854775808'}]) {
      const log = `Job message: ${JSON.stringify({contextData: {job: {check_run_id: checkRunId}}})}`
      expect(extractGithubJobDiagMetadata(log)?.checkRunId).toBeUndefined()
    }

    // Missing check_run_id or non-numeric / negative / fractional values are ignored
    const decoyOnly = `Job message: ${JSON.stringify({contextData: {job: {d: [{k: 'other_id', v: 999}]}}})}`
    expect(extractGithubJobDiagMetadata(decoyOnly)?.checkRunId).toBeUndefined()

    const invalidStr = `Job message: ${JSON.stringify({contextData: {job: {d: [{k: 'check_run_id', v: 'abc'}]}}})}`
    expect(extractGithubJobDiagMetadata(invalidStr)?.checkRunId).toBeUndefined()

    const negativeNum = `Job message: ${JSON.stringify({contextData: {job: {d: [{k: 'check_run_id', v: -5}]}}})}`
    expect(extractGithubJobDiagMetadata(negativeNum)?.checkRunId).toBeUndefined()

    const floatNum = `Job message: ${JSON.stringify({contextData: {job: {d: [{k: 'check_run_id', v: 12.5}]}}})}`
    expect(extractGithubJobDiagMetadata(floatNum)?.checkRunId).toBeUndefined()
  })

  test('enrichCIEnvFromGithubLogs fills JOB_CHECK_RUN_ID at job level via shared cache and honors explicit override', () => {
    const basicFixture = fs.readFileSync(upath.join(__dirname, 'fixtures', 'github-worker-basic.txt'), 'utf-8')
    mockDiagFixture(basicFixture)
    const readFileSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue(basicFixture)

    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'build',
      ACTIONS_ORCHESTRATION_ID: 'plan.build.default',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    const cache = createGithubLogCache()
    const ciEnv: Record<string, string> = {}

    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, ciEnv, cache)
    expect(ciEnv.DD_GITHUB_JOB_NAME).toBe('Build (linux)')
    expect(ciEnv.JOB_CHECK_RUN_ID).toBe('200')
    expect(readFileSpy).toHaveBeenCalledTimes(1)

    // Explicit env value wins and is not overwritten
    const overrideEnv: Record<string, string> = {JOB_CHECK_RUN_ID: '999'}
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, overrideEnv, cache)
    expect(overrideEnv.JOB_CHECK_RUN_ID).toBe('999')

    // Pipeline level does not fill JOB_CHECK_RUN_ID
    const pipelineEnv: Record<string, string> = {}
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.PIPELINE, pipelineEnv, cache)
    expect(pipelineEnv.JOB_CHECK_RUN_ID).toBeUndefined()

    // Invalid explicit values (non-numeric, zero, blank) fall back to the _diag value
    for (const invalid of ['abc', '0', '000', '-5', '12.5', ' ', '9223372036854775808']) {
      const invalidEnv: Record<string, string> = {JOB_CHECK_RUN_ID: invalid}
      enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, invalidEnv, cache)
      expect(invalidEnv.JOB_CHECK_RUN_ID).toBe('200')
    }

    // An explicit value is only sent at job level
    for (const level of [CI_LEVELS.PIPELINE, CI_LEVELS.STAGE]) {
      const nonJobEnv: Record<string, string> = {JOB_CHECK_RUN_ID: '999'}
      enrichCIEnvFromGithubLogs(context, level, nonJobEnv, cache)
      expect(nonJobEnv.JOB_CHECK_RUN_ID).toBeUndefined()
    }
  })

  test('enrichCIEnvFromGithubLogs stays silent when _diag is missing and DD_GITHUB_JOB_NAME is set', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'build',
      DD_GITHUB_JOB_NAME: 'collide',
      ACTIONS_ORCHESTRATION_ID: 'plan.build._1',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    const ciEnv: Record<string, string> = {DD_GITHUB_JOB_NAME: 'collide'}
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, ciEnv)
    expect(ciEnv.JOB_CHECK_RUN_ID).toBeUndefined()
    expect(context.stderr.toString()).toBe('')
    expect(context.stdout.toString()).toBe('')
  })

  test('enrichCIEnvFromGithubLogs fails closed on JOB_CHECK_RUN_ID when _diag is untrusted', () => {
    const jobLog = `Job message: ${JSON.stringify({
      jobDisplayName: 'shard (2)',
      variables: {
        'system.github.job': {value: 'shard', isSecret: false},
        'system.orchestrationId': {value: 'plan.shard._2', isSecret: false},
      },
      contextData: {job: {d: [{k: 'check_run_id', v: 777}]}},
    })}`
    mockDiagFixture(jobLog)

    // Mismatched ACTIONS_ORCHESTRATION_ID -> must not trust check_run_id
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      DD_GITHUB_JOB_NAME: 'shard (1)',
      ACTIONS_ORCHESTRATION_ID: 'plan.shard._1',
    }
    const orchMismatchEnv: Record<string, string> = {DD_GITHUB_JOB_NAME: 'shard (1)'}
    enrichCIEnvFromGithubLogs(createMockContext() as BaseContext, CI_LEVELS.JOB, orchMismatchEnv)
    expect(orchMismatchEnv.JOB_CHECK_RUN_ID).toBeUndefined()

    // Absent ACTIONS_ORCHESTRATION_ID + mismatched GITHUB_JOB -> must not trust check_run_id
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'nomatrix',
      DD_GITHUB_JOB_NAME: 'nomatrix',
    }
    const jobMismatchEnv: Record<string, string> = {DD_GITHUB_JOB_NAME: 'nomatrix'}
    enrichCIEnvFromGithubLogs(createMockContext() as BaseContext, CI_LEVELS.JOB, jobMismatchEnv)
    expect(jobMismatchEnv.JOB_CHECK_RUN_ID).toBeUndefined()

    // Absent ACTIONS_ORCHESTRATION_ID + unset GITHUB_JOB -> must not trust check_run_id
    process.env = {
      GITHUB_ACTIONS: 'true',
      DD_GITHUB_JOB_NAME: 'shard (2)',
    }
    const jobUnsetEnv: Record<string, string> = {DD_GITHUB_JOB_NAME: 'shard (2)'}
    enrichCIEnvFromGithubLogs(createMockContext() as BaseContext, CI_LEVELS.JOB, jobUnsetEnv)
    expect(jobUnsetEnv.JOB_CHECK_RUN_ID).toBeUndefined()

    // Absent ACTIONS_ORCHESTRATION_ID + matching GITHUB_JOB -> still untrusted (cannot prove current run/leg)
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      DD_GITHUB_JOB_NAME: 'shard (2)',
    }
    const jobMatchEnv: Record<string, string> = {DD_GITHUB_JOB_NAME: 'shard (2)'}
    enrichCIEnvFromGithubLogs(createMockContext() as BaseContext, CI_LEVELS.JOB, jobMatchEnv)
    expect(jobMatchEnv.JOB_CHECK_RUN_ID).toBeUndefined()
  })

  test('getGithubParallelJobTags preserves official matrix contexts when Worker log read fails with EACCES', () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const err = new Error('permission denied') as NodeJS.ErrnoException
      err.code = 'EACCES'
      throw err
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      DD_GITHUB_JOB_NAME: 'shard (2)',
      JOB_CHECK_RUN_ID: '42',
      DD_GITHUB_JOB_INDEX: '1',
      DD_GITHUB_JOB_TOTAL: '4',
      DD_GITHUB_MATRIX: '{"leg":2}',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubParallelJobTags(context)).toEqual({
      'ci.job.group': 'shard',
      'ci.job.parallel.type': 'matrix',
      'ci.job.parallel.node.index': '2',
      'ci.job.parallel.node.total': '4',
    })
    expect(context.stderr.toString()).toBe('')
  })

  test('getGithubJobDiagMetadata searches later _diag directories when an earlier directory only holds stale logs', () => {
    const staleDir = '/runner/old/_diag'
    const currentDir = '/runner/current/_diag'
    mockedGlobSync.mockImplementation((pattern: string) => {
      if (pattern === '/home/runner/actions-runner/*/_diag') {
        return [staleDir, currentDir]
      }

      return []
    })
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike) => {
      const d = String(dir)
      if (d === staleDir) {
        return [
          {
            name: 'Worker_20260101.log',
            isFile: () => true,
            isDirectory: () => false,
          },
        ]
      }
      if (d === currentDir) {
        return [
          {
            name: 'Worker_20260102.log',
            isFile: () => true,
            isDirectory: () => false,
          },
        ]
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }) as unknown as typeof fs.readdirSync)
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      const p = String(filePath)
      if (p.startsWith(staleDir)) {
        return `Job message: ${JSON.stringify({
          jobDisplayName: 'shard (1)',
          variables: {'system.orchestrationId': {value: 'old-plan.shard._1', isSecret: false}},
          contextData: {job: {d: [{k: 'check_run_id', v: 111}]}},
        })}`
      }

      return `Job message: ${JSON.stringify({
        jobDisplayName: 'shard (2)',
        variables: {'system.orchestrationId': {value: 'current-plan.shard._2', isSecret: false}},
        contextData: {
          job: {d: [{k: 'check_run_id', v: 222}]},
          matrix: {t: 2, d: [{k: 'n', v: {t: 4, n: 2}}]},
          strategy: {
            t: 2,
            d: [
              {k: 'job-index', v: {t: 4, n: 1}},
              {k: 'job-total', v: {t: 4, n: 4}},
            ],
          },
        },
      })}`
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      ACTIONS_ORCHESTRATION_ID: 'current-plan.shard._2',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    const ciEnv: Record<string, string> = {}
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, ciEnv)
    expect(ciEnv.JOB_CHECK_RUN_ID).toBe('222')
    expect(getGithubParallelJobTags(context)).toEqual({
      'ci.job.group': 'shard',
      'ci.job.parallel.type': 'matrix',
      'ci.job.parallel.node.index': '2',
      'ci.job.parallel.node.total': '4',
    })
  })

  test('getGithubJobIDFromLogs skips unreadable Worker logs (EACCES) and finds the job ID in a later _diag dir', () => {
    const restrictedDir = '/runner/restricted/_diag'
    const currentDir = '/runner/current/_diag'
    mockedGlobSync.mockImplementation((pattern: string) => {
      if (pattern === '/home/runner/actions-runner/*/_diag') {
        return [restrictedDir, currentDir]
      }

      return []
    })
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike) => {
      const d = String(dir)
      if (d === restrictedDir) {
        return [{name: 'Worker_20260101.log', isFile: () => true, isDirectory: () => false}]
      }
      if (d === currentDir) {
        return [{name: 'Worker_20260102.log', isFile: () => true, isDirectory: () => false}]
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }) as unknown as typeof fs.readdirSync)
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      if (String(filePath).startsWith(restrictedDir)) {
        const err = new Error('permission denied') as NodeJS.ErrnoException
        err.code = 'EACCES'
        throw err
      }

      return `Job message: ${JSON.stringify({
        jobDisplayName: 'shard (2)',
        variables: {'system.orchestrationId': {value: 'current-plan.shard._2', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 333}]}},
      })}`
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      ACTIONS_ORCHESTRATION_ID: 'current-plan.shard._2',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubJobIDFromLogs(context)).toBe('333')
  })

  test('skips diagnostic disk scan when ACTIONS_ORCHESTRATION_ID is missing', () => {
    const readdirSpy = vi.spyOn(fs, 'readdirSync')
    const readFileSpy = vi.spyOn(fs, 'readFileSync')
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      DD_GITHUB_JOB_NAME: 'shard (2)',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    const ciEnv: Record<string, string> = {DD_GITHUB_JOB_NAME: 'shard (2)'}
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, ciEnv)
    expect(ciEnv.JOB_CHECK_RUN_ID).toBeUndefined()
    expect(getGithubParallelJobTags(context)).toEqual({})
    expect(readdirSpy).not.toHaveBeenCalled()
    expect(readFileSpy).not.toHaveBeenCalled()
  })

  test('blank official context env vars do not suppress _diag or ACTIONS_ORCHESTRATION_ID derivation', () => {
    const diag = {
      strategy: {jobIndex: 1, jobTotal: 4},
      hasMatrix: true,
      systemGithubJob: 'shard',
      systemOrchestrationId: 'plan.shard._2',
    }
    expect(
      deriveGithubParallelJobTags('plan.shard._2', diag, undefined, 'shard', {
        jobIndex: '',
        jobTotal: '   ',
        matrix: '',
      })
    ).toEqual({
      'ci.job.group': 'shard',
      'ci.job.parallel.type': 'matrix',
      'ci.job.parallel.node.index': '2',
      'ci.job.parallel.node.total': '4',
    })
  })

  test('non-matrix _diag strategy without job-total or with empty matrix dict does not tag as matrix', () => {
    const log = `Job message: ${JSON.stringify({
      jobDisplayName: 'build',
      variables: {'system.orchestrationId': {value: 'plan.build.__default', isSecret: false}},
      contextData: {
        matrix: {t: 2, d: []},
        strategy: {t: 2, d: [{k: 'fail-fast', v: {t: 3, b: true}}]},
      },
    })}`
    const diag = extractGithubJobDiagMetadata(log)
    expect(diag?.strategy).toBeUndefined()
    expect(diag?.hasMatrix).toBe(false)
    expect(deriveGithubParallelJobTags('plan.build.__default', diag, undefined, 'build')).toEqual({})
  })

  test('rejects scientific-notation, non-int32 positions, leading-zero check_run_id, and malformed orchestration IDs', () => {
    expect(
      deriveGithubParallelJobTags(
        'plan.shard._2',
        {
          strategy: {jobIndex: 1e21, jobTotal: 2e21},
          hasMatrix: true,
          systemOrchestrationId: 'plan.shard._2',
        },
        undefined,
        'shard'
      )
    ).toEqual({
      'ci.job.group': 'shard',
      'ci.job.parallel.type': 'matrix',
    })
    expect(
      deriveGithubParallelJobTags('plan.shard._2', undefined, undefined, 'shard', {
        jobIndex: '0',
        jobTotal: '2147483648',
        matrix: '{"a":1}',
      })
    ).toEqual({
      'ci.job.group': 'shard',
      'ci.job.parallel.type': 'matrix',
    })
    expect(deriveGithubParallelJobTags('...', undefined, undefined, 'shard')).toEqual({})
    expect(deriveGithubParallelJobTags('plan.job.', undefined, undefined, 'shard')).toEqual({})
    expect(isValidCheckRunId('00123')).toBe(false)
    expect(isValidCheckRunId('123')).toBe(true)
    expect(normalizeCheckRunId(' 123\n')).toBe('123')
    expect(normalizeCheckRunId('00123')).toBeUndefined()
  })

  test('enrichCIEnvFromGithubLogs aligns DD_GITHUB_JOB_NAME and JOB_CHECK_RUN_ID to the trusted log across dirs', () => {
    const staleDir = '/home/runner/_diag'
    const currentDir = '/home/runner/actions-runner/_diag'
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dirPath: fs.PathLike) => {
      if (String(dirPath) === staleDir) {
        return [{name: 'Worker_20260101.log', isFile: () => true}]
      }
      if (String(dirPath) === currentDir) {
        return [{name: 'Worker_20260102.log', isFile: () => true}]
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }) as unknown as typeof fs.readdirSync)
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      if (String(filePath).startsWith(staleDir)) {
        return `Job message: ${JSON.stringify({
          jobDisplayName: 'shard (1)',
          variables: {'system.orchestrationId': {value: 'old-plan.shard._1', isSecret: false}},
          contextData: {job: {d: [{k: 'check_run_id', v: 111}]}},
        })}`
      }

      return `Job message: ${JSON.stringify({
        jobDisplayName: 'shard (2)',
        variables: {'system.orchestrationId': {value: 'current-plan.shard._2', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 222}]}},
      })}`
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      ACTIONS_ORCHESTRATION_ID: 'current-plan.shard._2',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    const ciEnv: Record<string, string> = {}
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, ciEnv)
    expect(ciEnv.DD_GITHUB_JOB_NAME).toBe('shard (2)')
    expect(ciEnv.JOB_CHECK_RUN_ID).toBe('222')

    const identity = resolveGithubJobIdentity(createMockContext() as BaseContext & MockCommandContext)
    expect(identity).toEqual({jobName: 'shard (2)', jobId: '222'})
  })

  test('enrichCIEnvFromGithubLogs aligns step index to the trusted log across dirs and omits JOB_CHECK_RUN_ID on unverified step logs', () => {
    const staleDir = '/home/runner/_diag'
    const currentDir = '/home/runner/actions-runner/_diag'
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dirPath: fs.PathLike) => {
      if (String(dirPath) === staleDir) {
        return [{name: 'Worker_20260101.log', isFile: () => true}]
      }
      if (String(dirPath) === currentDir) {
        return [{name: 'Worker_20260102.log', isFile: () => true}]
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }) as unknown as typeof fs.readdirSync)
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      if (String(filePath).startsWith(staleDir)) {
        return `Job message: ${JSON.stringify({
          jobDisplayName: 'shard (1)',
          variables: {'system.orchestrationId': {value: 'old-plan.shard._1', isSecret: false}},
          contextData: {job: {d: [{k: 'check_run_id', v: 111}]}},
          steps: [{contextName: 'run_step'}],
        })}`
      }

      return `Job message: ${JSON.stringify({
        jobDisplayName: 'shard (2)',
        variables: {'system.orchestrationId': {value: 'current-plan.shard._2', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 222}]}},
        steps: [{contextName: 'checkout'}, {contextName: 'setup'}, {contextName: 'run_step'}],
      })}`
    })

    // With ACTIONS_ORCHESTRATION_ID matching currentDir, step index comes from currentDir (2), not staleDir (0).
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      GITHUB_ACTION: 'run_step',
      ACTIONS_ORCHESTRATION_ID: 'current-plan.shard._2',
      JOB_CHECK_RUN_ID: '222',
    }
    const stepEnv: Record<string, string> = {JOB_CHECK_RUN_ID: '222'}
    enrichCIEnvFromGithubLogs(createMockContext() as BaseContext & MockCommandContext, CI_LEVELS.STEP, stepEnv)
    expect(stepEnv.DD_GITHUB_JOB_NAME).toBe('shard (2)')
    expect(stepEnv.DD_GITHUB_STEP_INDEX).toBe('2')
    expect(stepEnv.JOB_CHECK_RUN_ID).toBe('222')

    // Without ACTIONS_ORCHESTRATION_ID, staleDir's log belongs to check_run_id 111 != explicit 222:
    // do not attach JOB_CHECK_RUN_ID 222 to another job's step index.
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      GITHUB_ACTION: 'run_step',
      JOB_CHECK_RUN_ID: '222',
    }
    const unverifiedEnv: Record<string, string> = {JOB_CHECK_RUN_ID: '222'}
    enrichCIEnvFromGithubLogs(createMockContext() as BaseContext & MockCommandContext, CI_LEVELS.STEP, unverifiedEnv)
    expect(unverifiedEnv.DD_GITHUB_STEP_INDEX).toBe('0')
    expect(unverifiedEnv.JOB_CHECK_RUN_ID).toBeUndefined()

    // When the trusted log matching ACTIONS_ORCHESTRATION_ID exists but lacks GITHUB_ACTION,
    // fail rather than falling back to another job's stale Worker log.
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      GITHUB_ACTION: 'missing_step',
      ACTIONS_ORCHESTRATION_ID: 'current-plan.shard._2',
    }
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      if (String(filePath).startsWith(staleDir)) {
        return `Job message: ${JSON.stringify({
          jobDisplayName: 'shard (1)',
          variables: {'system.orchestrationId': {value: 'old-plan.shard._1', isSecret: false}},
          steps: [{contextName: 'missing_step'}],
        })}`
      }

      return `Job message: ${JSON.stringify({
        jobDisplayName: 'shard (2)',
        variables: {'system.orchestrationId': {value: 'current-plan.shard._2', isSecret: false}},
        steps: [{contextName: 'other_step'}],
      })}`
    })
    expect(() => getGithubStepInfoFromLogs(createMockContext() as BaseContext & MockCommandContext)).toThrow(
      'Could not find step info in GitHub diagnostic logs'
    )
  })

  test('falls through false-positive orchestrationId substring match to scan sibling logs in the same dir', () => {
    const dir = '/home/runner/_diag'
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dirPath: fs.PathLike) => {
      if (String(dirPath) === dir) {
        return [
          {name: 'Worker_20260101.log', isFile: () => true},
          {name: 'Worker_20260102.log', isFile: () => true},
        ]
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }) as unknown as typeof fs.readdirSync)
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      if (String(filePath).endsWith('Worker_20260102.log')) {
        // Newer unrelated log mentioning the target orchestrationId inside step output.
        return `Job message: ${JSON.stringify({
          jobDisplayName: 'other',
          variables: {'system.orchestrationId': {value: 'plan.other.__default', isSecret: false}},
          contextData: {job: {d: [{k: 'check_run_id', v: 999}]}},
        })}\nstep output mentions "plan.build._1"`
      }

      return `Job message: ${JSON.stringify({
        jobDisplayName: 'build (1)',
        variables: {'system.orchestrationId': {value: 'plan.build._1', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 200}]}},
      })}`
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'build',
      ACTIONS_ORCHESTRATION_ID: 'plan.build._1',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubJobIDFromLogs(context)).toBe('200')
  })

  test('getGithubParallelJobTags skips _diag disk scan when official contexts are provided', () => {
    const readdirSpy = vi.spyOn(fs, 'readdirSync')
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'build',
      ACTIONS_ORCHESTRATION_ID: 'plan.build._1',
      DD_GITHUB_JOB_INDEX: '0',
      DD_GITHUB_JOB_TOTAL: '2',
      DD_GITHUB_MATRIX: '{"os":"ubuntu"}',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubParallelJobTags(context)).toEqual({
      'ci.job.group': 'build',
      'ci.job.parallel.type': 'matrix',
      'ci.job.parallel.node.index': '1',
      'ci.job.parallel.node.total': '2',
    })
    expect(readdirSpy).not.toHaveBeenCalled()
  })

  test('getGithubParallelJobTags reuses cached jobDisplayName for caller-only matrix when official leaf reports total=1', () => {
    const cache = createGithubLogCache()
    cache.jobDiagMetadataResolved = true
    cache.jobDiagMetadata = {
      jobDisplayName: 'caller (a) / leaf',
      hasMatrix: false,
      systemOrchestrationId: 'plan.caller.a.leaf.__default',
    }
    const readdirSpy = vi.spyOn(fs, 'readdirSync')
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'leaf',
      ACTIONS_ORCHESTRATION_ID: 'plan.caller.a.leaf.__default',
      DD_GITHUB_JOB_INDEX: '0',
      DD_GITHUB_JOB_TOTAL: '1',
      DD_GITHUB_MATRIX: 'null',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubParallelJobTags(context, cache)).toEqual({
      'ci.job.group': 'caller.leaf',
      'ci.job.parallel.type': 'matrix',
    })
    expect(readdirSpy).not.toHaveBeenCalled()
  })

  test('enrichCIEnvFromGithubLogs skips _diag scan when both DD_GITHUB_JOB_NAME and JOB_CHECK_RUN_ID are provided', () => {
    const readdirSpy = vi.spyOn(fs, 'readdirSync')
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      DD_GITHUB_JOB_NAME: 'shard (2)',
      JOB_CHECK_RUN_ID: '222',
      ACTIONS_ORCHESTRATION_ID: 'plan.shard._2',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    const ciEnv: Record<string, string> = {DD_GITHUB_JOB_NAME: 'shard (2)', JOB_CHECK_RUN_ID: '222'}
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, ciEnv)
    expect(ciEnv.DD_GITHUB_JOB_NAME).toBe('shard (2)')
    expect(ciEnv.JOB_CHECK_RUN_ID).toBe('222')
    expect(readdirSpy).not.toHaveBeenCalled()
  })

  test('getGithubJobNameFromLogs fails closed when a Worker log is unreadable and orchestrationId is unmatched', () => {
    const dir = '/home/runner/_diag'
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dirPath: fs.PathLike) => {
      if (String(dirPath) === dir) {
        return [
          {name: 'Worker_20260101.log', isFile: () => true},
          {name: 'Worker_20260102.log', isFile: () => true},
        ]
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }) as unknown as typeof fs.readdirSync)
    vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) => {
      if (String(filePath).endsWith('Worker_20260102.log')) {
        const err = new Error('permission denied') as NodeJS.ErrnoException
        err.code = 'EACCES'
        throw err
      }

      return `Job message: ${JSON.stringify({
        jobDisplayName: 'shard (1)',
        variables: {'system.orchestrationId': {value: 'plan.shard._1', isSecret: false}},
      })}`
    })
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'shard',
      ACTIONS_ORCHESTRATION_ID: 'plan.shard._2',
    }
    const context = createMockContext() as BaseContext & MockCommandContext
    expect(getGithubJobNameFromLogs(context)).toBeUndefined()
  })
})

const getTags = (): SpanTags => {
  return {
    ...getCISpanTags(),
    ...getUserCISpanTags(),
    ...getUserGitSpanTags(),
  }
}
