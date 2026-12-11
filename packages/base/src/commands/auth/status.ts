import {customAuth, seeReadme} from '@datadog/datadog-ci-base/helpers/auth'
import {executePluginCommand} from '@datadog/datadog-ci-base/helpers/plugin'
import {Command, Option} from 'clipanion'
import * as t from 'typanion'

import {BaseCommand} from '../..'

import {OAUTH_COMMAND_SCOPES} from './scopes'

export class AuthStatusCommand extends BaseCommand {
  public static paths = [['auth', 'status']]

  public static usage = Command.Usage({
    category: 'Authentication',
    description: 'Check that a datadog-ci auth login session is saved.',
    details: `
      Prints the site, scopes, and expiration of the OAuth session saved by \`datadog-ci auth login\`,
      and exits with an error when there is none.

      Pass a command scope (${OAUTH_COMMAND_SCOPES.map((scope) => `\`${scope}\``).join(', ')}) to also check that
      the session has every OAuth scope its commands need.
    `,
    examples: [
      ['Check that a session is saved', 'datadog-ci auth status'],
      ['Check that the session can be used by the Synthetics commands', 'datadog-ci auth status synthetics'],
    ],
  })

  public static authRequirement = customAuth(
    `This command reads the OAuth session saved by \`datadog-ci auth login\`. It does not need Datadog credentials.\n\n${seeReadme}`
  )

  protected commandScope = Option.String({required: false, validator: t.isEnum(OAUTH_COMMAND_SCOPES)})
  protected fips = Option.Boolean('--fips', false, {description: 'Enable FIPS mode for the command'})
  protected fipsIgnoreError = Option.Boolean('--fips-ignore-error', false, {
    description: 'Ignore FIPS errors and continue execution',
  })

  public async execute(): Promise<number | void> {
    return executePluginCommand(this)
  }
}
