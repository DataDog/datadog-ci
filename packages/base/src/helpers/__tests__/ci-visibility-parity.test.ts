import {copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import type {BaseContext} from 'clipanion'

import {
  CI_LEVELS,
  enrichCIEnvFromGithubLogs,
  getCISpanTags,
  getGithubJobIDFromLogs,
  getGithubJobNameFromLogs,
  getGithubStepInfoFromLogs,
} from '../ci'

import {createMockContext} from './testing-tools'

type GithubContextFactory = (env: NodeJS.ProcessEnv) => () => {
  ciEnv: Record<string, string>
  tags: Record<string, string>
}

let createGithubContext: GithubContextFactory

beforeAll(async () => {
  // Load the SDK source through Vitest without adding a base-to-SDK build or runtime dependency.
  ;({createGithubContext} = await vi.importActual<{createGithubContext: GithubContextFactory}>(
    '../../../../ci-visibility/src/github'
  ))
})

describe('CLI and SDK GitHub metadata parity', () => {
  const originalEnv = process.env
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'github-parity-'))
  })
  afterEach(() => {
    process.env = originalEnv
    rmSync(root, {recursive: true, force: true})
    vi.restoreAllMocks()
  })

  const standard = {jobName: 'Build (linux)', jobId: '200', stepIndex: 1}

  const decoy = {k: 'other_numeric', v: 999}
  const wrapped = {d: [decoy, {k: 'check_run_id', v: {t: 4, n: 200}}]}

  test.each([
    {name: 'unrelated number before wrapped ID', job: wrapped, expected: '200'},
    {name: 'no ID', job: {d: [decoy]}, expected: undefined},
    {name: 'no orchestration and wrong job', job: wrapped, otherJob: true, expected: undefined},
    {name: 'zero', job: {check_run_id: 0}, expected: undefined},
    {name: 'unsafe JS number', job: {check_run_id: 2 ** 53}, expected: undefined},
    {
      name: 'wrapped string at int64 max',
      job: {d: [{k: 'check_run_id', v: {s: '9223372036854775807'}}]},
      expected: '9223372036854775807',
    },
    {name: 'overflow', job: {check_run_id: '9223372036854775808'}, expected: undefined},
    {name: 'valid override', job: wrapped, override: '300', expected: '300'},
    ...['abc', '0', '9223372036854775808'].map((override) => ({
      name: 'invalid override ' + override,
      job: wrapped,
      override,
      expected: '200',
    })),
  ])('check-run ID: $name', ({job, override, otherJob, expected}) => {
    const diagnostic = join(root, '_diag')
    mkdirSync(diagnostic)
    const orchestration = 'plan.build.default'
    const message = {
      jobDisplayName: 'Build',
      variables: {
        'system.orchestrationId': {value: orchestration},
        'system.github.job': {value: otherJob ? 'other' : 'build'},
      },
      contextData: {job},
    }
    writeFileSync(join(diagnostic, 'Worker_20260101.log'), 'Job message: ' + JSON.stringify(message) + '\ntrailing log')
    const explicit: Record<string, string> = override === undefined ? {} : {JOB_CHECK_RUN_ID: override}
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'build',
      RUNNER_TEMP: join(root, '_work', '_temp'),
      ...(otherJob ? {} : {ACTIONS_ORCHESTRATION_ID: orchestration}),
      ...explicit,
    }
    const context = createMockContext() as BaseContext
    enrichCIEnvFromGithubLogs(context, CI_LEVELS.JOB, explicit)
    expect(explicit.JOB_CHECK_RUN_ID).toBe(expected)
    const logged = getGithubJobIDFromLogs(context)
    expect(logged).toBe(override === undefined ? expected : '200')
    const sdk = createGithubContext(process.env)()
    expect(sdk.ciEnv.JOB_CHECK_RUN_ID).toBe(expected)
    expect(sdk.tags['ci.job.id']).toBe(expected ?? 'build')
    expect(getCISpanTags(undefined, logged)?.['ci.job.id']).toBe(sdk.tags['ci.job.id'])
  })

  test.each([
    {name: 'standard job', fixture: 'basic', expected: standard},
    {name: 'first step', fixture: 'basic', action: 'checkout', expected: {...standard, stepIndex: 0}},
    {name: 'job-started hook', fixture: 'basic', hook: true, expected: {...standard, stepIndex: 2}},
    {
      name: 'quoted names and brackets inside strings',
      fixture: 'escaped',
      expected: {jobName: 'Build "release" [linux]', jobId: '300', stepIndex: 1},
    },
    {name: 'versioned runner directory', fixture: 'basic', versioned: true, expected: standard},
    {
      name: 'current orchestration despite a newer unrelated log',
      fixture: 'basic',
      unrelated: true,
      expected: standard,
    },
  ])('$name', ({fixture, expected, action = 'compile', hook, versioned, unrelated}) => {
    const diagnostic = versioned ? join(root, 'cached', 'v1', '_diag') : join(root, '_diag')
    mkdirSync(diagnostic, {recursive: true})
    const temp = join(root, '_work', '_temp')
    mkdirSync(temp, {recursive: true})
    copyFileSync(
      join(import.meta.dirname, 'fixtures', `github-worker-${fixture}.txt`),
      join(diagnostic, 'Worker_20260101.log')
    )
    if (unrelated) {
      copyFileSync(
        join(import.meta.dirname, 'fixtures', 'github-worker-escaped.txt'),
        join(diagnostic, 'Worker_20260102.log')
      )
    }
    process.env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_JOB: 'build',
      GITHUB_ACTION: action,
      RUNNER_TEMP: temp,
      RUNNER_OS: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
      ACTIONS_ORCHESTRATION_ID: fixture === 'escaped' ? 'plan.other.matrix' : 'plan.build.default',
      ...(hook ? {ACTIONS_RUNNER_HOOK_JOB_STARTED: join(root, 'setup-runner')} : {}),
    }
    const context = createMockContext() as BaseContext
    const step = getGithubStepInfoFromLogs(context)
    const cli = {
      jobName: getGithubJobNameFromLogs(context),
      jobId: getGithubJobIDFromLogs(context),
      stepIndex: step.stepIndex,
    }
    const sdk = createGithubContext(process.env)()
    expect(cli).toEqual(expected)
    expect(step.jobDisplayName).toBe(cli.jobName)
    expect({
      jobName: sdk.ciEnv.DD_GITHUB_JOB_NAME,
      jobId: sdk.tags['ci.job.id'],
      stepIndex: Number(sdk.ciEnv.DD_GITHUB_STEP_INDEX),
    }).toEqual(cli)
    expect(sdk.ciEnv.JOB_CHECK_RUN_ID).toBe(cli.jobId)
  })
})
