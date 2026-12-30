/* eslint-disable no-null/no-null */
import fs from 'fs'
import {PassThrough} from 'stream'

import {createMockContext, getEnvVarPlaceholders} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import {Cli} from 'clipanion'

import {makeCIProviderTests} from '../test-utils'
import {TraceCommand} from '../trace'

describe('trace', () => {
  const runCLI = async (extraArgs: string[], extraEnv?: Record<string, string>) => {
    const cli = new Cli()
    cli.register(TraceCommand)

    process.env = {...getEnvVarPlaceholders(), ...extraEnv}
    const context = createMockContext({env: process.env})
    // `trace` pipes the child's stderr into `context.stderr` (`childProcess.stderr.pipe(...)`),
    // which needs a real stream — the mock context's stderr isn't one. Use a PassThrough, but
    // wrap `write` so we can still synchronously assert on what the command emits to stderr.
    const stderr = new PassThrough()
    let stderrData = ''
    const originalWrite = stderr.write.bind(stderr)
    stderr.write = ((chunk: any, ...rest: any[]) => {
      stderrData += chunk.toString()

      return originalWrite(chunk, ...rest)
    }) as typeof stderr.write
    ;(stderr as any).toString = () => stderrData
    context.stderr = stderr
    const code = await cli.run(['trace', '--dry-run', ...extraArgs, '--', 'echo'], context)

    return {context, code}
  }

  afterEach(() => {
    vi.resetAllMocks()
  })

  describe('signalToNumber', () => {
    test('should map null to undefined', () => {
      const command = new TraceCommand()
      expect(command['signalToNumber'](null)).toBeUndefined()
    })

    test('should map SIGKILL to 137', () => {
      const command = new TraceCommand()
      expect(command['signalToNumber']('SIGKILL')).toEqual(128 + 9)
    })
  })

  describe('executeNoFail', () => {
    test('should succeed if no CI is detected but --no-fail is set', async () => {
      process.env = {}
      const {code} = await runCLI(['--no-fail'])
      expect(code).toBe(0)
    })

    test('should write the --no-fail note to stderr, not stdout', async () => {
      // Regression: `trace` inherits the wrapped child's stdout, so any diagnostic the command
      // writes to its own stdout leaks into `VAR=$(datadog-ci trace -- cmd)` captures and can
      // corrupt captured values (e.g. secrets). Diagnostics must go to stderr.
      process.env = {}
      const {context, code} = await runCLI(['--no-fail'])
      expect(code).toBe(0)
      // This is the assertion that catches the bug: the old `console.log` never reached stderr.
      expect(context.stderr.toString()).toContain('note: Not failing since --no-fail provided')
      // Guards against a future `context.stdout.write` leak (the old `console.log` bypassed this mock).
      expect(context.stdout.toString()).toBe('')
    })
  })

  describe('no-capture', () => {
    // Runs `trace` (in --dry-run) with a full command line including arguments, and returns the
    // custom span payload that would have been reported (emitted to stdout by --dry-run).
    const runWithCommand = async (extraArgs: string[], command: string[]) => {
      const cli = new Cli()
      cli.register(TraceCommand)

      process.env = {...getEnvVarPlaceholders(), CIRCLECI: 'true'}
      const context = createMockContext({env: process.env})
      context.stderr = new PassThrough()
      const code = await cli.run(['trace', '--dry-run', ...extraArgs, '--', ...command], context)

      const stdout = context.stdout.toString()
      const match = stdout.match(/Reporting custom span: (\{.*\})/)
      const payload = match ? JSON.parse(match[1]) : undefined

      return {code, payload}
    }

    test('captures the full command line by default', async () => {
      const {payload} = await runWithCommand([], ['echo', '--token', 'secret'])
      expect(payload.command).toBe('echo --token secret')
      expect(payload.name).toBe('echo --token secret')
    })

    test('reports only the executable name with --no-capture', async () => {
      const {payload} = await runWithCommand(['--no-capture'], ['echo', '--token', 'secret'])
      expect(payload.command).toBe('echo')
      expect(payload.name).toBe('echo')
    })

    test('still honors an explicit --name with --no-capture', async () => {
      const {payload} = await runWithCommand(['--no-capture', '--name', 'Deploy'], ['echo', '--token', 'secret'])
      expect(payload.command).toBe('echo')
      expect(payload.name).toBe('Deploy')
    })
  })

  test('resolves GitHub job display name and check_run_id from the same trusted Worker log across _diag dirs', async () => {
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

    const {context, code} = await runCLI([], {
      GITHUB_ACTIONS: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'org/repo',
      GITHUB_RUN_ID: '10',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'shard',
      ACTIONS_ORCHESTRATION_ID: 'current-plan.shard._2',
    })
    expect(code).toBe(0)
    const stdout = context.stdout.toString()
    expect(stdout).toContain('\\"DD_GITHUB_JOB_NAME\\":\\"shard (2)\\"')
    expect(stdout).toContain('"ci.job.id":"222"')
    expect(stdout).not.toContain('shard (1)')
  })

  makeCIProviderTests(runCLI, [])
})
