import {createRecorder} from '@datadog/ci-visibility/github'

import * as request from '../request'

import {fixture} from './helpers'

describe('CI Visibility recorder', () => {
  let data: ReturnType<typeof fixture>
  beforeEach(() => {
    data = fixture()
  })
  afterEach(() => {
    data.cleanup()
    vi.restoreAllMocks()
  })

  test('records in-process and uploads only at flush, including a late API key', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: data.env})
    expect(
      await recorder.span('Compile', (current) => {
        current.setTags({'build.mode': 'release'})
        current.setMeasure('output.bytes', 42)

        return 'result'
      })
    ).toBe('result')
    recorder.setTags({version: 'old'}, {levels: ['pipeline', 'job', 'step']})
    recorder.setTags({version: 'new'}, {levels: ['pipeline', 'job', 'step']})
    recorder.setMeasure('test.count', 7)
    expect(send).not.toHaveBeenCalled()
    data.env.DD_API_KEY = 'test-key'
    expect(await recorder.flush()).toEqual({sent: 5, failed: 0, skipped: 0})
    expect(send.mock.calls.every(([config]) => config.apiKey === 'test-key')).toBe(true)
    const bodies = send.mock.calls.map(([config]) => config.data)
    expect(bodies).toContainEqual({
      data: {
        type: 'ci_custom_tag',
        attributes: expect.objectContaining({
          ci_level: 0,
          ci_env: expect.objectContaining({GITHUB_JOB: 'build', GITHUB_RUN_ATTEMPT: '2'}),
        }),
      },
    })
    expect(bodies).toContainEqual({
      data: {
        type: 'ci_app_custom_span',
        attributes: expect.objectContaining({
          ci_provider: 'github',
          name: 'Compile',
          tags: expect.objectContaining({'build.mode': 'release'}),
          measures: {'output.bytes': 42},
        }),
      },
    })
    expect(JSON.stringify(bodies)).not.toContain('test-key')
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
    expect(send).toHaveBeenCalledTimes(5)
  })

  test('does not fall back to ambient credentials with a supplied environment', async () => {
    vi.stubEnv('DATADOG_API_KEY', 'ambient-primary')
    vi.stubEnv('DD_API_KEY', 'ambient-secondary')
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const warning = vi.fn()
    const recorder = createRecorder({env: data.env, onWarning: warning})
    recorder.setTags({version: '1'})
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 1})
    expect(send).not.toHaveBeenCalled()
    expect(warning).toHaveBeenCalledTimes(1)
  })

  test('uses the default site when the supplied environment has no site', async () => {
    vi.stubEnv('DATADOG_SITE', 'datadoghq.eu')
    vi.stubEnv('DD_SITE', 'us3.datadoghq.com')
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test-key'}})
    recorder.setTags({version: '1'})
    expect(await recorder.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    expect(send).toHaveBeenCalledWith(expect.objectContaining({apiKey: 'test-key', site: 'datadoghq.com'}))
  })

  test('captures the originating identity before an explicit flush', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const env = {...data.env, DD_API_KEY: 'test-key'}
    const recorder = createRecorder({env})
    recorder.setTags({version: '1'}, {levels: ['job', 'step']})
    await recorder.span('Build', async () => {})
    Object.assign(env, {GITHUB_ACTION: 'later', DD_GITHUB_STEP_INDEX: '9', DD_GITHUB_JOB_NAME: 'Later job'})
    expect(send).not.toHaveBeenCalled()
    expect(await recorder.flush()).toEqual({sent: 3, failed: 0, skipped: 0})
    const step = send.mock.calls.find(
      ([config]) => config.url.endsWith('tags') && (config.data as any).data.attributes.ci_level === 3
    )
    expect(step?.[0].data).toMatchObject({
      data: {
        attributes: {
          ci_env: {
            DD_GITHUB_STEP_INDEX: '1',
            DD_GITHUB_JOB_NAME: 'Build',
            GITHUB_RUN_ATTEMPT: '2',
          },
        },
      },
    })
    expect(JSON.stringify(send.mock.calls.map(([config]) => config.data))).not.toContain('test-key')
  })

  test('does not upload credentials embedded in repository metadata', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({
      env: {
        ...data.env,
        DD_API_KEY: 'test',
        DD_GIT_REPOSITORY_URL:
          'https://private-user:private-token@example.com/project.git?token=private-query#private-fragment',
      },
    })
    await recorder.span('Build', () => {})
    expect(await recorder.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    expect(send.mock.calls[0][0].data).toMatchObject({
      data: {attributes: {tags: {'git.repository_url': 'https://example.com/project.git'}}},
    })
    expect(JSON.stringify(send.mock.calls[0][0].data)).not.toMatch(/private-(user|token|query|fragment)/)
  })

  test('sanitizes the shared GitHub server in spans and native annotation uploads', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const server = 'https://github.example.com:8443'
    const recorder = createRecorder({
      env: {
        ...data.env,
        DD_API_KEY: 'test',
        GITHUB_SERVER_URL:
          'https://server-user:server-token@github.example.com:8443/?token=server-query#server-fragment',
      },
    })
    await recorder.span('Build', () => {})
    recorder.recordSpan({name: 'Compile', startTimeMs: 1_700_000_000_000, endTimeMs: 1_700_000_000_125})
    recorder.setTags({version: '1'}, {levels: ['pipeline', 'job', 'step']})
    recorder.setMeasure('output.bytes', 42)
    expect(await recorder.flush()).toEqual({sent: 6, failed: 0, skipped: 0})
    const spanAttributes = {
      tags: {
        'ci.pipeline.url': `${server}/example/project/actions/runs/100/attempts/2`,
        'ci.job.url': `${server}/example/project/actions/runs/100/job/200`,
        'git.repository_url': `${server}/example/project.git`,
        '_dd.ci.env_vars': expect.stringContaining('"GITHUB_SERVER_URL":"https://github.example.com:8443"'),
      },
    }
    for (const [config] of send.mock.calls) {
      expect(config.data).toMatchObject({
        data: {
          attributes:
            config.url === '/api/intake/ci/custom_spans' ? spanAttributes : {ci_env: {GITHUB_SERVER_URL: server}},
        },
      })
    }
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/server-(user|token|query|fragment)/)
  })

  test('ends a manual span once, preserving explicit status, timing, and annotations', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}})
    const current = recorder.startSpan('Build', {'tool.version': '1', mode: 'initial'})
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
    current.setTags({mode: 'running'})
    current.setMeasure('output.bytes', 12)
    now.mockReturnValue(1123)
    expect(current.end({exitCode: 7, tags: {mode: 'final'}, measures: {'output.bytes': 42}})).toBe(123)
    expect(current.end({exitCode: 0})).toBe(123)
    current.setTags({late: 'ignored'})
    current.setMeasure('late', 1)
    expect(send).not.toHaveBeenCalled()
    expect(await recorder.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    const body = send.mock.calls[0][0].data
    expect(body).toMatchObject({
      data: {
        attributes: {
          name: 'Build',
          start_time: '1970-01-01T00:00:01.000Z',
          end_time: '1970-01-01T00:00:01.123Z',
          exit_code: 7,
          error_message: 'Span failed',
          tags: {'tool.version': '1', mode: 'final'},
          measures: {'output.bytes': 42},
        },
      },
    })
    expect(JSON.stringify(body)).not.toContain('late')
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
  })

  test.each([
    {options: {error: new Error('build failed')}, exitCode: 1, message: 'build failed'},
    {options: {exitCode: 23, error: 'command failed'}, exitCode: 23, message: 'command failed'},
    {options: {exitCode: 0, error: new Error('ignored')}, exitCode: 0, message: ''},
  ])('records a manual outcome without throwing: $exitCode', async ({options, exitCode, message}) => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}})
    expect(() => recorder.startSpan('Build').end(options)).not.toThrow()
    await recorder.flush()
    expect(send.mock.calls[0][0].data).toMatchObject({
      data: {attributes: {exit_code: exitCode, error_message: message}},
    })
  })

  // eslint-disable-next-line no-null/no-null -- Child processes report null after signal termination.
  test.each([-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1, '7', null])(
    'discards manual and completed spans with invalid exit codes: %p',
    async (exitCode) => {
      const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
      const warning = vi.fn()
      const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}, onWarning: warning})
      const options = {exitCode: exitCode as number, error: new Error('Build failed')}
      const manual = recorder.startSpan('Manual')
      expect(() => manual.end(options)).not.toThrow()
      expect(() =>
        recorder.recordSpan({
          name: 'Completed',
          startTimeMs: 1_700_000_000_000,
          endTimeMs: 1_700_000_000_125,
          ...options,
        })
      ).not.toThrow()
      manual.end({exitCode: 0})
      expect(warning).toHaveBeenCalledTimes(1)
      expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
      expect(send).not.toHaveBeenCalled()
    }
  )

  test('discards signal-terminated spans with a null exit status and no error', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const warning = vi.fn()
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}, onWarning: warning})
    // eslint-disable-next-line no-null/no-null -- Exercise a real child-process exit status from JavaScript.
    const exitCode = null as unknown as number
    recorder.startSpan('Manual').end({exitCode})
    recorder.recordSpan({
      name: 'Completed',
      startTimeMs: 1_700_000_000_000,
      endTimeMs: 1_700_000_000_125,
      exitCode,
    })
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
    expect(send).not.toHaveBeenCalled()
    expect(warning).toHaveBeenCalledTimes(1)
  })

  test('preserves an explicitly ended callback span and its nonthrowing result', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}})
    expect(
      await recorder.span('Build', (current) => {
        current.end({exitCode: 7})

        return 7
      })
    ).toBe(7)
    expect(await recorder.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    expect(send.mock.calls[0][0].data).toMatchObject({data: {attributes: {exit_code: 7}}})
  })

  test('keeps the manual outcome when end annotations are invalid', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const warning = vi.fn()
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}, onWarning: warning})
    const current = recorder.startSpan('Build', {mode: 'release'})
    expect(() =>
      current.end({
        exitCode: 3,
        error: new Error('build failed'),
        tags: {invalid: 12} as unknown as Record<string, string>,
        measures: {invalid: NaN},
      })
    ).not.toThrow()
    expect(await recorder.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    expect(send.mock.calls[0][0].data).toMatchObject({
      data: {attributes: {exit_code: 3, error_message: 'build failed', tags: {mode: 'release'}, measures: {}}},
    })
    expect(warning).toHaveBeenCalledTimes(1)
  })

  test('keeps overlapping spans and native annotations isolated', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}})
    recorder.setTags({shared: 'job'})
    await Promise.all(
      ['one', 'two'].map((name) =>
        recorder.span(name, async (current) => {
          await Promise.resolve()
          current.setTags({local: name})
        })
      )
    )
    expect(send).not.toHaveBeenCalled()
    expect(await recorder.flush()).toEqual({sent: 3, failed: 0, skipped: 0})
    const spans = send.mock.calls
      .filter(([config]) => config.url.endsWith('custom_spans'))
      .map(([config]) => config.data)
    expect(spans).toEqual(
      expect.arrayContaining(
        ['one', 'two'].map((name) => ({
          data: {
            type: 'ci_app_custom_span',
            attributes: expect.objectContaining({name, tags: expect.objectContaining({local: name})}),
          },
        }))
      )
    )
    expect(JSON.stringify(spans)).not.toContain('shared')
  })

  test('preserves the original error when recording, upload, and diagnostic callbacks fail', async () => {
    vi.spyOn(request, 'httpRequest').mockRejectedValue(new request.TransportError('unreachable'))
    const recorder = createRecorder({
      env: {...data.env, DD_API_KEY: 'test'},
      onWarning: () => {
        throw new Error('warning failed')
      },
    })
    const failure = new Error('build failed')
    await expect(
      (async () => {
        try {
          await recorder.span('Build', (current) => {
            current.setMeasure('invalid', NaN)
            throw failure
          })
        } finally {
          await recorder.flush()
        }
      })()
    ).rejects.toBe(failure)
    expect(await recorder.span('Recover', () => 42)).toBe(42)
  })

  test('records failed spans and does not duplicate requests during concurrent flushes', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}})
    const failure = new Error('compile failed')
    await expect(
      recorder.span('Compile', () => {
        throw failure
      })
    ).rejects.toBe(failure)
    await Promise.all([recorder.flush(), recorder.flush()])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].data).toMatchObject({
      data: {attributes: {exit_code: 1, error_message: failure.message}},
    })
  })

  test('fans out to all declared main steps and merges native patches before flush', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}})
    recorder.setTags({version: 'old'}, {levels: ['pipeline', 'job', 'step'], steps: 'all'})
    recorder.setTags({version: 'new'}, {levels: ['pipeline', 'job', 'step'], steps: 'all'})
    expect(send).not.toHaveBeenCalled()
    expect(await recorder.flush()).toEqual({sent: 5, failed: 0, skipped: 0})
    const bodies = send.mock.calls.map(([config]) => config.data as any)
    expect(
      bodies
        .filter((body) => body.data.attributes.ci_level === 3)
        .map((body) => body.data.attributes.ci_env.DD_GITHUB_STEP_INDEX)
    ).toEqual(['0', '1', '2'])
    expect(bodies.every((body) => body.data.attributes.tags.version === 'new')).toBe(true)
  })

  test('keeps recorder queues independent and drains failed uploads', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(403)
    const options = {env: {...data.env, DD_API_KEY: 'test'}, onWarning: vi.fn()}
    const first = createRecorder(options)
    const second = createRecorder(options)
    await first.span('First', () => {})
    await second.span('Second', () => {})
    expect(await first.flush()).toEqual({sent: 0, failed: 1, skipped: 0})
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].data).toMatchObject({data: {attributes: {name: 'First'}}})
    expect(await first.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
    send.mockResolvedValue(202)
    expect(await second.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    expect(send.mock.calls[1][0].data).toMatchObject({data: {attributes: {name: 'Second'}}})
  })

  test('skips unknown step identity without dropping the other targets', async () => {
    data.env.GITHUB_ACTION = 'unknown'
    const warning = vi.fn()
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}, onWarning: warning})
    recorder.setTags({version: '1'}, {levels: ['pipeline', 'job', 'step']})
    expect(await recorder.flush()).toEqual({sent: 2, failed: 0, skipped: 1})
    expect(send).toHaveBeenCalledTimes(2)
  })

  test('validates annotations without failing the application', async () => {
    const warning = vi.fn()
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: data.env, onWarning: warning})
    recorder.setMeasure('invalid', NaN)
    recorder.setTags({invalid: 12} as unknown as Record<string, string>)
    expect(warning).toHaveBeenCalledTimes(1)
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
    expect(send).not.toHaveBeenCalled()
  })

  test('keeps valid native tags when another entry is invalid', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const warning = vi.fn()
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}, onWarning: warning})
    recorder.setTags(JSON.parse('{"version":"1","invalid":null,"later":"kept"}'))
    recorder.setMeasure('invalid', NaN)
    recorder.setMeasure('count', 42)
    expect(send).not.toHaveBeenCalled()
    expect(await recorder.flush()).toEqual({sent: 2, failed: 0, skipped: 0})
    expect(send.mock.calls.map(([config]) => config.data)).toEqual([
      {data: {type: 'ci_custom_tag', attributes: expect.objectContaining({tags: {version: '1', later: 'kept'}})}},
      {data: {type: 'ci_custom_metric', attributes: expect.objectContaining({metrics: {count: 42}})}},
    ])
    expect(warning).toHaveBeenCalledTimes(1)
  })

  test('keeps valid entries in wrapped, manual, and completed span annotations', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test'}, onWarning: vi.fn()})
    const tags = JSON.parse('{"valid":"kept","invalid":null,"later":"also-kept"}')
    const measures = {valid: 42, invalid: NaN, later: 7}
    await recorder.span('Wrapped', (current) => {
      current.setTags(tags)
      current.setMeasure('valid', 42)
      current.setMeasure('invalid', NaN)
      current.setMeasure('later', 7)
    })
    const manual = recorder.startSpan('Manual', {...tags, initial: 'kept'})
    manual.end({tags, measures})
    recorder.recordSpan({
      name: 'Completed',
      startTimeMs: 1_700_000_000_000,
      endTimeMs: 1_700_000_000_125,
      tags,
      measures,
    })
    expect(await recorder.flush()).toEqual({sent: 3, failed: 0, skipped: 0})
    for (const [config] of send.mock.calls) {
      expect(config.data).toMatchObject({
        data: {attributes: {tags: {valid: 'kept', later: 'also-kept'}, measures: {valid: 42, later: 7}}},
      })
      expect(JSON.stringify(config.data)).not.toContain('invalid')
    }
    expect(send.mock.calls[1][0].data).toMatchObject({data: {attributes: {tags: {initial: 'kept'}}}})
  })

  test('exposes the resolved job name without recording or exporting it', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: data.env})
    expect(recorder.getJobName()).toBe('Build')
    data.writeLog('Worker_20260101.log', 'Changed')
    expect(recorder.getJobName()).toBe('Build')
    expect(data.env.DD_GITHUB_JOB_NAME).toBeUndefined()
    data.env.DD_GITHUB_JOB_NAME = 'Explicit job'
    expect(recorder.getJobName()).toBe('Explicit job')
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
    expect(send).not.toHaveBeenCalled()
  })

  test('uses the job key when a display name is unavailable and returns undefined outside GitHub', () => {
    const recorder = createRecorder({env: {...data.env, ACTIONS_ORCHESTRATION_ID: 'unmatched'}})
    expect(recorder.getJobName()).toBe('build')
    expect(createRecorder({env: {}}).getJobName()).toBeUndefined()
  })

  test.each([
    {level: undefined, output: 'warn'},
    {level: 'warn', output: 'warn'},
    {level: 'info', output: 'info'},
    {level: 'DEBUG', output: 'debug'},
    {level: 'off', output: undefined},
    {level: 'invalid', output: 'warn'},
  ] as const)('routes recording and upload diagnostics at warning level $level', async ({level, output}) => {
    const logs = {
      warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
      info: vi.spyOn(console, 'info').mockImplementation(() => {}),
      debug: vi.spyOn(console, 'debug').mockImplementation(() => {}),
    }
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(403)
    const recorder = createRecorder({
      env: {...data.env, DD_API_KEY: 'test', DD_CI_VISIBILITY_WARNING_LEVEL: level},
    })
    recorder.setMeasure('invalid', NaN)
    recorder.setTags({version: '1'})
    expect(await recorder.flush({timeoutMs: 0})).toEqual({sent: 0, failed: 0, skipped: 1})
    recorder.setTags({version: '2'})
    expect(await recorder.flush()).toEqual({sent: 0, failed: 1, skipped: 0})
    expect(send).toHaveBeenCalledTimes(1)
    const messages = [
      ['CI Visibility: Could not record annotation'],
      ['CI Visibility: Upload skipped: missing API key, unsupported site, or invalid timeout'],
      ['CI Visibility: Upload incomplete: 0 sent, 1 failed, 0 skipped'],
    ]
    for (const [name, log] of Object.entries(logs)) {
      expect(log.mock.calls).toEqual(name === output ? messages : [])
    }
  })

  test('reads the warning level again when flushing', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    vi.spyOn(request, 'httpRequest').mockResolvedValue(403)
    data.env.DD_API_KEY = 'test'
    data.env.DD_CI_VISIBILITY_WARNING_LEVEL = 'info'
    const recorder = createRecorder({env: data.env})
    recorder.setMeasure('invalid', NaN)
    recorder.setTags({version: '1'})
    data.env.DD_CI_VISIBILITY_WARNING_LEVEL = 'debug'
    await recorder.flush()
    expect(info).toHaveBeenCalledWith('CI Visibility: Could not record annotation')
    expect(debug).toHaveBeenCalledWith('CI Visibility: Upload incomplete: 0 sent, 1 failed, 0 skipped')
  })

  test('keeps explicit diagnostic callbacks in control when default logging is off', async () => {
    const logs = (['warn', 'info', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {})
    )
    vi.spyOn(request, 'httpRequest').mockResolvedValue(403)
    const warning = vi.fn()
    const flushWarning = vi.fn()
    const recorder = createRecorder({
      env: {...data.env, DD_API_KEY: 'test', DD_CI_VISIBILITY_WARNING_LEVEL: 'off'},
      onWarning: warning,
    })
    recorder.setMeasure('invalid', NaN)
    recorder.setTags({version: '1'})
    await recorder.flush()
    expect(warning).toHaveBeenCalledTimes(2)
    recorder.setTags({version: '2'})
    await recorder.flush({onWarning: flushWarning})
    expect(warning).toHaveBeenCalledTimes(2)
    expect(flushWarning).toHaveBeenCalledWith('CI Visibility: Upload incomplete: 0 sent, 1 failed, 0 skipped')
    expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true)
  })

  test('honors disabling before flush and does not truncate span correlation data', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    data.env.DD_API_KEY = 'test'
    const recorder = createRecorder({env: data.env})
    await recorder.span('Build', (current) => current.setTags({long: 'x'.repeat(1000)}))
    data.env.DD_CI_VISIBILITY_ENABLED = 'false'
    expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 1})
    expect(send).not.toHaveBeenCalled()
    data.env.DD_CI_VISIBILITY_ENABLED = 'true'
    await recorder.span('Build', (current) => current.setTags({long: 'x'.repeat(1000)}))
    expect(await recorder.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    expect(send.mock.calls[0][0].data).toMatchObject({data: {attributes: {tags: {long: 'x'.repeat(1000)}}}})
  })

  test.each([{}, {GITHUB_ACTIONS: 'true', DD_CI_VISIBILITY_ENABLED: 'false'}])(
    'executes application code with reporting disabled: %p',
    async (env) => {
      const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
      const warning = vi.fn()
      const recorder = createRecorder({
        env: {...data.env, GITHUB_ACTIONS: undefined, DD_API_KEY: 'test', ...env},
        onWarning: warning,
      })
      expect(
        await recorder.span('Build', (current) => {
          current.setTags({mode: 'test'})

          return 42
        })
      ).toBe(42)
      recorder.setTags({version: '1'})
      const manual = recorder.startSpan('Manual', {mode: 'test'})
      manual.setTags({mode: 'updated'})
      manual.setMeasure('count', 1)
      expect(manual.end({error: new Error('ignored')})).toBeGreaterThanOrEqual(0)
      expect(await recorder.flush()).toEqual({sent: 0, failed: 0, skipped: 0})
      expect(send).not.toHaveBeenCalled()
      expect(warning).not.toHaveBeenCalled()
    }
  )

  test('includes JOB_CHECK_RUN_ID in job and step ci_env (tags and measures) and omits it on pipeline or when unavailable', async () => {
    const send = vi.spyOn(request, 'httpRequest').mockResolvedValue(202)
    const recorder = createRecorder({env: {...data.env, DD_API_KEY: 'test-key'}})
    recorder.setTags({leg: '1'}, {levels: ['pipeline', 'job', 'step']})
    recorder.setMeasure('duration', 42, {level: 'job'})
    expect(await recorder.flush()).toEqual({sent: 4, failed: 0, skipped: 0})

    const payloads = send.mock.calls.map(([config]) => config.data as any)
    const pipelineTags = payloads.find(
      (body) => body.data.type === 'ci_custom_tag' && body.data.attributes.ci_level === 0
    )
    const jobTags = payloads.find((body) => body.data.type === 'ci_custom_tag' && body.data.attributes.ci_level === 1)
    const stepTags = payloads.find((body) => body.data.type === 'ci_custom_tag' && body.data.attributes.ci_level === 3)
    const jobMeasures = payloads.find(
      (body) => body.data.type === 'ci_custom_metric' && body.data.attributes.ci_level === 1
    )

    expect(pipelineTags.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBeUndefined()
    expect(jobTags.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('200')
    expect(stepTags.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('200')
    expect(jobMeasures.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('200')

    // When neither _diag nor env provides a valid check_run_id, JOB_CHECK_RUN_ID is omitted
    send.mockClear()
    const noDiagRecorder = createRecorder({
      env: {...data.env, RUNNER_TEMP: undefined, HOME: undefined, DD_API_KEY: 'test-key'},
    })
    noDiagRecorder.setTags({leg: '1'}, {levels: ['job']})
    expect(await noDiagRecorder.flush()).toEqual({sent: 1, failed: 0, skipped: 0})
    const noDiagJob = (send.mock.calls[0][0].data as any).data.attributes.ci_env
    expect(noDiagJob).not.toHaveProperty('JOB_CHECK_RUN_ID')

    // Without ACTIONS_ORCHESTRATION_ID, an explicit JOB_CHECK_RUN_ID for another job must not be
    // attached to step indices enumerated from an unverified Worker log.
    send.mockClear()
    const unverifiedRecorder = createRecorder({
      env: {
        ...data.env,
        ACTIONS_ORCHESTRATION_ID: undefined,
        JOB_CHECK_RUN_ID: '999',
        DD_API_KEY: 'test-key',
      },
    })
    unverifiedRecorder.setTags({leg: '1'}, {levels: ['job', 'step'], steps: 'all'})
    await unverifiedRecorder.flush()
    const unverifiedPayloads = send.mock.calls.map(([config]) => config.data as any)
    const unverifiedJob = unverifiedPayloads.find((b) => b.data.attributes.ci_level === 1)
    const unverifiedSteps = unverifiedPayloads.filter((b) => b.data.attributes.ci_level === 3)
    expect(unverifiedJob.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBe('999')
    expect(unverifiedSteps.length).toBeGreaterThan(0)
    for (const stepPayload of unverifiedSteps) {
      expect(stepPayload.data.attributes.ci_env.JOB_CHECK_RUN_ID).toBeUndefined()
    }
  })
})
