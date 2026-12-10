/* eslint-disable @typescript-eslint-js/member-ordering */
import type {DeployTestsCommandConfig, MainReporter} from '../interfaces'
import type {RecursivePartial} from '../utils/internal'

import {SyntheticsDeployTestsCommand} from '@datadog/datadog-ci-base/commands/synthetics/deploy-tests'
import {FIPS_ENV_VAR, FIPS_IGNORE_ERROR_ENV_VAR} from '@datadog/datadog-ci-base/constants'
import {getDatadogSiteFromEnv} from '@datadog/datadog-ci-base/helpers/api'
import {getAccessTokenFromEnv} from '@datadog/datadog-ci-base/helpers/auth'
import {toBoolean} from '@datadog/datadog-ci-base/helpers/env'
import {enableFips} from '@datadog/datadog-ci-base/helpers/fips'
import {withLoginSession} from '@datadog/datadog-ci-base/helpers/login-session'
import {recursivelyRemoveUndefinedValues, resolveConfigFromFile} from '@datadog/datadog-ci-base/helpers/utils'
import deepExtend from 'deep-extend'

import {deployTests} from '../deploy-tests-lib'
import {CiError} from '../errors'
import {DefaultReporter} from '../reporters/default'
import {getDefaultConfig} from '../utils/internal'
import {getReporter} from '../utils/public'

export class PluginCommand extends SyntheticsDeployTestsCommand {
  protected reporter!: MainReporter
  protected config: DeployTestsCommandConfig = PluginCommand.getDefaultConfig()
  protected fipsConfig = {
    fips: toBoolean(process.env[FIPS_ENV_VAR]) ?? false,
    fipsIgnoreError: toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false,
  }

  public static getDefaultConfig(): DeployTestsCommandConfig {
    return {
      ...getDefaultConfig(),
      files: [],
      publicIds: [],
      subdomain: 'app',
      excludeFields: ['config'],
    }
  }

  protected async setup() {
    enableFips(this.fips || this.fipsConfig.fips, this.fipsIgnoreError || this.fipsConfig.fipsIgnoreError)

    // Bootstrap reporter
    this.reporter = getReporter([new DefaultReporter(this)])

    // Load config
    await this.resolveConfig()
    this.config = await withLoginSession(this.config, this.config.datadogSite, (message) =>
      this.context.stderr.write(`${message}\n`)
    )
  }

  protected async resolveConfig() {
    // Defaults < file < ENV < CLI

    // Override with config file variables (e.g. datadog-ci.json)
    try {
      // Override Config Path with ENV variables
      const overrideConfigPath = this.configPath ?? process.env.DATADOG_SYNTHETICS_CONFIG_PATH ?? 'datadog-ci.json'
      this.config = await resolveConfigFromFile(this.config, {
        configPath: overrideConfigPath,
        defaultConfigPaths: [this.config.configPath],
      })
    } catch (error) {
      if (this.configPath) {
        throw new CiError('INVALID_CONFIG', error.message)
      }
    }

    // Override with ENV variables
    this.config = deepExtend(this.config, recursivelyRemoveUndefinedValues(this.resolveConfigFromEnv()))

    // Override with CLI parameters
    this.config = deepExtend(this.config, recursivelyRemoveUndefinedValues(this.resolveConfigFromCli()))
  }

  public async execute() {
    // populate the config
    await this.setup()

    try {
      await deployTests(this.reporter, this.config)
    } catch (error) {
      this.reporter.error(`Error: ${error.message}`)

      return 1
    }

    return 0
  }

  protected resolveConfigFromEnv(): RecursivePartial<DeployTestsCommandConfig> {
    return {
      // ...super.resolveConfigFromEnv(),
      // BASE COMMAND START
      accessToken: getAccessTokenFromEnv(),
      apiKey: process.env.DATADOG_API_KEY || process.env.DD_API_KEY,
      appKey: process.env.DATADOG_APP_KEY || process.env.DD_APP_KEY,
      configPath: process.env.DATADOG_SYNTHETICS_CONFIG_PATH, // Only used for debugging
      datadogSite: getDatadogSiteFromEnv(),
      // BASE COMMAND END
      files: process.env.DATADOG_SYNTHETICS_FILES?.split(';'),
      publicIds: process.env.DATADOG_SYNTHETICS_PUBLIC_IDS?.split(';'),
      subdomain: process.env.DATADOG_SUBDOMAIN,
      excludeFields: process.env.DATADOG_SYNTHETICS_EXCLUDE_FIELDS?.split(';'),
    }
  }

  protected resolveConfigFromCli(): RecursivePartial<DeployTestsCommandConfig> {
    return {
      // ...super.resolveConfigFromCli(),
      // BASE COMMAND START
      accessToken: this.accessToken,
      apiKey: this.apiKey,
      appKey: this.appKey,
      configPath: this.configPath,
      datadogSite: this.datadogSite,
      // BASE COMMAND END
      files: this.files,
      publicIds: this.publicIds,
      subdomain: this.subdomain,
      excludeFields: this.excludeFields,
    }
  }
}
