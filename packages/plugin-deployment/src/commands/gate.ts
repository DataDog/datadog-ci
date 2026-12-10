import fs from 'fs'

import type {APIHelper, Configuration, GateEvaluationRequest, GateEvaluationStatusResponse} from '../interfaces'
import type {OrgCredentials} from '@datadog/datadog-ci-base/helpers/auth'

import {DeploymentGateCommand} from '@datadog/datadog-ci-base/commands/deployment/gate'
import {FIPS_ENV_VAR, FIPS_IGNORE_ERROR_ENV_VAR} from '@datadog/datadog-ci-base/constants'
import {getDatadogSite} from '@datadog/datadog-ci-base/helpers/api'
import {
  getAccessTokenFromEnv,
  getMissingOrgCredentialsMessage,
  resolveOrgCredentials,
} from '@datadog/datadog-ci-base/helpers/auth'
import {toBoolean} from '@datadog/datadog-ci-base/helpers/env'
import {enableFips} from '@datadog/datadog-ci-base/helpers/fips'
import {ICONS} from '@datadog/datadog-ci-base/helpers/formatting'
import {withLoginSession} from '@datadog/datadog-ci-base/helpers/login-session'
import {isRequestError} from '@datadog/datadog-ci-base/helpers/request'
import {retryRequest} from '@datadog/datadog-ci-base/helpers/retry'
import {getApiHostForSite} from '@datadog/datadog-ci-base/helpers/utils'
import chalk from 'chalk'

import {apiConstructor} from '../api'

type CommandResult = 'PASS' | 'FAIL'

export class PluginCommand extends DeploymentGateCommand {
  private config = {
    accessToken: getAccessTokenFromEnv(),
    apiKey: process.env.DATADOG_API_KEY || process.env.DD_API_KEY,
    appKey: process.env.DATADOG_APP_KEY || process.env.DD_APP_KEY,
    fips: toBoolean(process.env[FIPS_ENV_VAR]) ?? false,
    fipsIgnoreError: toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false,
  }

  private evaluationRequestTimeout = 60000 // 1 minute
  private pollingInterval = 15000 // 15 seconds
  private startTime: number = Date.now()
  private configuration: Configuration | undefined

  public async execute() {
    enableFips(this.fips || this.config.fips, this.fipsIgnoreError || this.config.fipsIgnoreError)

    if (!this.service) {
      this.logger.error(chalk.red(`${ICONS.FAILED} Missing required parameter: ${chalk.bold('--service')}`))

      return 1
    }

    if (!this.env) {
      this.logger.error(chalk.red(`${ICONS.FAILED} Missing required parameter: ${chalk.bold('--env')}`))

      return 1
    }

    const timeoutSeconds = parseInt(this.timeout, 10)
    if (isNaN(timeoutSeconds) || timeoutSeconds <= 0) {
      this.logger.error(
        chalk.red(`${ICONS.FAILED} Invalid ${chalk.bold('--timeout')} value. Must be a positive integer.`)
      )

      return 1
    }
    const timeoutMilliseconds = timeoutSeconds * 1000

    const credentials = resolveOrgCredentials(
      await withLoginSession(this.config, getDatadogSite(), (message) => this.context.stderr.write(`${message}\n`))
    )
    const missingCredentialsMessage = getMissingOrgCredentialsMessage('deployment gate', credentials)
    if (missingCredentialsMessage) {
      this.logger.error(`${ICONS.FAILED} ${missingCredentialsMessage}`)

      return 1
    }

    if (this.configFilePath) {
      const config = this.loadGateConfiguration(this.configFilePath)
      if (!config) {
        return 1
      }

      this.configuration = config
    }

    this.logger.info('Starting deployment gate evaluation with parameters:')
    this.logger.info(`\tService: ${this.service}`)
    this.logger.info(`\tEnvironment: ${this.env}`)
    if (this.identifier) {
      this.logger.info(`\tIdentifier: ${this.identifier}`)
    }
    if (this.version) {
      this.logger.info(`\tVersion: ${this.version}`)
    }
    if (this.apmPrimaryTag) {
      this.logger.info(`\tAPM Primary Tag: ${this.apmPrimaryTag}`)
    }
    if (this.configuration) {
      this.logger.info(`\tGate configuration: ${this.configuration.rules.length} rules`)
    }
    this.logger.info(`\tTimeout: ${timeoutSeconds} seconds`)
    this.logger.info(`\tFail on error: ${this.failOnError ? 'true' : 'false'}\n`)

    let result: CommandResult

    try {
      const api = this.getApiHelper(credentials)
      const evaluationRequest = this.buildEvaluationRequest()

      const evaluationId = await this.requestGateEvaluation(api, evaluationRequest, this.evaluationRequestTimeout)

      result = await this.pollForEvaluationResults(api, evaluationId, timeoutMilliseconds)
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      this.logger.error(`Deployment gate evaluation failed due to a non-retryable error: ${errorMessage}`)

      if (isRequestError(error) && error.response?.status) {
        if (error.response.status >= 400 && error.response.status < 500) {
          this.logger.error(`${ICONS.FAILED} Request failed with client error, exiting with status 1`)

          return 1
        }
      }

      result = this.getResultForDatadogError()
    }

    return result === 'PASS' ? 0 : 1
  }

