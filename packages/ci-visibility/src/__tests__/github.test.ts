import fs, {mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {isAbsolute, join, relative, sep} from 'node:path'

import type * as nodeFs from 'node:fs'

import {createGithubContext, diagnosticRoots} from '../github'

import {fixture} from './helpers'

const sandbox = vi.hoisted(() => ({root: undefined as string | undefined}))

const isInsideRoot = (directory: string, root: string): boolean => {
  const rel = relative(root, directory)

  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>()

  // Prevent tests from reading live GitHub Actions runner logs under fallback roots like /home/runner.
  const scopedReaddirSync = ((...args: Parameters<typeof nodeFs.readdirSync>) => {
    const directory = String(args[0])
    if (sandbox.root && !isInsideRoot(directory, sandbox.root)) {
      const error = new Error(`ENOENT: no such file or directory, scandir '${directory}'`) as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    }

    return actual.readdirSync(...args)
  }) as typeof nodeFs.readdirSync

  return {...actual, readdirSync: vi.fn(scopedReaddirSync), readFileSync: vi.fn(actual.readFileSync)}
})

describe('GitHub context', () => {
  let data: ReturnType<typeof fixture>
  beforeEach(() => {
    data = fixture()
    sandbox.root = data.root
  })
  afterEach(() => {
    sandbox.root = undefined
    data.cleanup()
    vi.restoreAllMocks()
  })

  test('discovers job identity and steps, caching log contents', () => {
    const capture = createGithubContext(data.env)
    expect(capture()).toMatchObject({
      ciEnv: {DD_GITHUB_JOB_NAME: 'Build', JOB_CHECK_RUN_ID: '200', DD_GITHUB_STEP_INDEX: '1'},
      tags: {'ci.job.id': '200', 'git.branch': 'main', 'ci.pipeline.id': '100'},
      stepIndices: [0, 1, 2],
    })
    data.writeLog('Worker_20260101.log', 'Changed')
    data.env.GITHUB_ACTION = 'test'
    expect(capture().ciEnv).toMatchObject({DD_GITHUB_JOB_NAME: 'Build', DD_GITHUB_STEP_INDEX: '2'})
    data.env.GITHUB_ACTION = 'unknown'
    expect(capture().ciEnv.DD_GITHUB_JOB_NAME).toBe('Build')
    expect(capture().ciEnv.DD_GITHUB_STEP_INDEX).toBeUndefined()
  })

  test('selects orchestration identity instead of another job on the same runner', () => {
    data.writeLog('Worker_20260102.log', 'Other job', 'plan.other.matrix')
    data.env.ACTIONS_ORCHESTRATION_ID = 'plan.build.default'
    expect(createGithubContext(data.env)().ciEnv.DD_GITHUB_JOB_NAME).toBe('Build')
    data.env.ACTIONS_ORCHESTRATION_ID = 'plan.unknown.default'
    expect(createGithubContext(data.env)().ciEnv.DD_GITHUB_JOB_NAME).toBe('build')
  })

  test('stops reading historical logs after finding the current job', () => {
    data.writeLog('Worker_20251231.log', 'Old job')
    data.env.HOME = join(data.root, 'other-home')
    const list = vi.mocked(readdirSync)
    const read = vi.mocked(readFileSync)
    const capture = createGithubContext(data.env)
    expect(capture().ciEnv.DD_GITHUB_JOB_NAME).toBe('Build')
    expect(capture().ciEnv.DD_GITHUB_JOB_NAME).toBe('Build')
    expect(read.mock.calls.map(([file]) => file)).toEqual([join(data.diagnostic, 'Worker_20260101.log')])
    expect(list.mock.calls.map(([directory]) => directory)).not.toContain(data.env.HOME)
  })

  test('searches later roots after stale logs without rereading overlapping files', () => {
    const cached = join(data.root, 'actions-runner', 'cached')
    mkdirSync(join(cached, 'v1'), {recursive: true})
    data.writeLog('Worker_20260101.log', 'Stale job', 'plan.other.matrix')
    renameSync(join(data.diagnostic, 'Worker_20260101.log'), join(data.diagnostic, 'Worker_20260103.log'))
    renameSync(data.diagnostic, join(cached, '_diag'))
    mkdirSync(data.diagnostic)
    data.writeLog('Worker_20260102.log', 'Build (linux)')
    renameSync(data.diagnostic, join(cached, 'v1', '_diag'))
    Object.assign(data.env, {
      RUNNER_TEMP: undefined,
      HOME: data.root,
      ACTIONS_ORCHESTRATION_ID: 'plan.build.default',
    })
    const read = vi.mocked(readFileSync)
    expect(createGithubContext(data.env)()).toMatchObject({
      ciEnv: {DD_GITHUB_JOB_NAME: 'Build (linux)', DD_GITHUB_STEP_INDEX: '1'},
      tags: {'ci.job.id': '200'},
      stepIndices: [0, 1, 2],
    })
    expect(read.mock.calls.map(([file]) => file)).toEqual([
      join(cached, '_diag', 'Worker_20260103.log'),
      join(cached, 'v1', '_diag', 'Worker_20260102.log'),
    ])
  })

  test('skips partial and unrelated logs before stopping at a matching job', () => {
    data.writeLog('Worker_20251231.log', 'Old job')
    data.writeLog('Worker_20260102.log', 'Other job', 'plan.other.matrix')
    writeFileSync(join(data.diagnostic, 'Worker_20260103.log'), 'Partial worker log')
    data.env.ACTIONS_ORCHESTRATION_ID = 'plan.build.default'
    const read = vi.mocked(readFileSync)
    expect(createGithubContext(data.env)().ciEnv.DD_GITHUB_JOB_NAME).toBe('Build')
    expect(read.mock.calls.map(([file]) => file)).toEqual([
      join(data.diagnostic, 'Worker_20260103.log'),
      join(data.diagnostic, 'Worker_20260102.log'),
      join(data.diagnostic, 'Worker_20260101.log'),
    ])
  })

  test('handles versioned runner directories, escaped names, brackets, and a job hook', () => {
    const versioned = join(data.root, 'cached', 'v1')
    mkdirSync(versioned, {recursive: true})
    data.writeLog('Worker_20260101.log', 'Build "release" [linux]')
    renameSync(data.diagnostic, join(versioned, '_diag'))
    data.env.ACTIONS_RUNNER_HOOK_JOB_STARTED = join(data.root, 'hook')
    expect(createGithubContext(data.env)()).toMatchObject({
      ciEnv: {DD_GITHUB_JOB_NAME: 'Build "release" [linux]', DD_GITHUB_STEP_INDEX: '2'},
      stepIndices: [1, 2, 3],
    })
  })

  test('honors explicit overrides and obtains Git metadata from the event', () => {
    const event = join(data.root, 'event.json')
    writeFileSync(event, JSON.stringify({pull_request: {number: 42, head: {sha: 'head'}, base: {sha: 'base'}}}))
    Object.assign(data.env, {
      GITHUB_EVENT_PATH: event,
      GITHUB_HEAD_REF: 'feature',
      GITHUB_BASE_REF: 'main',
      DD_GITHUB_JOB_NAME: 'Explicit',
      JOB_CHECK_RUN_ID: '300',
      DD_GITHUB_STEP_INDEX: '7',
    })
    const context = createGithubContext(data.env)()
    expect(context.ciEnv).toMatchObject({
      DD_GITHUB_JOB_NAME: 'Explicit',
      JOB_CHECK_RUN_ID: '300',
      DD_GITHUB_STEP_INDEX: '7',
    })
    expect(context.tags).toMatchObject({
      'ci.job.id': '300',
      'ci.job.url': 'https://github.com/example/project/actions/runs/100/job/300',
      'git.branch': 'feature',
      'git.commit.head.sha': 'head',
      'git.pull_request.base_branch_head_sha': 'base',
      'pr.number': '42',
    })
    expect(context.tags['git.pull_request.base_branch_sha']).toBeUndefined()
    expect(JSON.parse(context.tags['_dd.ci.env_vars'])).toMatchObject({GITHUB_RUN_ATTEMPT: '2'})
    expect(context.tags['git.commit.author.name']).toBeUndefined()
  })

  test('uses the commit checks page when a numeric job ID is unavailable', () => {
    fs.rmSync(data.diagnostic, {recursive: true})
    const context = createGithubContext(data.env)()
    expect(context.ciEnv.JOB_CHECK_RUN_ID).toBeUndefined()
    expect(context.tags).toMatchObject({
      'ci.job.id': 'build',
      'ci.job.url': 'https://github.com/example/project/commit/abc123/checks',
    })
  })

  test('does not construct a job URL from an invalid explicit ID without diagnostic data', () => {
    fs.rmSync(data.diagnostic, {recursive: true})
    data.env.JOB_CHECK_RUN_ID = 'build'
    delete data.env.GITHUB_SHA
    const context = createGithubContext(data.env)()
    expect(context.ciEnv.JOB_CHECK_RUN_ID).toBeUndefined()
    expect(context.tags['ci.job.url']).toBeUndefined()
  })

  test.each([
    ['https://user:secret@example.com/project.git?token=secret#secret', 'https://example.com/project.git'],
    ['https://secret@example.com/project.git', 'https://example.com/project.git'],
    ['https://example.com/project.git', 'https://example.com/project.git'],
    ['ssh://git@example.com:2222/project.git', 'ssh://example.com:2222/project.git'],
    ['git@example.com:project.git', 'git@example.com:project.git'],
    ['https://user:secret@', undefined],
    ['data:text/plain,secret', undefined],
  ])('sanitizes repository metadata: %s', (url, sanitized) => {
    data.env.DD_GIT_REPOSITORY_URL = url
    expect(createGithubContext(data.env)().tags['git.repository_url']).toBe(sanitized)
  })

  test.each([
    [undefined, 'https://github.com'],
    ['not-a-url', 'https://github.com'],
    ['https://user:secret@github.example.com:8443/?token=secret#secret', 'https://github.example.com:8443'],
    ['https://github.example.com/', 'https://github.example.com'],
  ])('sanitizes GitHub server URLs before deriving context: %s', (url, server) => {
    data.env.GITHUB_SERVER_URL = url
    const context = createGithubContext(data.env)()
    expect(context.ciEnv.GITHUB_SERVER_URL).toBe(server)
    expect(JSON.parse(context.tags['_dd.ci.env_vars']).GITHUB_SERVER_URL).toBe(server)
    expect(context.tags['ci.pipeline.url']).toBe(`${server}/example/project/actions/runs/100/attempts/2`)
    expect(context.tags['ci.job.url']).toBe(`${server}/example/project/actions/runs/100/job/200`)
    expect(context.tags['git.repository_url']).toBe(`${server}/example/project.git`)
    expect(JSON.stringify(context)).not.toContain('secret')
  })

  test('uses Git tag semantics and tolerates malformed metadata', () => {
    data.env.GITHUB_REF = 'refs/tags/v1'
    data.env.GITHUB_EVENT_PATH = join(data.root, 'event.json')
    writeFileSync(data.env.GITHUB_EVENT_PATH, '{')
    const context = createGithubContext(data.env)()
    expect(context.tags['git.tag']).toBe('v1')
    expect(context.tags['git.branch']).toBeUndefined()
  })

  test.each([
    ['DD_GIT_BRANCH', 'refs/heads/feature', 'git.branch', 'feature'],
    ['DD_GIT_BRANCH', 'origin/feature', 'git.branch', 'feature'],
    ['DD_GIT_BRANCH', 'feature', 'git.branch', 'feature'],
    ['DD_GIT_TAG', 'refs/tags/v1', 'git.tag', 'v1'],
    ['DD_GIT_TAG', 'v1', 'git.tag', 'v1'],
  ])('normalizes explicit Git refs: %s=%s', (variable, value, tag, expected) => {
    data.env[variable] = value
    expect(createGithubContext(data.env)().tags[tag]).toBe(expected)
  })

  test('derives Windows and macOS installation roots without a path dependency', () => {
    expect(diagnosticRoots({RUNNER_OS: 'Windows', RUNNER_TEMP: 'D:\\runner\\_work\\_temp'})).toContain('D:\\runner')
    expect(diagnosticRoots({RUNNER_OS: 'macOS', RUNNER_TEMP: '/opt/runner/_work/_temp'})).toContain('/opt/runner')
  })

  test('trims ACTIONS_ORCHESTRATION_ID, skips false-positive substring logs, and handles {n: null, s} check_run_id', () => {
    writeFileSync(
      join(data.diagnostic, 'Worker_20260402-000000-utc.log'),
      `Job message: ${JSON.stringify({
        jobDisplayName: 'Other Job',
        variables: {'system.orchestrationId': {value: 'plan.other.__default', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: 999}]}},
        steps: [{contextName: 'other_step'}],
      })}\noutput mentions "plan.build.default"`
    )
    writeFileSync(
      join(data.diagnostic, 'Worker_20260401-000000-utc.log'),
      `Job message: ${JSON.stringify({
        jobDisplayName: 'Build (ubuntu)',
        variables: {'system.orchestrationId': {value: 'plan.build.default', isSecret: false}},
        contextData: {job: {d: [{k: 'check_run_id', v: JSON.parse('{"t":0,"n":null,"s":"200"}')}]}},
        steps: [{contextName: 'run_tests'}],
      })}`
    )
    data.env.ACTIONS_ORCHESTRATION_ID = ' plan.build.default '
    data.env.GITHUB_ACTION = 'run_tests'
    const context = createGithubContext(data.env)()
    expect(context.ciEnv.DD_GITHUB_JOB_NAME).toBe('Build (ubuntu)')
    expect(context.ciEnv.JOB_CHECK_RUN_ID).toBe('200')
    expect(context.ciEnv.DD_GITHUB_STEP_INDEX).toBe('0')
  })

  test('rejects leading-zero JOB_CHECK_RUN_ID and trims valid whitespace-padded IDs', () => {
    data.env.JOB_CHECK_RUN_ID = '00123'
    expect(createGithubContext(data.env)().ciEnv.JOB_CHECK_RUN_ID).toBe('200')

    data.env.JOB_CHECK_RUN_ID = ' 456\n'
    expect(createGithubContext(data.env)().ciEnv.JOB_CHECK_RUN_ID).toBe('456')
  })
})
