import type * as LoginSession from '../login-session'
import type {AuthPluginLibrary} from '../login-session'

const {getLoginSessionAccessToken, withLoginSession} = await vi.importActual<typeof LoginSession>('../login-session')

const makeLibrary = (site: string | undefined, token: Promise<string> = Promise.resolve('session-token')) =>
  ({
    getValidOAuthAccessToken: vi.fn(() => token),
    loadOAuthSession: vi.fn(async () => (site ? {site} : undefined)),
  }) satisfies AuthPluginLibrary

describe('getLoginSessionAccessToken', () => {
  test('returns the access token of a session for the same site', async () => {
    const library = makeLibrary('datadoghq.eu')
    await expect(getLoginSessionAccessToken('datadoghq.eu', vi.fn(), async () => library)).resolves.toBe(
      'session-token'
    )
  })

  test('ignores a session for another site', async () => {
    const library = makeLibrary('datadoghq.eu')
    await expect(getLoginSessionAccessToken('datadoghq.com', vi.fn(), async () => library)).resolves.toBeUndefined()
    expect(library.getValidOAuthAccessToken).not.toHaveBeenCalled()
  })

  test('returns undefined without the auth plugin or without a session', async () => {
    await expect(getLoginSessionAccessToken('datadoghq.com', vi.fn(), async () => undefined)).resolves.toBeUndefined()
    await expect(
      getLoginSessionAccessToken('datadoghq.com', vi.fn(), async () => makeLibrary(undefined))
    ).resolves.toBeUndefined()
  })

  test('warns and returns undefined when the session cannot be refreshed', async () => {
    const warn = vi.fn()
    const library = makeLibrary('datadoghq.com', Promise.reject(new Error('invalid_grant')))
    await expect(getLoginSessionAccessToken('datadoghq.com', warn, async () => library)).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid_grant'))
  })
})

describe('withLoginSession', () => {
  const getAccessToken = vi.fn(async () => 'session-token')

  test('fills in the access token from the session when no credential is set', async () => {
    await expect(withLoginSession({apiKey: 'api'}, 'datadoghq.com', undefined, getAccessToken)).resolves.toEqual({
      accessToken: 'session-token',
      apiKey: 'api',
    })
    expect(getAccessToken).toHaveBeenCalledWith('datadoghq.com', undefined)
  })

  test('keeps an explicit access token or application key', async () => {
    getAccessToken.mockClear()
    await expect(withLoginSession({accessToken: 'env'}, 'datadoghq.com', undefined, getAccessToken)).resolves.toEqual({
      accessToken: 'env',
    })
    await expect(
      withLoginSession({apiKey: 'api', appKey: 'app'}, 'datadoghq.com', undefined, getAccessToken)
    ).resolves.toEqual({apiKey: 'api', appKey: 'app'})
    expect(getAccessToken).not.toHaveBeenCalled()
  })

  test('leaves the credentials unchanged without a session', async () => {
    await expect(withLoginSession({apiKey: 'api'}, 'datadoghq.com', undefined, async () => undefined)).resolves.toEqual(
      {apiKey: 'api'}
    )
  })
})
