import type {MockedFunction} from 'vitest'

import {makeRunCLI} from '../../../helpers/__tests__/testing-tools'
import {executePluginCommand} from '../../../helpers/plugin'
import {AuthLoginCommand} from '../login'

vi.mock('../../../helpers/plugin', () => ({executePluginCommand: vi.fn()}))

const mockExecutePluginCommand = executePluginCommand as MockedFunction<typeof executePluginCommand>

describe('auth login declaration', () => {
  const runCLI = makeRunCLI(AuthLoginCommand, ['auth', 'login'])

  beforeEach(() => {
    mockExecutePluginCommand.mockResolvedValue(0)
  })

  afterEach(() => vi.resetAllMocks())

  test('delegates to plugin without loading it for help', async () => {
    const {code} = await runCLI(['--help'])
    expect(code).toBe(0)
    expect(mockExecutePluginCommand).not.toHaveBeenCalled()
  })

  test('delegates parsed options to the plugin', async () => {
    const {code} = await runCLI(['--site', 'datadoghq.eu', '--scope', 'extra', '--no-browser'])
    expect(code).toBe(0)
    expect(mockExecutePluginCommand).toHaveBeenCalledWith(
      expect.objectContaining({browser: false, scopes: ['extra'], site: 'datadoghq.eu'})
    )
  })

  test('rejects conflicting browser options before plugin delegation', async () => {
    const {code, context} = await runCLI(['--browser', '--no-browser'])
    expect(code).toBe(1)
    expect(`${context.stdout.toString()}${context.stderr.toString()}`).toContain('cannot be used together')
    expect(mockExecutePluginCommand).not.toHaveBeenCalled()
  })
})
