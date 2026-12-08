import type {RequestBuilder} from '../../helpers/interfaces'

import chalk from 'chalk'
import {Command, Option} from 'clipanion'

import {BaseCommand} from '../..'
import {FIPS_ENV_VAR, FIPS_IGNORE_ERROR_ENV_VAR} from '../../constants'
import {apiKeyAuth} from '../../helpers/auth'
import {toBoolean} from '../../helpers/env'
import {InvalidConfigurationError} from '../../helpers/errors'
import {enableFips} from '../../helpers/fips'
import {LogLevel} from '../../helpers/logger'
import {getMetricsLogger} from '../../helpers/metrics'
import {getRequestBuilder, timedExecAsync} from '../../helpers/utils'
import {cliVersion} from '../../version'

import {apiHost, datadogSite} from './api'
import {newSimpleGit} from './git'
import {uploadToGitDB} from './gitdb'
import {renderConfigurationError, renderDryRunWarning, renderFailedUpload, renderSuccessfulCommand} from './renderer'

export class GitMetadataUploadCommand extends BaseCommand {
  public static paths = [['git-metadata', 'upload']]

  public static usage = Command.Usage({
    category: 'Source Code Integration',
    description: 'Report the current commit details to Datadog.',
    details: `
      This command will upload the commit details to Datadog in order to create links to your repositories inside Datadog's UI.\n
      See README for details.
    `,
    examples: [['Upload the current commit details', 'datadog-ci report-commits upload']],
  })

  public static authRequirement = apiKeyAuth

  private repositoryURL = Option.String('--repository-url')
  private dryRun = Option.Boolean('--dry-run', false)
  private verbose = Option.Boolean('--verbose', false)
  private directory = Option.String('--directory', '')

  private cliVersion = cliVersion

  private fips = Option.Boolean('--fips', false)
  private fipsIgnoreError = Option.Boolean('--fips-ignore-error', false)

  private config = {
    apiKey: process.env.DATADOG_API_KEY ?? process.env.DD_API_KEY,
    fips: toBoolean(process.env[FIPS_ENV_VAR]) ?? false,
    fipsIgnoreError: toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false,
  }

  public async execute() {
    const initialTime = Date.now()

    enableFips(this.fips || this.config.fips, this.fipsIgnoreError || this.config.fipsIgnoreError)

    if (this.verbose) {
      this.logger.setLogLevel(LogLevel.DEBUG)
    }
    if (this.dryRun) {
      this.logger.warn(renderDryRunWarning())
    }

    if (this.directory) {
      // change working dir
      process.chdir(this.directory)
    }

    if (!this.config.apiKey) {
      this.logger.error(
        renderConfigurationError(
          new InvalidConfigurationError(`Missing ${chalk.bold('DD_API_KEY')} in your environment`)
        )
      )

      return 1
    }

    const metricsLogger = await getMetricsLogger({
      apiKey: this.config.apiKey,
      datadogSite,
      defaultTags: [`cli_version:${this.cliVersion}`],
      prefix: 'datadog.ci.report_commits.',
    })

    const apiRequestBuilder = this.getApiRequestBuilder(this.config.apiKey)

    let inError = false
    try {
      this.logger.info('Syncing GitDB...')
      const elapsed = await timedExecAsync(this.uploadToGitDB.bind(this), {
        requestBuilder: apiRequestBuilder,
      })
      metricsLogger.logger.increment('gitdb.success', 1)
      this.logger.info(`${this.dryRun ? '[DRYRUN] ' : ''}Successfully synced git DB in ${elapsed} seconds.`)
    } catch (err) {
      this.logger.error(renderFailedUpload(`Could not write to GitDB: ${err}`))
      inError = true
    }

    try {
      await metricsLogger.flush()
    } catch (err) {
      this.logger.warn(`WARN: ${err}`)
    }
    if (inError) {
      this.logger.error('Command failed. See messages above for more details.')

      return 1
    }
    this.logger.info(renderSuccessfulCommand((Date.now() - initialTime) / 1000, this.dryRun))

    return 0
  }

  private async uploadToGitDB(opts: {requestBuilder: RequestBuilder}) {
    await uploadToGitDB(this.logger, opts.requestBuilder, await newSimpleGit(), this.dryRun, this.repositoryURL)
  }

  private getApiRequestBuilder(apiKey: string): RequestBuilder {
    return getRequestBuilder({
      apiKey,
      baseUrl: 'https://' + apiHost,
    })
  }
}
