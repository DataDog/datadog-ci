import {executePluginCommand} from '@datadog/datadog-ci-base/helpers/plugin'
import {Command, Option} from 'clipanion'

import {BaseCommand} from '../..'
import {apiKeyAuth} from '../../helpers/auth'

/**
 * This command is a wrapper around the datadog-ci tag command, allowing customers to mark CI jobs
 * as deployments and setting specific properties, like the environment or the revision in a simple way.
 */
export class DeploymentMarkCommand extends BaseCommand {
  public static paths = [['deployment', 'mark']]
  public static beta = true

  public static usage = Command.Usage({
    category: 'CI Visibility',
    description: 'Mark a CI job as a deployment.',
    details: `
      This command will mark a CI job as a deployment.\n
      See README for details.
    `,
    examples: [
      ['Mark a CI job as a deployment', 'datadog-ci deployment mark'],
      ['Mark a CI job as a deployment to the staging environment', 'datadog-ci deployment mark --env:staging'],
      ['Mark a CI job as a rollback deployment', 'datadog-ci deployment mark --is-rollback'],
      ['Mark a CI job as a deployment of the v123-456 version', 'datadog-ci deployment mark --revision:v123-456'],
      [
        'Mark a CI job as a deployment for service payment-service',
        'datadog-ci deployment mark --service:payment-service',
      ],
    ],
  })

  public static authRequirement = apiKeyAuth

  protected noFail = Option.Boolean('--no-fail', false)
  protected isRollback = Option.Boolean('--is-rollback', false)
  protected env = Option.String('--env', {
    description: 'Example: prod',
  })
  protected revision = Option.String('--revision', {
    description: 'Example: 1.0.0',
  })
  protected service = Option.String('--service', {
    description: 'Example: payment-service',
  })
  protected tags = Option.Array('--tags')

  protected fips = Option.Boolean('--fips', false)
  protected fipsIgnoreError = Option.Boolean('--fips-ignore-error', false)
  protected dryRun = Option.Boolean('--dry-run', false)

  public async execute(): Promise<number | void> {
    return executePluginCommand(this)
  }
}
