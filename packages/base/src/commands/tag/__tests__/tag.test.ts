import fs from 'fs'
import os from 'os'

import {Cli} from 'clipanion'
import upath from 'upath'

import {createMockContext, getEnvVarPlaceholders} from '../../../helpers/__tests__/testing-tools'
import * as utils from '../../../helpers/utils'
import {TagCommand} from '../tag'

const fixturesPath = './src/commands/tag/__tests__/fixtures'
const githubParallelFixturesPath = upath.join(
  import.meta.dirname,
  '../../../helpers/__tests__/fixtures/github-parallel'
)

describe('execute', () => {
  const runCLI = async (level: string, tags: string[], env: Record<string, string>, extraArgs: string[] = []) => {
    const cli = new Cli()
    cli.register(TagCommand)

    const context = createMockContext()
    process.env = {
      ...env,
      ...getEnvVarPlaceholders(),
    }

    const tagsList: string[] = []
    tags.forEach((t: string) => {
      tagsList.push('--tags')
      tagsList.push(t)
    })

    const code = await cli.run(['tag', '--level', level, ...extraArgs, ...tagsList], context)

    return {context, code}
  }

  afterEach(() => {
    vi.resetAllMocks()
  })

  test.each([
    {args: [], attempts: 6, exitCode: 1},
    {args: ['--no-retry'], attempts: 1, exitCode: 1},
    {args: ['--no-retry', '--no-fail'], attempts: 1, exitCode: 0},
  ])('makes $attempts requests after rate limiting with $args', async ({args, attempts, exitCode}) => {
    const request = vi.fn().mockRejectedValue({response: {status: 429}})
    const builder = vi.spyOn(utils, 'getRequestBuilder').mockReturnValue(request)
    vi.useFakeTimers()
    try {
      const env = {BUILDKITE: 'true', BUILDKITE_BUILD_ID: 'build', BUILDKITE_JOB_ID: 'job'}
      const result = runCLI('pipeline', ['team:backend'], env, args)
      await vi.runAllTimersAsync()
      const {code} = await result
      expect(request).toHaveBeenCalledTimes(attempts)
      expect(code).toBe(exitCode)
    } finally {
      vi.useRealTimers()
      builder.mockRestore()
    }
  })

  test('should fail if an invalid level given', async () => {
    const {context, code} = await runCLI('invalid', ['key:value'], {BUILDKITE: 'true', BUILDKITE_BUILD_ID: 'id'})
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain('Level must be one of [pipeline, job, stage, step]')
  })

  test('should fail if stage level is used with unsupported provider', async () => {
    const {context, code} = await runCLI('stage', ['key:value'], {
      BUILDKITE: 'true',
      BUILDKITE_BUILD_ID: 'id',
      BUILDKITE_JOB_ID: 'id',
    })
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain("Level 'stage' is only supported for providers")
  })

  test('should fail if step level is used with non-github provider', async () => {
    const {context, code} = await runCLI('step', ['key:value'], {
      BUILDKITE: 'true',
      BUILDKITE_BUILD_ID: 'id',
      BUILDKITE_JOB_ID: 'id',
    })
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain("Level 'step' is only supported for provider [github]")
  })

  test('stage level works for gitlab', async () => {
    const result = await runCLI(
      'stage',
      ['key:value'],
      {
        GITLAB_CI: 'true',
        CI_PROJECT_URL: 'url',
        CI_PIPELINE_ID: 'id',
        CI_JOB_ID: 'job-id',
        CI_JOB_STAGE: 'test',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).toContain('"ci_level": 2')
  })

  test('stage level works for azure pipelines', async () => {
    const result = await runCLI(
      'stage',
      ['key:value'],
      {
        TF_BUILD: 'true',
        SYSTEM_TEAMPROJECTID: 'project-id',
        BUILD_BUILDID: '55',
        SYSTEM_JOBID: 'job-id',
        SYSTEM_STAGENAME: 'Build',
        SYSTEM_STAGEATTEMPT: '1',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).toContain('"ci_level": 2')
  })

  test('stage level works for jenkins', async () => {
    const result = await runCLI(
      'stage',
      ['key:value'],
      {
        JENKINS_URL: 'url',
        DD_CUSTOM_PARENT_ID: 'span-id',
        DD_CUSTOM_TRACE_ID: 'trace-id',
        DD_CUSTOM_STAGE_ID: 'stage-id',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).toContain('"ci_level": 2')
  })

  test('stage level fails for jenkins without DD_CUSTOM_STAGE_ID', async () => {
    const {context, code} = await runCLI('stage', ['key:value'], {
      JENKINS_URL: 'url',
      DD_CUSTOM_PARENT_ID: 'span-id',
      DD_CUSTOM_TRACE_ID: 'trace-id',
    })
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain(
      "Level 'stage' for Jenkins requires the Datadog plugin version to be >= 9.2"
    )
  })

  test('step level works for github actions', async () => {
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
    vi.spyOn(fs, 'readFileSync').mockReturnValue(
      `[2025-09-15 10:14:00Z INFO Worker] Job message:\n${JSON.stringify({
        jobDisplayName: 'real job name',
        steps: [{contextName: '__checkout'}, {contextName: '__run'}],
      })}`
    )
    const result = await runCLI(
      'step',
      ['key:value'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_SERVER_URL: 'url',
        GITHUB_REPOSITORY: 'repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'build',
        GITHUB_ACTION: '__run',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).toContain('"ci_level": 3')
    expect(out).toContain('"DD_GITHUB_JOB_NAME": "real job name"')
    expect(out).toContain('"DD_GITHUB_STEP_INDEX": "1"')
    vi.restoreAllMocks()
  })

  test('should fail if no tags provided', async () => {
    const {context, code} = await runCLI('pipeline', [], {})
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain(
      '[ERROR] DD_TAGS environment variable, --tags or --tags-file command line argument is required'
    )
  })

  test('should fail if --tags-file is provided but does not contain any tags', async () => {
    const {context, code} = await runCLI('pipeline', [], {}, ['--tags-file', `${fixturesPath}/empty.json`])
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain(
      '[ERROR] DD_TAGS environment variable, --tags or --tags-file command line argument is required'
    )
  })

  test('should fail if --tags-file is provided but it is invalid', async () => {
    const {context, code} = await runCLI('pipeline', [], {}, ['--tags-file', `${fixturesPath}/invalid.json`])
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain('[ERROR] could not parse JSON file')
  })

  test('should fail if not running in a supported provider', async () => {
    const {context, code} = await runCLI('pipeline', ['key:value'], {})
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain(
      'Only providers [GitHub, GitLab, CircleCI, Buildkite, Jenkins, TeamCity, AzurePipelines] are supported'
    )
  })

  test('should not output anything if silent mode is enabled', async () => {
    const result = await runCLI(
      'pipeline',
      ['key:value'],
      {
        BUILDKITE: 'true',
        BUILDKITE_BUILD_ID: 'id',
      },
      ['--silent']
    )
    expect(result.context.stderr.toString()).toBe('')
    expect(result.context.stdout.toString()).toBe('')
  })

  test('all ok', async () => {
    const result = await runCLI(
      'pipeline',
      ['key:value'],
      {
        BUILDKITE: 'true',
        BUILDKITE_BUILD_ID: 'id',
        BUILDKITE_JOB_ID: 'id',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    expect(result.context.stdout.toString()).toContain('[DRYRUN] Tag request')
  })

  test('sends one request per level for additive --level', async () => {
    const result = await runCLI(
      'pipeline,job',
      ['key:value'],
      {
        BUILDKITE: 'true',
        BUILDKITE_BUILD_ID: 'id',
        BUILDKITE_JOB_ID: 'id',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).toContain('"ci_level": 0')
    expect(out).toContain('"ci_level": 1')
    // one request per level
    expect(out.match(/\[DRYRUN\] Tag request/g)).toHaveLength(2)
    // the same tag set is included in each request
    expect(out.match(/"key": "value"/g)).toHaveLength(2)
  })

  test('dedupes repeated levels into a single request', async () => {
    const result = await runCLI(
      'pipeline,pipeline',
      ['key:value'],
      {
        BUILDKITE: 'true',
        BUILDKITE_BUILD_ID: 'id',
        BUILDKITE_JOB_ID: 'id',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    expect(result.context.stdout.toString().match(/\[DRYRUN\] Tag request/g)).toHaveLength(1)
  })

  test('fails fast if any level is invalid', async () => {
    const {context, code} = await runCLI('pipeline,bogus', ['key:value'], {
      BUILDKITE: 'true',
      BUILDKITE_BUILD_ID: 'id',
    })
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain('Level must be one of [pipeline, job, stage, step]')
  })

  test('fails fast if any level is unsupported for the provider and sends nothing', async () => {
    const {context, code} = await runCLI(
      'pipeline,stage',
      ['key:value'],
      {
        BUILDKITE: 'true',
        BUILDKITE_BUILD_ID: 'id',
        BUILDKITE_JOB_ID: 'id',
      },
      ['--dry-run']
    )
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain("Level 'stage' is only supported for providers")
    expect(context.stdout.toString()).not.toContain('[DRYRUN] Tag request')
  })

  test('enriches each level independently for github (job,step)', async () => {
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
    vi.spyOn(fs, 'readFileSync').mockReturnValue(
      `[2025-09-15 10:14:00Z INFO Worker] Job message:\n${JSON.stringify({
        jobDisplayName: 'real job name',
        steps: [{contextName: '__checkout'}, {contextName: '__run'}],
      })}`
    )
    const result = await runCLI(
      'job,step',
      ['key:value'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_SERVER_URL: 'url',
        GITHUB_REPOSITORY: 'repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'build',
        GITHUB_ACTION: '__run',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).toContain('"ci_level": 1')
    expect(out).toContain('"ci_level": 3')
    // step index only belongs on the step request; both carry the resolved job name
    expect(out).toContain('"DD_GITHUB_STEP_INDEX": "1"')
    expect(out).toContain('"DD_GITHUB_JOB_NAME": "real job name"')
    vi.restoreAllMocks()
  })

  test('earlier levels are still sent before a fatal level aborts the rest', async () => {
    // Force `step` enrichment to fail regardless of the host machine's filesystem layout
    // (real GitHub Actions runners may have Worker_*.log files under the well-known fallback dirs).
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    })
    const result = await runCLI(
      'pipeline,step',
      ['key:value'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_SERVER_URL: 'url',
        GITHUB_REPOSITORY: 'repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'build',
        GITHUB_ACTION: '__run',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(1)
    expect(result.context.stdout.toString()).toContain('"ci_level": 0')
    expect(result.context.stderr.toString()).toContain("level 'step'")
  })

  test('a fatal setup error exits non-zero even with --no-fail', async () => {
    // --no-fail only tolerates a failed submission, not a setup error (missing GitHub logs here),
    // matching the original single-level behavior.
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    })
    const result = await runCLI(
      'pipeline,step',
      ['key:value'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_SERVER_URL: 'url',
        GITHUB_REPOSITORY: 'repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'build',
        GITHUB_ACTION: '__run',
      },
      ['--dry-run', '--no-fail']
    )
    expect(result.code).toBe(1)
    expect(result.context.stderr.toString()).toContain("level 'step'")
  })

  test('should try to determine github job display name', async () => {
    vi.spyOn(fs, 'readdirSync').mockReturnValue([
      {
        name: 'Worker_2.log' as any,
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
    vi.spyOn(fs, 'readFileSync').mockReturnValue(`{"jobDisplayName": "real job name"}`)
    const result = await runCLI(
      'job',
      ['key:value'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_SERVER_URL: 'url',
        GITHUB_REPOSITORY: 'repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'fake job name',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).toContain('Determining GitHub job name')
    expect(out).toContain('"DD_GITHUB_JOB_NAME": "real job name"')
  })

  test('should not try to determine github job display name for pipelines', async () => {
    const result = await runCLI(
      'pipeline',
      ['key:value'],
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_SERVER_URL: 'url',
        GITHUB_REPOSITORY: 'repo',
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_JOB: 'fake job name',
      },
      ['--dry-run']
    )
    expect(result.code).toBe(0)
    const out = result.context.stdout.toString()
    expect(out).not.toContain('Determining GitHub job name')
    expect(out).not.toContain('"DD_GITHUB_JOB_NAME"')
  })

  describe('GitHub Actions automatic parallel job tags', () => {
    const baseGithubEnv = {
      GITHUB_ACTIONS: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'org/repo',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'shard',
    }

    const mockWorkerFixture = (fixtureFile: string) => {
      const content = fs.readFileSync(upath.join(githubParallelFixturesPath, fixtureFile), 'utf8')
      const readdirSpy = vi.spyOn(fs, 'readdirSync').mockReturnValue([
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
      const readFileSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue(content)

      return {readdirSpy, readFileSpy}
    }

    const parseDryRunRequests = (stdout: string) => {
      const requests: {
        data: {attributes: {ci_env: Record<string, string>; ci_level: number; tags: Record<string, string>}}
      }[] = []
      const marker = '[DRYRUN] Tag request: '
      let pos = 0
      while ((pos = stdout.indexOf(marker, pos)) !== -1) {
        const start = stdout.indexOf('{', pos + marker.length)
        let depth = 0
        for (let i = start; i < stdout.length; i++) {
          if (stdout[i] === '{') {
            depth++
          } else if (stdout[i] === '}' && --depth === 0) {
            requests.push(JSON.parse(stdout.slice(start, i + 1)))
            pos = i + 1
            break
          }
        }
      }

      return requests
    }

    beforeEach(() => {
      vi.restoreAllMocks()
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    test('auto-adds all four parallel tags on --level job for a static matrix job and reads _diag once', async () => {
      const {readdirSpy, readFileSpy} = mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job',
        ['team:ci'],
        {
          ...baseGithubEnv,
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.ci_env.DD_GITHUB_JOB_NAME).toBe('shard (2)')
      expect(req.data.attributes.tags).toEqual({
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '4',
        team: 'ci',
      })
      expect(readdirSpy).toHaveBeenCalledTimes(1)
      expect(readFileSpy).toHaveBeenCalledTimes(1)
    })

    test('auto-adds group and type only for caller-only reusable matrix jobs', async () => {
      mockWorkerFixture('worker-reusable-caller-only.txt')
      const result = await runCLI(
        'job',
        ['team:ci'],
        {
          ...baseGithubEnv,
          GITHUB_JOB: 'get_parameters',
          ACTIONS_ORCHESTRATION_ID:
            '00000000-0000-0000-0000-000000000001.callerOnly.java_lambda.get_parameters.__default',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.ci_env.DD_GITHUB_JOB_NAME).toBe('callerOnly (java_lambda) / get_parameters')
      expect(req.data.attributes.tags).toEqual({
        'ci.job.group': 'callerOnly.get_parameters',
        'ci.job.parallel.type': 'matrix',
        team: 'ci',
      })
    })

    test('adds no parallel tags for non-matrix control jobs', async () => {
      mockWorkerFixture('worker-nomatrix.txt')
      const result = await runCLI(
        'job',
        ['team:ci'],
        {
          ...baseGithubEnv,
          GITHUB_JOB: 'nomatrix',
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.nomatrix.__default',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.tags).toEqual({team: 'ci'})
    })

    test('container job fallback uses DD_GITHUB_JOB_NAME and ACTIONS_ORCHESTRATION_ID without warning', async () => {
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        const error = new Error('ENOENT') as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      })
      const result = await runCLI(
        'job',
        ['team:ci'],
        {
          ...baseGithubEnv,
          GITHUB_JOB: 'container_named',
          DD_GITHUB_JOB_NAME: 'container_named (1)',
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.container_named._1',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      expect(result.context.stderr.toString()).toBe('')
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.ci_env.DD_GITHUB_JOB_NAME).toBe('container_named (1)')
      expect(req.data.attributes.tags).toEqual({
        'ci.job.group': 'container_named',
        'ci.job.parallel.type': 'matrix',
        team: 'ci',
      })
    })

    test('container job uses official step contexts for all four tags; explicit tags still win', async () => {
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        const error = new Error('ENOENT') as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      })
      const env = {
        ...baseGithubEnv,
        DD_GITHUB_JOB_NAME: 'shard (2)',
        JOB_CHECK_RUN_ID: '42',
        DD_GITHUB_JOB_INDEX: '1',
        DD_GITHUB_JOB_TOTAL: '4',
        DD_GITHUB_MATRIX: '{"n":2}',
      }
      const result = await runCLI('job', ['team:ci'], env, ['--dry-run'])
      expect(result.code).toBe(0)
      expect(result.context.stderr.toString()).toBe('')
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('42')
      expect(req.data.attributes.tags).toEqual({
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '4',
        team: 'ci',
      })

      const overridden = await runCLI('job', ['ci.job.parallel.type:shard', 'ci.job.parallel.node.index:9'], env, [
        '--dry-run',
      ])
      expect(parseDryRunRequests(overridden.context.stdout.toString())[0].data.attributes.tags).toEqual({
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'shard',
        'ci.job.parallel.node.index': '9',
      })
    })

    test('explicit --tags values win over auto-derived parallel tags', async () => {
      mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job',
        ['ci.job.parallel.type:shard', 'ci.job.group:custom-group'],
        {
          ...baseGithubEnv,
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      // A different explicit group does not inherit positions derived for the automatic group
      expect(req.data.attributes.tags).toEqual({
        'ci.job.group': 'custom-group',
        'ci.job.parallel.type': 'shard',
      })
    })

    test('explicit type-only override keeps automatic group and positions', async () => {
      mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job',
        ['ci.job.parallel.type:shard', 'ci.job.group:shard'],
        {
          ...baseGithubEnv,
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.tags).toEqual({
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'shard',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '4',
      })
    })

    test('adds parallel tags only to job level when --level pipeline,job is used', async () => {
      mockWorkerFixture('worker-dynamic-matrix.txt')
      const result = await runCLI(
        'pipeline,job',
        ['team:ci'],
        {
          ...baseGithubEnv,
          GITHUB_JOB: 'dynamic',
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.dynamic.integ_2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const requests = parseDryRunRequests(result.context.stdout.toString())
      expect(requests).toHaveLength(2)
      // Level 0 = pipeline: no parallel job tags
      expect(requests[0].data.attributes.ci_level).toBe(0)
      expect(requests[0].data.attributes.tags).toEqual({team: 'ci'})
      // Level 1 = job: includes auto-derived parallel tags
      expect(requests[1].data.attributes.ci_level).toBe(1)
      expect(requests[1].data.attributes.tags).toEqual({
        'ci.job.group': 'dynamic',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '3',
        team: 'ci',
      })
    })

    test.each([
      {label: 'without --no-fail', extraArgs: ['--dry-run']},
      {label: 'with --no-fail', extraArgs: ['--no-fail', '--dry-run']},
    ])(
      'does not fail tag when Worker log read throws EACCES with DD_GITHUB_JOB_NAME set ($label)',
      async ({extraArgs}) => {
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
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
          const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException
          error.code = 'EACCES'
          throw error
        })

        const result = await runCLI(
          'job',
          ['a:b'],
          {
            ...baseGithubEnv,
            DD_GITHUB_JOB_NAME: 'shard (2)',
            ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
          },
          extraArgs
        )
        expect(result.code).toBe(0)
        expect(result.context.stderr.toString()).toBe('')
        const [req] = parseDryRunRequests(result.context.stdout.toString())
        expect(req.data.attributes.tags).toEqual({
          a: 'b',
          'ci.job.group': 'shard',
          'ci.job.parallel.type': 'matrix',
        })
      }
    )

    test('DD_TAGS values win over auto-derived parallel tags', async () => {
      mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job',
        [],
        {
          ...baseGithubEnv,
          DD_TAGS: 'ci.job.parallel.type:shard,ci.job.group:env-group',
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.tags).toEqual({
        'ci.job.group': 'env-group',
        'ci.job.parallel.type': 'shard',
      })
    })

    test('--tags-file values win over auto-derived parallel tags', async () => {
      const workerContent = fs.readFileSync(upath.join(githubParallelFixturesPath, 'worker-static-matrix.txt'), 'utf8')
      const tmpTagsFile = upath.join(os.tmpdir(), `datadog-ci-tag-precedence-${process.pid}-${Date.now()}.json`)
      fs.writeFileSync(
        tmpTagsFile,
        JSON.stringify({'ci.job.parallel.type': 'custom', 'ci.job.parallel.node.index': '9'})
      )
      const realReadFileSync = fs.readFileSync.bind(fs)
      try {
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
        vi.spyOn(fs, 'readFileSync').mockImplementation(((filePath: fs.PathOrFileDescriptor, options?: any) => {
          if (typeof filePath === 'string' && filePath.endsWith('Worker_20260101-000001-utc.log')) {
            return workerContent
          }

          return realReadFileSync(filePath, options)
        }) as typeof fs.readFileSync)

        const result = await runCLI(
          'job',
          [],
          {
            ...baseGithubEnv,
            ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
          },
          ['--tags-file', tmpTagsFile, '--dry-run']
        )
        expect(result.code).toBe(0)
        const [req] = parseDryRunRequests(result.context.stdout.toString())
        expect(req.data.attributes.tags).toEqual({
          'ci.job.group': 'shard',
          'ci.job.parallel.type': 'custom',
          'ci.job.parallel.node.index': '9',
        })
      } finally {
        fs.rmSync(tmpTagsFile, {force: true})
      }
    })

    test('preserves step-level "Looked in" warning on --level job,step when DD_GITHUB_JOB_NAME is set', async () => {
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        const error = new Error('ENOENT') as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      })
      const result = await runCLI(
        'job,step',
        ['team:ci'],
        {
          ...baseGithubEnv,
          DD_GITHUB_JOB_NAME: 'shard (2)',
          GITHUB_ACTION: '__run',
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(1)
      expect(result.context.stderr.toString()).toContain(
        'could not find GitHub diagnostic log files (Worker_*.log). Looked in:'
      )
    })

    test('preserves step-level "Found Worker log" message on --level job,step when DD_GITHUB_JOB_NAME is set', async () => {
      const {readFileSpy} = mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job,step',
        ['team:ci'],
        {
          ...baseGithubEnv,
          DD_GITHUB_JOB_NAME: 'shard (2)',
          GITHUB_ACTION: '__run',
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      expect(result.context.stdout.toString()).toContain(
        'Found Worker log via system.orchestrationId for 00000000-0000-0000-0000-000000000001.shard._2:'
      )
      expect(readFileSpy).toHaveBeenCalledTimes(1)
      const requests = parseDryRunRequests(result.context.stdout.toString())
      expect(requests).toHaveLength(2)
      expect(requests[0].data.attributes.tags).toEqual({
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '4',
        team: 'ci',
      })
      expect(requests[1].data.attributes.tags).toEqual({team: 'ci'})
    })

    test('ignores another job _diag when ACTIONS_ORCHESTRATION_ID is absent (non-matrix job)', async () => {
      mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job',
        ['a:b'],
        {
          ...baseGithubEnv,
          GITHUB_JOB: 'nomatrix',
          DD_GITHUB_JOB_NAME: 'nomatrix',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      expect(result.context.stderr.toString()).toBe('')
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.tags).toEqual({a: 'b'})
    })

    test('sends JOB_CHECK_RUN_ID from _diag on --level job with a single log read and omits it on pipeline', async () => {
      const diagContent = `Job message: ${JSON.stringify({
        jobDisplayName: 'collide',
        variables: {
          'system.github.job': {value: 'collide', isSecret: false},
          'system.orchestrationId': {value: 'plan.collide._2', isSecret: false},
        },
        contextData: {
          job: {t: 2, d: [{k: 'check_run_id', v: {t: 4, n: 123456789012.0}}]},
          matrix: {t: 2, d: [{k: 'leg', v: {t: 4, n: 2.0}}]},
          strategy: {
            t: 2,
            d: [
              {k: 'job-index', v: {t: 4, n: 1.0}},
              {k: 'job-total', v: {t: 4, n: 3.0}},
            ],
          },
        },
      })}`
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
      const readFileSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue(diagContent)

      const result = await runCLI(
        'pipeline,job',
        ['leg:2'],
        {
          ...baseGithubEnv,
          GITHUB_JOB: 'collide',
          ACTIONS_ORCHESTRATION_ID: 'plan.collide._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const requests = parseDryRunRequests(result.context.stdout.toString())
      expect(requests).toHaveLength(2)
      expect(requests[0].data.attributes.ci_level).toBe(0)
      expect(requests[0].data.attributes.ci_env.JOB_CHECK_RUN_ID).toBeUndefined()
      expect(requests[1].data.attributes.ci_level).toBe(1)
      expect(requests[1].data.attributes.ci_env.DD_GITHUB_JOB_NAME).toBe('collide')
      expect(requests[1].data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('123456789012')
      expect(requests[1].data.attributes.tags).toEqual({
        'ci.job.group': 'collide',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '3',
        leg: '2',
      })
      expect(readFileSpy).toHaveBeenCalledTimes(1)
    })

    test('forwards explicit JOB_CHECK_RUN_ID in container jobs without _diag and without warning', async () => {
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        const error = new Error('ENOENT') as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      })
      const result = await runCLI(
        'job',
        ['leg:1'],
        {
          ...baseGithubEnv,
          GITHUB_JOB: 'collide_container',
          DD_GITHUB_JOB_NAME: 'collide-container',
          JOB_CHECK_RUN_ID: '555123456',
          ACTIONS_ORCHESTRATION_ID: 'plan.collide_container._1',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      expect(result.context.stderr.toString()).toBe('')
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('555123456')
      expect(req.data.attributes.ci_env.DD_GITHUB_JOB_NAME).toBe('collide-container')
    })

    test('explicit JOB_CHECK_RUN_ID wins over _diag check_run_id', async () => {
      const diagContent = `Job message: ${JSON.stringify({
        jobDisplayName: 'collide',
        variables: {'system.orchestrationId': {value: 'plan.collide._1', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 111}]}},
      })}`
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
      vi.spyOn(fs, 'readFileSync').mockReturnValue(diagContent)

      const result = await runCLI(
        'job',
        ['leg:1'],
        {
          ...baseGithubEnv,
          JOB_CHECK_RUN_ID: '222',
          ACTIONS_ORCHESTRATION_ID: 'plan.collide._1',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('222')
    })

    test('sends automatic matrix tags on --level job without user tags', async () => {
      mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job',
        [],
        {...baseGithubEnv, ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2'},
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const requests = parseDryRunRequests(result.context.stdout.toString())
      expect(requests).toHaveLength(1)
      expect(requests[0].data.attributes.tags).toEqual({
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'matrix',
        'ci.job.parallel.node.index': '2',
        'ci.job.parallel.node.total': '4',
      })
    })

    test.each([
      {level: 'job', fixture: 'worker-nomatrix.txt', job: 'nomatrix', orch: 'plan.nomatrix.__default'},
      {level: 'pipeline,job', fixture: 'worker-static-matrix.txt', job: 'shard', orch: 'plan.shard._2'},
      {level: 'job,step', fixture: 'worker-static-matrix.txt', job: 'shard', orch: 'plan.shard._2'},
    ])(
      'fails without sending when there are no tags for --level $level ($job)',
      async ({level, fixture, job, orch}) => {
        mockWorkerFixture(fixture)
        const result = await runCLI(
          level,
          [],
          {...baseGithubEnv, GITHUB_JOB: job, ACTIONS_ORCHESTRATION_ID: orch, GITHUB_ACTION: 'run'},
          ['--dry-run']
        )
        expect(result.code).toBe(1)
        expect(result.context.stderr.toString()).toContain(
          'DD_TAGS environment variable, --tags or --tags-file command line argument is required'
        )
        expect(parseDryRunRequests(result.context.stdout.toString())).toHaveLength(0)
      }
    )

    test('ignores an invalid explicit JOB_CHECK_RUN_ID in favor of _diag and sends it only at job level', async () => {
      const diagContent = `Job message: ${JSON.stringify({
        jobDisplayName: 'collide',
        variables: {'system.orchestrationId': {value: 'plan.collide._1', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 111}]}},
      })}`
      mockWorkerFixture('worker-static-matrix.txt')
      vi.spyOn(fs, 'readFileSync').mockReturnValue(diagContent)

      const result = await runCLI(
        'pipeline,job',
        ['leg:1'],
        {...baseGithubEnv, JOB_CHECK_RUN_ID: 'abc', ACTIONS_ORCHESTRATION_ID: 'plan.collide._1'},
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const requests = parseDryRunRequests(result.context.stdout.toString())
      expect(requests).toHaveLength(2)
      expect(requests[0].data.attributes.ci_env.JOB_CHECK_RUN_ID).toBeUndefined()
      expect(requests[1].data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('111')
    })

    test('sends JOB_CHECK_RUN_ID on --level step from trusted _diag and explicit override', async () => {
      const diagContent = `Job message: ${JSON.stringify({
        jobDisplayName: 'collide',
        variables: {'system.orchestrationId': {value: 'plan.collide._1', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 111}]}},
        steps: [{contextName: 'run_step'}],
      })}`
      mockWorkerFixture('worker-static-matrix.txt')
      const readFileSpy = vi.spyOn(fs, 'readFileSync').mockReturnValue(diagContent)

      const fromDiag = await runCLI(
        'pipeline,job,step',
        ['leg:1'],
        {...baseGithubEnv, GITHUB_ACTION: 'run_step', ACTIONS_ORCHESTRATION_ID: 'plan.collide._1'},
        ['--dry-run']
      )
      expect(fromDiag.code).toBe(0)
      const diagRequests = parseDryRunRequests(fromDiag.context.stdout.toString())
      expect(diagRequests).toHaveLength(3)
      expect(diagRequests[0].data.attributes.ci_env.JOB_CHECK_RUN_ID).toBeUndefined()
      expect(diagRequests[1].data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('111')
      expect(diagRequests[2].data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('111')
      expect(diagRequests[2].data.attributes.ci_env.DD_GITHUB_STEP_INDEX).toBe('0')
      expect(readFileSpy).toHaveBeenCalledTimes(1)

      const explicit = await runCLI(
        'step',
        ['leg:1'],
        {
          ...baseGithubEnv,
          GITHUB_ACTION: 'run_step',
          JOB_CHECK_RUN_ID: '999',
          ACTIONS_ORCHESTRATION_ID: 'plan.collide._1',
        },
        ['--dry-run']
      )
      expect(explicit.code).toBe(0)
      const [stepReq] = parseDryRunRequests(explicit.context.stdout.toString())
      expect(stepReq.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('999')
    })

    test('EACCES on Worker log does not crash tag --level job when DD_GITHUB_JOB_NAME is unset', async () => {
      vi.spyOn(fs, 'readdirSync').mockReturnValue([
        {
          name: 'Worker_20260401-120000-utc.log',
          isFile: () => true,
          isSymbolicLink: () => false,
          isDirectory: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isFIFO: () => false,
          isSocket: () => false,
          parentPath: '',
          path: '',
        },
      ] as unknown as ReturnType<typeof fs.readdirSync>)
      vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
        const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException
        error.code = 'EACCES'
        throw error
      })

      const result = await runCLI(
        'job',
        ['a:b'],
        {
          ...baseGithubEnv,
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.tags).toEqual({
        a: 'b',
        'ci.job.group': 'shard',
        'ci.job.parallel.type': 'matrix',
      })
    })

    test('bare --level job outside GitHub still reports missing tags error before provider check', async () => {
      const result = await runCLI('job', [], {DATADOG_API_KEY: 'key'}, ['--dry-run'])
      expect(result.code).toBe(1)
      expect(result.context.stderr.toString()).toContain(
        'DD_TAGS environment variable, --tags or --tags-file command line argument is required'
      )
      expect(result.context.stderr.toString()).not.toContain('Only providers')
    })

    test.each([
      {
        label: 'total-only override below auto index drops auto index',
        override: 'ci.job.parallel.node.total:1',
        expected: {
          'ci.job.group': 'shard',
          'ci.job.parallel.type': 'matrix',
          'ci.job.parallel.node.total': '1',
        },
      },
      {
        label: 'index-only override above auto total drops auto total',
        override: 'ci.job.parallel.node.index:5',
        expected: {
          'ci.job.group': 'shard',
          'ci.job.parallel.type': 'matrix',
          'ci.job.parallel.node.index': '5',
        },
      },
      {
        label: 'invalid total-only override drops auto index',
        override: 'ci.job.parallel.node.total:0',
        expected: {
          'ci.job.group': 'shard',
          'ci.job.parallel.type': 'matrix',
          'ci.job.parallel.node.total': '0',
        },
      },
      {
        label: 'valid total-only override keeps compatible auto index',
        override: 'ci.job.parallel.node.total:8',
        expected: {
          'ci.job.group': 'shard',
          'ci.job.parallel.type': 'matrix',
          'ci.job.parallel.node.index': '2',
          'ci.job.parallel.node.total': '8',
        },
      },
      {
        label: 'valid index-only override keeps compatible auto total',
        override: 'ci.job.parallel.node.index:3',
        expected: {
          'ci.job.group': 'shard',
          'ci.job.parallel.type': 'matrix',
          'ci.job.parallel.node.index': '3',
          'ci.job.parallel.node.total': '4',
        },
      },
    ])('partial position override: $label', async ({override, expected}) => {
      mockWorkerFixture('worker-static-matrix.txt')
      const result = await runCLI(
        'job',
        [override],
        {
          ...baseGithubEnv,
          ACTIONS_ORCHESTRATION_ID: '00000000-0000-0000-0000-000000000001.shard._2',
        },
        ['--dry-run']
      )
      expect(result.code).toBe(0)
      const [req] = parseDryRunRequests(result.context.stdout.toString())
      expect(req.data.attributes.tags).toEqual(expected)
    })
  })
})
