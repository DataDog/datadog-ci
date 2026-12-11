import {createHash, randomBytes} from 'node:crypto'

import type {OAuthCommandScope} from '@datadog/datadog-ci-base/commands/auth/scopes'

import {getOAuthScopes} from '@datadog/datadog-ci-base/commands/auth/scopes'
import {DATADOG_SITES} from '@datadog/datadog-ci-base/constants'
import {getApiUrl} from '@datadog/datadog-ci-base/helpers/api'
import {getCommonAppBaseURL} from '@datadog/datadog-ci-base/helpers/app'
import {getProxyDispatcher, httpRequest} from '@datadog/datadog-ci-base/helpers/request'
import {datadogRoute} from '@datadog/datadog-ci-base/helpers/request/datadog-route'

export const CALLBACK_PATH = '/oauth/callback'
export const CALLBACK_PORTS = [8000, 8080, 8888, 9000]

export interface OAuthTokens {
  accessToken: string
  expiresIn: number
  refreshToken: string
  scope: string[]
  tokenType: string
}

interface DCRResponse {
  client_id: string
}

interface TokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope?: string
  token_type: string
}

export const resolveSite = (site?: string, env: NodeJS.ProcessEnv = process.env): string => {
  const resolved = (site || env.DATADOG_SITE || env.DD_SITE || 'datadoghq.com').trim().toLowerCase()
  if (!DATADOG_SITES.includes(resolved)) {
    throw new Error(
      `Unsupported Datadog site ${JSON.stringify(resolved)}. Expected one of: ${DATADOG_SITES.join(', ')}`
    )
  }

  return resolved
}

const uniqueSortedScopes = (scopes: string[]): string[] =>
  [...new Set(scopes.map((scope) => scope.trim()).filter(Boolean))].sort()

/** The scopes needed by the commands of `commandScope` (all of them by default), plus the extra `scopes`. */
export const normalizeScopes = (scopes: string[] = [], commandScope?: OAuthCommandScope): string[] =>
  uniqueSortedScopes([...getOAuthScopes(commandScope), ...scopes])

export const createPKCE = () => {
  const verifier = randomBytes(48).toString('base64url')

  return {
    challenge: createHash('sha256').update(verifier).digest('base64url'),
    verifier,
  }
}

export const createState = () => randomBytes(32).toString('base64url')

// Datadog allows these loopback redirect URIs for dynamically registered clients: use 127.0.0.1, not localhost.
export const getRedirectUri = (port: number) => `http://127.0.0.1:${port}${CALLBACK_PATH}`

export const buildAuthorizationUrl = (input: {
  challenge: string
  clientId: string
  redirectUri: string
  scopes: string[]
  site: string
  state: string
}): string => {
  const url = new URL('oauth2/v1/authorize', getCommonAppBaseURL(input.site, 'app'))
  url.search = new URLSearchParams({
    client_id: input.clientId,
    code_challenge: input.challenge,
    code_challenge_method: 'S256',
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: input.scopes.join(' '),
    state: input.state,
  }).toString()

  return url.toString()
}

export const registerClient = async (site: string, redirectUri: string): Promise<string> => {
  const response = await httpRequest<DCRResponse>({
    baseURL: getApiUrl(site),
    data: {
      client_name: 'datadog-ci',
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [redirectUri],
    },
    dispatcher: getProxyDispatcher(),
    method: 'POST',
    url: datadogRoute('/api/v2/oauth2/register'),
  })

  if (!response.data.client_id) {
    throw new Error('Datadog did not return an OAuth client ID')
  }

  return response.data.client_id
}

const tokenRequest = async (site: string, params: URLSearchParams): Promise<TokenResponse> => {
  const response = await httpRequest<TokenResponse>({
    baseURL: getApiUrl(site),
    data: params.toString(),
    dispatcher: getProxyDispatcher(),
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    method: 'POST',
    url: datadogRoute('/api/v2/oauth2/token'),
  })

  return response.data
}

const normalizeTokens = (tokens: TokenResponse, previousRefreshToken?: string): OAuthTokens => {
  const refreshToken = tokens.refresh_token || previousRefreshToken
  if (!tokens.access_token || !refreshToken || !tokens.expires_in || !tokens.token_type) {
    throw new Error('Datadog returned an incomplete OAuth token response')
  }

  return {
    accessToken: tokens.access_token,
    expiresIn: tokens.expires_in,
    refreshToken,
    scope: uniqueSortedScopes((tokens.scope || '').split(' ')),
    tokenType: tokens.token_type,
  }
}

export const exchangeAuthorizationCode = async (input: {
  clientId: string
  code: string
  redirectUri: string
  site: string
  verifier: string
}): Promise<OAuthTokens> =>
  normalizeTokens(
    await tokenRequest(
      input.site,
      new URLSearchParams({
        client_id: input.clientId,
        code: input.code,
        code_verifier: input.verifier,
        grant_type: 'authorization_code',
        redirect_uri: input.redirectUri,
      })
    )
  )

export const refreshAccessToken = async (input: {
  clientId: string
  refreshToken: string
  site: string
}): Promise<OAuthTokens> =>
  normalizeTokens(
    await tokenRequest(
      input.site,
      new URLSearchParams({
        client_id: input.clientId,
        grant_type: 'refresh_token',
        refresh_token: input.refreshToken,
      })
    ),
    input.refreshToken
  )
