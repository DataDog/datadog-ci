import {createHash} from 'node:crypto'

import {OAUTH_SCOPES_BY_COMMAND_SCOPE, getOAuthScopes} from '@datadog/datadog-ci-base/commands/auth/scopes'

import {CALLBACK_PORTS, buildAuthorizationUrl, createPKCE, getRedirectUri, normalizeScopes, resolveSite} from '../oauth'

describe('OAuth helpers', () => {
  test('generates a valid S256 PKCE pair', () => {
    const pkce = createPKCE()
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(43)
    expect(pkce.challenge).toBe(createHash('sha256').update(pkce.verifier).digest('base64url'))
    expect(pkce.challenge).not.toContain('=')
  })

  test('adds additional scopes to the default ones', () => {
    const defaultScopes = getOAuthScopes()
    expect(normalizeScopes([' z_scope ', 'synthetics_read', '', 'a_scope', 'z_scope'])).toEqual(
      ['a_scope', ...defaultScopes, 'z_scope'].sort()
    )
    expect(normalizeScopes()).toEqual(defaultScopes)
  })

  test('requests every command scope by default, or only the scopes of one command scope', () => {
    for (const scopes of Object.values(OAUTH_SCOPES_BY_COMMAND_SCOPE)) {
      expect(normalizeScopes()).toEqual(expect.arrayContaining([...scopes]))
    }
    expect(normalizeScopes([], 'synthetics')).toEqual([...OAUTH_SCOPES_BY_COMMAND_SCOPE.synthetics].sort())
    expect(normalizeScopes(['extra_scope'], 'synthetics')).toEqual(
      [...OAUTH_SCOPES_BY_COMMAND_SCOPE.synthetics, 'extra_scope'].sort()
    )
  })

  test('resolves site using CLI, DATADOG_SITE, DD_SITE, then default', () => {
    expect(resolveSite('datadoghq.eu', {DATADOG_SITE: 'us3.datadoghq.com'})).toBe('datadoghq.eu')
    expect(resolveSite(undefined, {DATADOG_SITE: 'us3.datadoghq.com', DD_SITE: 'datadoghq.eu'})).toBe(
      'us3.datadoghq.com'
    )
    expect(resolveSite(undefined, {DD_SITE: 'datadoghq.eu'})).toBe('datadoghq.eu')
    expect(resolveSite(undefined, {})).toBe('datadoghq.com')
  })

  test('rejects custom hosts even when the generic validation bypass is set', () => {
    expect(() => resolveSite('example.com', {DD_CI_BYPASS_SITE_VALIDATION: '1'})).toThrow('Unsupported Datadog site')
  })

  test('builds a deterministic authorization URL', () => {
    const url = new URL(
      buildAuthorizationUrl({
        challenge: 'challenge',
        clientId: 'client',
        redirectUri: getRedirectUri(8000),
        scopes: ['a', 'b'],
        site: 'datadoghq.eu',
        state: 'state',
      })
    )
    expect(url.origin).toBe('https://app.datadoghq.eu')
    expect(url.pathname).toBe('/oauth2/v1/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
      redirect_uri: 'http://127.0.0.1:8000/oauth/callback',
      response_type: 'code',
      scope: 'a b',
      state: 'state',
    })
  })

  test('keeps the supported callback port list stable for DCR', () => {
    expect(CALLBACK_PORTS.map(getRedirectUri)).toEqual([
      'http://127.0.0.1:8000/oauth/callback',
      'http://127.0.0.1:8080/oauth/callback',
      'http://127.0.0.1:8888/oauth/callback',
      'http://127.0.0.1:9000/oauth/callback',
    ])
  })
})
