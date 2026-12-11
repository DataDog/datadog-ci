import type {OrgCredentials} from './auth'

import {importPluginLibrary} from './plugin'

/**
 * Use the OAuth session saved by `datadog-ci auth login` as an access token.
 *
 * The session is read through `@datadog/datadog-ci-plugin-auth`, loaded at runtime only when it is installed,
 * so it is never bundled into commands: when the plugin is not installed, there is no session.
 */

export interface AuthPluginLibrary {
  getValidOAuthAccessToken(): Promise<string>
  loadOAuthSession(): Promise<{site: string} | undefined>
}

export const loadAuthPluginLibrary = async (): Promise<AuthPluginLibrary | undefined> => {
  try {
    return (await importPluginLibrary('auth')) as AuthPluginLibrary | undefined
  } catch {
    return undefined
  }
}

/**
 * The access token of the `datadog-ci auth login` session for `site`, refreshed when it is about to expire.
 * Returns `undefined` when the auth plugin is not installed, there is no session, or the session is for another site.
 */
export const getLoginSessionAccessToken = async (
  site: string,
  warn: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
  loadLibrary: () => Promise<AuthPluginLibrary | undefined> = loadAuthPluginLibrary
): Promise<string | undefined> => {
  const library = await loadLibrary()
  if (!library) {
    return undefined
  }

  try {
    const session = await library.loadOAuthSession()
    if (!session || session.site !== site) {
      return undefined
    }

    return await library.getValidOAuthAccessToken()
  } catch (error) {
    warn(
      `Could not use the datadog-ci auth login session: ${error instanceof Error ? error.message : String(error)}. ` +
        'Run datadog-ci auth login again.'
    )

    return undefined
  }
}

/**
 * Fill in the access token from the `datadog-ci auth login` session when no explicit credential is set: an access
 * token (DD_ACCESS_TOKEN) or an application key always takes precedence over the saved session.
 */
export const withLoginSession = async <T extends OrgCredentials>(
  credentials: T,
  site: string,
  warn?: (message: string) => void,
  getAccessToken: typeof getLoginSessionAccessToken = getLoginSessionAccessToken
): Promise<T> => {
  if (credentials.accessToken || credentials.appKey) {
    return credentials
  }

  const accessToken = await getAccessToken(site, warn)

  return accessToken ? {...credentials, accessToken} : credentials
}
