import {getOAuthScopes} from '@datadog/datadog-ci-base/commands/auth/scopes'
import {AuthStatusCommand} from '@datadog/datadog-ci-base/commands/auth/status'
import {FIPS_ENV_VAR, FIPS_IGNORE_ERROR_ENV_VAR} from '@datadog/datadog-ci-base/constants'
import {toBoolean} from '@datadog/datadog-ci-base/helpers/env'
import {enableFips} from '@datadog/datadog-ci-base/helpers/fips'

import {loadOAuthSession} from '../storage'

export class PluginCommand extends AuthStatusCommand {
  public async execute(): Promise<number> {
    enableFips(
      this.fips || (toBoolean(process.env[FIPS_ENV_VAR]) ?? false),
      this.fipsIgnoreError || (toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false)
    )

    let session
    try {
      session = await loadOAuthSession()
    } catch (error) {
      this.context.stderr.write(
        `Could not read the saved OAuth session: ${error instanceof Error ? error.message : String(error)}\n`
      )

      return 1
    }

    if (!session) {
      this.context.stderr.write('Not logged in. Run `datadog-ci auth login` to authenticate.\n')

      return 1
    }

    const expiresAt = new Date(session.expiresAt).toISOString()
    const expiration =
      session.expiresAt > Date.now()
        ? `The access token expires at ${expiresAt}.`
        : `The access token expired at ${expiresAt}; it is refreshed on next use.`
    this.context.stdout.write(
      `Logged in on ${session.site} with scopes: ${session.scopes.join(', ') || '(none)'}.\n${expiration}\n`
    )

    const commandScope = this.commandScope
    if (!commandScope) {
      return 0
    }

    const granted = new Set(session.scopes)
    const missing = getOAuthScopes(commandScope).filter((scope) => !granted.has(scope))
    if (missing.length > 0) {
      this.context.stderr.write(
        `The session is missing scopes needed by the ${commandScope} commands: ${missing.join(', ')}.\n` +
          `Run \`datadog-ci auth login ${commandScope}\` to authenticate again.\n`
      )

      return 1
    }

    this.context.stdout.write(`The session has every scope needed by the ${commandScope} commands.\n`)

    return 0
  }
}