  private getApiHelper(credentials: OrgCredentials): APIHelper {
    return apiConstructor(`https://${getApiHostForSite(getDatadogSite())}`, credentials)
  }

  private buildEvaluationRequest(): GateEvaluationRequest {
    const request: GateEvaluationRequest = {
      service: this.service || '',
      env: this.env || '',
    }

    if (this.identifier) {
      request.identifier = this.identifier
    }

    if (this.version) {
      request.version = this.version
    }

    if (this.apmPrimaryTag) {
      request.apm_primary_tag = this.apmPrimaryTag
    }

    if (this.monitorsQueryVariable) {
      request.monitors_query_variable = this.monitorsQueryVariable
    }

    if (this.configuration) {
      request.configuration = this.configuration
    }

    return request
  }

  private loadGateConfiguration(configFilePath: string): Configuration | undefined {
    if (!fs.existsSync(configFilePath)) {
      this.logger.error(chalk.red(`${ICONS.FAILED} Config file not found: ${chalk.bold(configFilePath)}`))

      return undefined
    }

    let parsedConfig: unknown
    try {
      parsedConfig = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'))
    } catch {
      this.logger.error(chalk.red(`${ICONS.FAILED} Failed to parse config file as JSON: ${chalk.bold(configFilePath)}`))

      return undefined
    }

    const config = parsedConfig as Configuration
    if (!Array.isArray(config.rules) || config.rules.length === 0) {
      this.logger.error(chalk.red(`${ICONS.FAILED} Config file must contain a non-empty ${chalk.bold('rules')} array`))

      return undefined
    }

    return config
  }

  private async requestGateEvaluation(
    api: APIHelper,
    request: GateEvaluationRequest,
    timeout: number
  ): Promise<string> {
    this.logger.info('Requesting gate evaluation...')

    const doRequest = async () => {
      try {
        const response = await api.requestGateEvaluation(request)
        const id = response.data.data.attributes.evaluation_id
        this.logger.info(chalk.green(`Gate evaluation started successfully. Evaluation ID: ${id}\n`))

        return id
      } catch (error) {
        if (isRequestError(error) && error.response?.status) {
          this.logger.error(`Request failed with error: ${error.response.status} ${error.response.statusText}`)
          const details: string[] = error.response.data?.errors?.map((e: {detail?: string}) => e.detail).filter(Boolean)
          if (details?.length) {
            details.forEach((detail) => this.logger.error(detail))
          }
        } else {
          const errorMessage = error instanceof Error ? error.message : String(error)
          this.logger.error(`Could not start gate evaluation with unknown error: ${errorMessage}`)
        }

        throw error
      }
    }

    const evaluationId = await retryRequest(doRequest, {
      ...this.getRetryOptions(timeout),
      onRetry: (e, attempt) => {
        this.logger.info(`Retrying gate evaluation request (${attempt} attempts)...`)
      },
    })

    return evaluationId
  }

