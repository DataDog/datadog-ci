import {DeploymentCorrelateImageCommand} from '@datadog/datadog-ci-base/commands/deployment/correlate-image'
import {FIPS_IGNORE_ERROR_ENV_VAR, FIPS_ENV_VAR} from '@datadog/datadog-ci-base/constants'
import {getDatadogSite} from '@datadog/datadog-ci-base/helpers/api'
import {
  getAccessTokenFromEnv,
  getMissingOrgCredentialsMessage,
  resolveOrgCredentials,
} from '@datadog/datadog-ci-base/helpers/auth'
import {getCISpanTags, getGithubJobIDFromLogs, getGithubJobNameFromLogs} from '@datadog/datadog-ci-base/helpers/ci'
import {toBoolean} from '@datadog/datadog-ci-base/helpers/env'
import {enableFips} from '@datadog/datadog-ci-base/helpers/fips'
import {withLoginSession} from '@datadog/datadog-ci-base/helpers/login-session'
import {isRequestError} from '@datadog/datadog-ci-base/helpers/request'
import {datadogRoute} from '@datadog/datadog-ci-base/helpers/request/datadog-route'
import {retryRequest} from '@datadog/datadog-ci-base/helpers/retry'
import {CI_ENV_VARS} from '@datadog/datadog-ci-base/helpers/tags'
import {getApiHostForSite, getRequestBuilder} from '@datadog/datadog-ci-base/helpers/utils'
import chalk from 'chalk'

export class PluginCommand extends DeploymentCorrelateImageCommand {
  private config = {
    accessToken: getAccessTokenFromEnv(),
    apiKey: process.env.DD_API_KEY,
    appKey: process.env.DD_APP_KEY,
    fips: toBoolean(process.env[FIPS_ENV_VAR]) ?? false,
    fipsIgnoreError: toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false,
  }

  public async execute(): Promise<number> {
    enableFips(this.fips || this.config.fips, this.fipsIgnoreError || this.config.fipsIgnoreError)

    const credentials = resolveOrgCredentials(
      await withLoginSession(this.config, getDatadogSite(), (message) => this.context.stderr.write(`${message}\n`))
    )
    const missingCredentialsMessage = getMissingOrgCredentialsMessage('deployment correlate-image', credentials)
    if (missingCredentialsMessage) {
      this.logger.error(missingCredentialsMessage)

      return 1
    }

    if (!this.commitSha) {
      this.logger.error('Missing commit SHA. It must be provided with --commit-sha')

      return 1
    }

    if (!this.repositoryUrl) {
      this.logger.error('Missing repository URL. It must be provided with --repository-url')

      return 1
    }

    if (!this.image) {
      this.logger.error('Missing image. It must be provided with --image')

      return 1
    }

    const baseAPIURL = `https://${getApiHostForSite(getDatadogSite())}`
    const request = getRequestBuilder({baseUrl: baseAPIURL, ...credentials})

    const realGithubJobName = getGithubJobNameFromLogs(this.context)
    const realGithubJobID = process.env.JOB_CHECK_RUN_ID ?? getGithubJobIDFromLogs(this.context)
    const tags = getCISpanTags(realGithubJobName, realGithubJobID) || {}
    let envVars: Record<string, string> = {}
    if (tags[CI_ENV_VARS]) {
      envVars = JSON.parse(tags[CI_ENV_VARS])
      delete tags[CI_ENV_VARS]
    }
    const ciEnv: Record<string, string> = {
      ...tags,
      ...envVars,
    }

    const correlateEvent = {
      type: 'ci_deployment_correlate_image',
      attributes: {
        commit_sha: this.commitSha,
        repository_url: this.repositoryUrl,
        image: this.image,
        ci_env: ciEnv,
      },
    }

    if (this.dryRun) {
      this.logger.info(`[DRYRUN] Sending correlation event\n data: ` + JSON.stringify(correlateEvent, undefined, 2))

      return 0
    }

    const doRequest = () =>
      request({
        data: {
          data: correlateEvent,
        },
        method: 'post',
        url: datadogRoute('/api/v2/ci/deployments/correlate-image'),
      })

    try {
      await retryRequest(doRequest, {
        maxTimeout: 30000,
        minTimeout: 5000,
        onRetry: (e, attempt) => {
          this.logger.warn(
            `[attempt ${attempt}] Could not send correlation event. Retrying...: ${(e as Error).message}\n`
          )
        },
        retries: 5,
      })
    } catch (error) {
      this.handleError(error as Error)
    }

    return 0
  }

  private handleError(error: Error) {
    this.context.stderr.write(
      `${chalk.red.bold('[ERROR]')} Could not send deployment correlation data: ${
        isRequestError(error)
          ? JSON.stringify(
              {
                status: error.response?.status,
                response: error.response?.data as unknown,
              },
              undefined,
              2
            )
          : error.message
      }\n`
    )
  }
}
