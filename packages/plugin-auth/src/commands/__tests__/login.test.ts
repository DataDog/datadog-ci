import type {MockedFunction} from 'vitest'

import {getOAuthScopes} from '@datadog/datadog-ci-base/commands/auth/scopes'
import {createCommand} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'

import {readManualCallback, startCallbackServer} from '../../callback'
import {openBrowser, shouldOpenBrowser} from '../../environment'
import {exchangeAuthorizationCode, registerClient} from '../../oauth'
import {saveOAuthSession} from '../../storage'
import {PluginCommand} from '../login'

vi.mock('../../callback', async () => ({
  ...(await vi.importActual('../../callback')),
  readManualCallback: vi.fn(),
  startCallbackServer: vi.fn(),
}))
vi.mock('../../environment', () => ({openBrowser: vi.fn(), shouldOpenBrowser: vi.fn()}))
vi.mock('../../oauth', async () => ({
  ...(await vi.importActual('../../oauth')),
  createPKCE: vi.fn(() => ({challenge: 'challenge', verifier: 'verifier'})),
  createState: vi.fn(() => 'state'),
  exchangeAuthorizationCode: vi.fn(),
  registerClient: vi.fn(),
}))
vi.mock('../../storage', () => ({saveOAuthSession: vi.fn()}))

const mockReadManualCallback = readManualCallback as MockedFunction<typeof readManualCallback>
const mockStartCallbackServer = startCallbackServer as MockedFunction<typeof startCallbackServer>
const mockOpenBrowser = openBrowser as MockedFunction<typeof openBrowser>
const mockShouldOpenBrowser = shouldOpenBrowser as MockedFunction<typeof shouldOpenBrowser>
const mockExchangeAuthorizationCode = exchangeAuthorizationCode as MockedFunction<typeof exchangeAuthorizationCode>
const mockRegisterClient = registerClient as MockedFunction<typeof registerClient>
const mockSaveOAuthSession = saveOAuthSession as MockedFunction<typeof saveOAuthSession>

describe('auth login command', () => {
  const close = vi.fn(async () => undefined)

  beforeEach(() => {
    mockStartCallbackServer.mockResolvedValue({
      callback: Promise.resolve({code: 'code'}),
      close,
      port: 8000,
    })
    mockRegisterClient.mockResolvedValue('client')
    mockExchangeAuthorizationCode.mockResolvedValue({
      accessToken: 'access-secret',
      expiresIn: 3600,
      refreshToken: 'refresh-secret',
      scope: ['synthetics_read'],
      tokenType: 'Bearer',
    })
    mockSaveOAuthSession.mockResolvedValue(undefined)
    mockOpenBrowser.mockResolvedValue(undefined)
    mockShouldOpenBrowser.mockReturnValue(true)
  })

  afterEach(() => vi.clearAllMocks())

  test('opens the browser, persists the session, and cleans up', async () => {
    const command = createCommand(PluginCommand)
    await expect(command.execute()).resolves.toBe(0)
    expect(mockOpenBrowser).toHaveBeenCalledWith(expect.stringContaining('/oauth2/v1/authorize?'))
    expect(mockRegisterClient).toHaveBeenCalledWith('datadoghq.com', 'http://127.0.0.1:8000/oauth/callback')
    expect(mockSaveOAuthSession).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'client',
        scopes: ['synthetics_read'],
        site: 'datadoghq.com',
      }),
      expect.any(Function)
    )
    expect(close).toHaveBeenCalled()
    const output = `${command.context.stdout.toString()}${command.context.stderr.toString()}`
    expect(output).toContain('Authenticated on datadoghq.com with scopes: synthetics_read')
    expect(output).not.toContain('access-secret')
    expect(output).not.toContain('refresh-secret')
  })

  test.each([
    [undefined, getOAuthScopes()],
    ['synthetics' as const, getOAuthScopes('synthetics')],
  ])('requests the scopes of the %s command scope', async (commandScope, expectedScopes) => {
    const command = createCommand(PluginCommand)
    command['commandScope'] = commandScope
    await expect(command.execute()).resolves.toBe(0)
    const authorizationUrl = new URL(mockOpenBrowser.mock.calls[0][0])
    expect(authorizationUrl.searchParams.get('scope')?.split(' ')).toEqual(expectedScopes)
  })

  test('uses pasted callback input in an automatically detected browserless environment', async () => {
    mockShouldOpenBrowser.mockReturnValue(false)
    mockStartCallbackServer.mockResolvedValue({callback: new Promise(() => undefined), close, port: 8000})
    mockReadManualCallback.mockResolvedValue({code: 'manual-code', domain: 'datadoghq.eu'})
    const command = createCommand(PluginCommand)
    await expect(command.execute()).resolves.toBe(0)
    expect(mockOpenBrowser).not.toHaveBeenCalled()
    expect(mockReadManualCallback).toHaveBeenCalled()
    expect(mockExchangeAuthorizationCode).toHaveBeenCalledWith(
      expect.objectContaining({code: 'manual-code', site: 'datadoghq.eu'})
    )
    expect(command.context.stdout.toString()).toContain('The 127.0.0.1 page may fail to load')
  })

  test('falls back to pasted callback input when opening the browser fails', async () => {
    mockOpenBrowser.mockRejectedValue(new Error('no browser'))
    mockStartCallbackServer.mockResolvedValue({callback: new Promise(() => undefined), close, port: 8000})
    mockReadManualCallback.mockResolvedValue({code: 'manual-code'})
    const command = createCommand(PluginCommand)
    await expect(command.execute()).resolves.toBe(0)
    expect(command.context.stderr.toString()).toContain('switching to manual login')
    expect(mockReadManualCallback).toHaveBeenCalled()
  })

  test('rejects a returned custom domain before token exchange', async () => {
    mockStartCallbackServer.mockResolvedValue({
      callback: Promise.resolve({code: 'code', domain: 'attacker.example'}),
      close,
      port: 8000,
    })
    const command = createCommand(PluginCommand)
    await expect(command.execute()).resolves.toBe(1)
    expect(mockExchangeAuthorizationCode).not.toHaveBeenCalled()
    expect(command.context.stderr.toString()).toContain('Unsupported Datadog site')
  })
})