  private async pollForEvaluationResults(
    api: APIHelper,
    evaluationId: string,
    timeout: number
  ): Promise<CommandResult> {
    this.logger.info('Waiting for gate evaluation results...')

    let timePassed = Date.now() - this.startTime
    let result: CommandResult | undefined

    while (timePassed < timeout) {
      const remainingTime = timeout - timePassed
      const waitTime = Math.min(this.pollingInterval, remainingTime)
      const waitTimeInSeconds = Math.floor(waitTime / 1000)

      result = await this.getEvaluationResult(api, evaluationId)
      if (result) {
        return result
      }

      this.logger.info(`\tRetrying in ${waitTimeInSeconds}s...`)
      await new Promise((resolve) => setTimeout(resolve, waitTime))

      timePassed = Date.now() - this.startTime
    }

    // The block above may not have run the last time, so we need to check again
    result = await this.getEvaluationResult(api, evaluationId)
    if (result) {
      return result
    }

    this.logger.warn(
      `${ICONS.WARNING} Timeout reached (${timeout / 1000} seconds). Gate evaluation did not complete in time.`
    )

    return this.getResultForDatadogError()
  }

  private async getEvaluationResult(api: APIHelper, evaluationId: string): Promise<CommandResult | undefined> {
    try {
      const response = await api.getGateEvaluationResult(evaluationId)
      const status = response.data.data.attributes.gate_status

      switch (status) {
        case 'pass':
          this.renderEvaluationSummary(response.data)

          return 'PASS'
        case 'fail':
          this.renderEvaluationSummary(response.data)

          return 'FAIL'
        case 'in_progress': {
          const rules = response.data.data.attributes.rules
          const totalRules = rules.length
          const completedRules = rules.filter((rule) => rule.status !== 'in_progress').length

          this.logger.info(`\tGate evaluation in progress (${completedRules}/${totalRules} rules completed)`)
          break
        }

        default:
          this.logger.warn(`Unknown gate evaluation status: ${status as string}`)
      }
    } catch (error) {
      if (isRequestError(error) && error.response?.status) {
        const status = error.response.status
        const statusText = error.response.statusText
        if (status === 404 || status >= 500) {
          this.logger.error(`Error polling for gate evaluation results: ${status} ${statusText}`)

          // We want to retry in this case, so we return undefined to trigger the retry
          return
        } else {
          this.logger.error(`Error polling for gate evaluation results: ${status} ${statusText}`)
        }
      } else {
        const errorMessage = error instanceof Error ? error.message : String(error)
        this.logger.error(`Error polling for gate evaluation results: ${errorMessage}`)
      }

      throw error
    }
  }

  private renderEvaluationSummary(result: GateEvaluationStatusResponse): void {
    const attributes = result.data.attributes

    if (attributes.gate_status === 'pass') {
      this.logger.info(chalk.green(`\n${ICONS.SUCCESS} Gate evaluation passed`))
    } else if (attributes.gate_status === 'fail') {
      this.logger.info(chalk.red(`\n${ICONS.FAILED} Gate evaluation failed`))
    }

    this.logger.info(`   Evaluation mode: ${attributes.dry_run ? 'Dry run' : 'Active'}`)
    this.logger.info(`   Evaluation URL: ${attributes.evaluation_url}`)
    this.logger.info(`   Rules evaluated:`)

    attributes.rules.forEach((rule) => {
      const ruleName = `    - Rule: ${rule.name}`
      const evaluationMode = `\n      Evaluation mode: ${rule.dry_run ? 'Dry run' : 'Active'}`
      const status = `\n      Status: ${rule.status.toUpperCase()}`
      const reason = rule.status === 'fail' ? `\n      Reason: ${rule.reason ?? 'Unknown'}` : ''

      this.logger.info(`${ruleName}${evaluationMode}${status}${reason}`)
    })

    this.logger.info('\n')
  }

  private getResultForDatadogError(): CommandResult {
    if (this.failOnError) {
      this.logger.warn('Unexpected error happened, exiting with status 1 (fail) because --fail-on-error is enabled')

      return 'FAIL'
    }

    this.logger.warn('Unexpected error happened, exiting with status 0 (pass)')
    this.logger.info('You can override this behavior by setting --fail-on-error to true')

    return 'PASS'
  }

  private getRetryOptions(timeout: number) {
    const timeElapsed = Date.now() - this.startTime
    const maxRetryTime = timeout - timeElapsed

    return {
      forever: true,
      randomize: false,
      factor: 1.5,
      minTimeout: 5000, // 5 seconds
      maxTimeout: 30000, // 30 seconds
      maxRetryTime,
    }
  }
}
