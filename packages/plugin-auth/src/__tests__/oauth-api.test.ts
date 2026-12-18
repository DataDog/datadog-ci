import type {MockedFunction} from 'vitest'

import {getProxyDispatcher, httpRequest} from '@datadog/datadog-ci-base/helpers/request'

import {exchangeAuthorizationCode, getRedirectUri, refreshAccessToken, registerClient} from '../oauth'

vi.mock('@datadog/datadog-ci-base/helpers/request', async () => ({
  ...(await vi.importActual('@datadog/datadog-ci-base/helpers/request')),
  getProxyDispatcher: vi.fn(() => 'proxy-dispatcher'),
  httpRequest: vi.fn(),
}))

const mockHttpRequest = httpRequest as MockedFunction<typeof httpRequest>

describe('OAuth API', () => {
  beforeEach(() => {
    vi.mocked(getProxyDispatcher).mockReturnValue(
      'proxy-dispatcher' as unknown as ReturnType<typeof getProxyDispatcher>
    )
  })
  afterEach(() => vi.resetAllMocks())

  test('registers a public client for the selected callback URL', async () => {
    mockHttpRequest.mockResolvedValue({data: {client_id: 'client'}} as any)
    await expect(registerClient('datadoghq.com', getRedirectUri(7777))).resolves.toBe('client')
    expect(httpRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://api.datadoghq.com',
        data: {
          client_name: 'datadog-ci',
          grant_types: ['authorization_code', 'refresh_token'],
          redirect_uris: ['http://127.0.0.1:7777/oauth/callback'],
        },
        dispatcher: 'proxy-dispatcher',
        method: 'POST',
        url: '/api/v2/oauth2/register',
      })
    )
    expect(getProxyDispatcher).toHaveBeenCalled()
  })

  test('exchanges an authorization code using form encoding and PKCE', async () => {
    mockHttpRequest.mockResolvedValue({
      data: {
        access_token: 'access',
        expires_in: 3600,
        refresh_token: 'refresh',
        scope: 'synthetics_read extra',
        token_type: 'Bearer',
      },
    } as any)
    await exchangeAuthorizationCode({
      clientId: 'client',
      code: 'code value',
      redirectUri: getRedirectUri(8000),
      site: 'datadoghq.com',
      verifier: 'verifier',
    })
    expect(mockHttpRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.stringContaining('code=code+value'),
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        url: '/api/v2/oauth2/token',
      })
    )
    expect(mockHttpRequest.mock.calls[0][0].data).toContain('code_verifier=verifier')
  })

  test('keeps an existing refresh token when Datadog rotates only the access token', async () => {
    mockHttpRequest.mockResolvedValue({
      data: {access_token: 'new', expires_in: 3600, scope: 'synthetics_read', token_type: 'Bearer'},
    } as any)
    await expect(
      refreshAccessToken({clientId: 'client', refreshToken: 'existing', site: 'datadoghq.eu'})
    ).resolves.toEqual(expect.objectContaining({accessToken: 'new', refreshToken: 'existing'}))
    expect(mockHttpRequest.mock.calls[0][0].data).toContain('grant_type=refresh_token')
  })
})
