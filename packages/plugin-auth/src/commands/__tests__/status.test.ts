import type {OAuthCommandScope} from '@datadog/datadog-ci-base/commands/auth/scopes'
import type {MockedFunction} from 'vitest'

import {getOAuthScopes} from '@datadog/datadog-ci-base/commands/auth/scopes'
import {createCommand} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'

import {loadOAuthSession} from '../../storage'
import {PluginCommand} from '../status'

vi.mock('../../storage', () => ({loadOAuthSession: vi.fn()}))

const mockLoadOAuthSession = loadOAuthSession as MockedFunction<typeof loadOAuthSession>

const makeSession = (scopes: string[], expiresAt = Date.now() + 3600 * 1000) => ({
  accessToken: 'access-secret',
  clientId: 'client',
  expiresAt,
  refreshToken: 'refresh-secret',
  scopes,
  site: 'datadoghq.com',
  tokenType: 'Bearer',
})

const run = async (commandScope?: OAuthCommandScope) => {
  const command = createCommand(PluginCommand)
  command['commandScope'] = commandScope
  const exitCode = await command.execute()

  return {
    exitCode,
    stdout: command.context.stdout.toString(),
    stderr: command.context.stderr.toString(),
  }
}

describe('auth status command', () => {
  afterEach(() => vi.clearAllMocks())

  test('fails when no session is saved', async () => {
    mockLoadOAuthSession.mockResolvedValue(undefined)
    const {exitCode, stderr} = await run()
    expect(exitCode).toBe(1)
    expect(stderr).toContain('Not logged in')
  })

  test('fails when the saved session cannot be read', async () => {
    mockLoadOAuthSession.mockRejectedValue(new Error('corrupted'))
    const {exitCode, stderr} = await run()
    expect(exitCode).toBe(1)
    expect(stderr).toContain('corrupted')
  })

  test('prints the saved session without leaking tokens', async () => {
    mockLoadOAuthSession.mockResolvedValue(makeSession(['synthetics_read']))
    const {exitCode, stdout, stderr} = await run()
    expect(exitCode).toBe(0)
    expect(stdout).toContain('Logged in on datadoghq.com with scopes: synthetics_read.')
    expect(stdout).toContain('The access token expires at')
    expect(`${stdout}${stderr}`).not.toContain('secret')
  })

  test('mentions an expired access token', async () => {
    mockLoadOAuthSession.mockResolvedValue(makeSession(['synthetics_read'], Date.now() - 1000))
    const {exitCode, stdout} = await run()
    expect(exitCode).toBe(0)
    expect(stdout).toContain('it is refreshed on next use')
  })

  test('succeeds when the session has every scope of the command scope', async () => {
    mockLoadOAuthSession.mockResolvedValue(makeSession(getOAuthScopes('synthetics')))
    const {exitCode, stdout} = await run('synthetics')
    expect(exitCode).toBe(0)
    expect(stdout).toContain('every scope needed by the synthetics commands')
  })

  test('fails and lists the scopes missing for the command scope', async () => {
    const [first, ...rest] = getOAuthScopes('synthetics')
    mockLoadOAuthSession.mockResolvedValue(makeSession(rest))
    const {exitCode, stderr} = await run('synthetics')
    expect(exitCode).toBe(1)
    expect(stderr).toContain(`missing scopes needed by the synthetics commands: ${first}`)
    expect(stderr).toContain('datadog-ci auth login synthetics')
  })
})
