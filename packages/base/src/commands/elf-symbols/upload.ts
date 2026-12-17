import fs from 'fs'

import type {ElfFileMetadata} from './elf'
import type {MappingMetadata} from './interfaces'
import type {RepositoryData} from '@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data'
import type {MetricsLogger} from '@datadog/datadog-ci-base/helpers/metrics'
import type {MultipartValue} from '@datadog/datadog-ci-base/helpers/upload'

import {BaseCommand} from '@datadog/datadog-ci-base'
import {createUniqueTmpDirectory, deleteDirectory} from '@datadog/datadog-ci-base/commands/dsyms/utils'
import {FIPS_ENV_VAR, FIPS_IGNORE_ERROR_ENV_VAR} from '@datadog/datadog-ci-base/constants'
import {getDatadogSiteFromEnv} from '@datadog/datadog-ci-base/helpers/api'
import {newApiKeyValidator} from '@datadog/datadog-ci-base/helpers/apikey'
import {doWithMaxConcurrency} from '@datadog/datadog-ci-base/helpers/concurrency'
import {toBoolean} from '@datadog/datadog-ci-base/helpers/env'
import {enableFips} from '@datadog/datadog-ci-base/helpers/fips'
import {getRepositoryData, newSimpleGit} from '@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data'
import {getRepositoryMultipartValue} from '@datadog/datadog-ci-base/helpers/git/repository-payload'
import {globAsync} from '@datadog/datadog-ci-base/helpers/glob'
import {getMetricsLogger} from '@datadog/datadog-ci-base/helpers/metrics'
import {UploadStatus} from '@datadog/datadog-ci-base/helpers/upload'
import {
  buildPath,
  DEFAULT_CONFIG_PATHS,
  execute,
  resolveConfigFromFileAndEnvironment,
} from '@datadog/datadog-ci-base/helpers/utils'
import * as validation from '@datadog/datadog-ci-base/helpers/validation'
import {checkAPIKeyOverride} from '@datadog/datadog-ci-base/helpers/validation'
import {cliVersion} from '@datadog/datadog-ci-base/version'
import {Command, Option} from 'clipanion'
import upath from 'upath'

import {apiKeyAuth} from '../../helpers/auth'

import {
  getElfFileMetadata,
  isSupportedElfType,
  getBuildIdWithArch,
  getOutputFilenameFromBuildId,
  copyElfDebugInfo,
  isSupportedArch,
} from './elf'
import {compressFileWithZstd, getElfRequestBuilder, supportsZstdCompression, uploadMultipartHelper} from './helpers'
import {ELF_DEBUG_INFOS_FILENAME, TYPE_ELF_DEBUG_INFOS, VALUE_NAME_ELF_DEBUG_INFOS} from './interfaces'
import {
  renderArgumentMissingError,
  renderCommandInfo,
  renderCommandSummary,
  renderCompressionInfo,
  renderFailedUpload,
  renderGeneralizedError,
  renderGitWarning,
  renderInvalidSymbolsLocation,
  renderMissingBinUtils,
  renderRetriedUpload,
  renderUpload,
  renderWarning,
} from './renderer'

export class ElfSymbolsUploadCommand extends BaseCommand {
  public static paths = [['elf-symbols', 'upload']]
  public static beta = true

  public static usage = Command.Usage({
    category: 'Profiling',
    description: 'Upload Elf debug info files to Datadog.',
    details: `
            This command will upload debug info from all Elf files found recursively in the given location in order to symbolicate profiles
        `,
    examples: [['Upload debug infos for all Elf files in the current directory', 'datadog-ci elf-symbols upload .']],
  })

  public static authRequirement = apiKeyAuth

  private disableGit = Option.Boolean('--disable-git', false)
  private dryRun = Option.Boolean('--dry-run', false)
  private configPath = Option.String('--config')
  private maxConcurrency = Option.String('--max-concurrency', '20', {validator: validation.isInteger()})
  private repositoryUrl = Option.String('--repository-url')
  private acceptDynamicSymbolTableAsSymbolSource = Option.Boolean('--upload-dynamic-symbols', false)
  private replaceExisting = Option.Boolean('--replace-existing', false)
  private includeUnwindInfo = Option.Boolean('--include-unwind-info', false)
  private symbolsLocations = Option.Rest({required: 1})

  private cliVersion = cliVersion
  private config: Record<string, string> = {
    datadogSite: 'datadoghq.com',
  }
  private gitData?: RepositoryData
  private gitRepositoryPayload?: MultipartValue

  private fips = Option.Boolean('--fips', false)
  private fipsIgnoreError = Option.Boolean('--fips-ignore-error', false)
  private fipsConfig = {
    fips: toBoolean(process.env[FIPS_ENV_VAR]) ?? false,
    fipsIgnoreError: toBoolean(process.env[FIPS_IGNORE_ERROR_ENV_VAR]) ?? false,
  }

  public async execute() {
    enableFips(this.fips || this.fipsConfig.fips, this.fipsIgnoreError || this.fipsConfig.fipsIgnoreError)

    if (!(await this.verifyParameters())) {
      return 1
    }

    const initialTime = Date.now()

    this.context.stdout.write(renderCommandInfo(this.dryRun, this.symbolsLocations))

    this.config = await resolveConfigFromFileAndEnvironment(
      this.config,
      {
        apiKey: process.env.DATADOG_API_KEY || process.env.DD_API_KEY,
        datadogSite: getDatadogSiteFromEnv(),
      },
      {
        configPath: this.configPath,
        defaultConfigPaths: DEFAULT_CONFIG_PATHS,
        configFromFileCallback: (configFromFile: any) => {
          checkAPIKeyOverride(
            process.env.DATADOG_API_KEY || process.env.DD_API_KEY,
            configFromFile.apiKey,
            this.context.stdout
          )
        },
      }
    )

    if (!this.disableGit) {
      this.gitData = await this.getGitMetadata()
      if (this.gitData !== undefined) {
        this.gitRepositoryPayload = getRepositoryMultipartValue(this.gitData)
      }
    }

    const callResults: UploadStatus[] = []
    try {
      callResults.push(...(await this.performElfSymbolsUpload()))

      const totalTime = (Date.now() - initialTime) / 1000

      this.context.stdout.write(renderCommandSummary(callResults, totalTime, this.dryRun))
    } catch (e) {
      this.context.stderr.write(renderGeneralizedError(e))

      return 1
    }

    return 0
  }

  private getApiKeyValidator(metricsLogger: MetricsLogger) {
    return newApiKeyValidator({
      apiKey: this.config.apiKey,
      datadogSite: this.config.datadogSite,
      metricsLogger: metricsLogger.logger,
    })
  }

  private async getGitMetadata(): Promise<RepositoryData | undefined> {
    try {
      return await getRepositoryData(await newSimpleGit(), this.repositoryUrl)
    } catch (e) {
      this.context.stdout.write(renderGitWarning(e))
    }

    return undefined
  }

  private getElfSymbolSource(elfFileMetadata: ElfFileMetadata): string {
    if (elfFileMetadata.hasDebugInfo) {
      return 'debug_info'
    }
    if (elfFileMetadata.hasSymbolTable) {
      return 'symbol_table'
    }
    if (elfFileMetadata.hasDynamicSymbolTable) {
      return 'dynamic_symbol_table'
    }

    return 'none'
  }

  private getMappingMetadata(elfFileMetadata: ElfFileMetadata): MappingMetadata {
    return {
      cli_version: this.cliVersion,
      origin_version: this.cliVersion,
      origin: 'datadog-ci',
      arch: elfFileMetadata.arch,
      gnu_build_id: elfFileMetadata.gnuBuildId,
      go_build_id: elfFileMetadata.goBuildId,
      file_hash: elfFileMetadata.fileHash,
      git_commit_sha: this.gitData?.hash,
      git_repository_url: this.gitData?.remote,
      symbol_source: this.getElfSymbolSource(elfFileMetadata),
      filename: upath.basename(elfFileMetadata.filename),
      overwrite: this.replaceExisting,
      generate_cfi_cache: this.includeUnwindInfo,
      type: TYPE_ELF_DEBUG_INFOS,
    }
  }

  private getMetricsLogger() {
    const metricsLogger = getMetricsLogger({
      apiKey: this.config.apiKey,
      datadogSite: this.config.datadogSite,
      defaultTags: [`cli_version:${this.cliVersion}`, 'platform:elf'],
      prefix: 'datadog.ci.elf_symbols.',
    })

    return metricsLogger
  }

  private async getElfSymbolFiles(symbolsLocation: string): Promise<ElfFileMetadata[]> {
    let paths: string[] = []
    let reportFailure: (message: string) => void

    const stat = await fs.promises.stat(symbolsLocation)
    if (stat.isDirectory()) {
      paths = await globAsync(buildPath(symbolsLocation, '**'), {dot: true, dotRelative: true})
      reportFailure = (message: string) => this.context.stdout.write(renderWarning(message))

      // throw an error if top-level directory is not readable
      // eslint-disable-next-line no-bitwise
      await fs.promises.access(symbolsLocation, fs.constants.R_OK | fs.constants.X_OK).catch(() => {
        throw Error(`Directory ${symbolsLocation} is not readable`)
      })
    } else {
      paths = [symbolsLocation]
      // in single file mode, we want to report failures as errors
      reportFailure = (message: string) => {
        throw Error(message)
      }
    }

    const filesMetadata: ElfFileMetadata[] = []
    for (const p of paths) {
      const pathStat = await fs.promises.lstat(p)
      if (pathStat.isDirectory()) {
        // check if directory is readable and if not emit a warning
        // eslint-disable-next-line no-bitwise
        await fs.promises.access(p, fs.constants.R_OK | fs.constants.X_OK).catch(() => {
          reportFailure(`Skipped directory ${p} because it is not readable`)
        })
      } else if (pathStat.isFile()) {
        // check that path is a file and is an ELF file
        const metadata = await getElfFileMetadata(p)

        // handle all possible failures
        if (!metadata.isElf) {
          reportFailure(`Input location ${p} is not an ELF file`)
          continue
        }
        if (metadata.error) {
          reportFailure(`Error reading ELF file ${p}: ${metadata.error.message}`)
          continue
        }
        if (!isSupportedElfType(metadata.elfType)) {
          reportFailure(`Skipped ${p} because its not an executable, nor a shared library`)
          continue
        }
        if (!isSupportedArch(metadata.arch)) {
          reportFailure(`Skipped ${p} because it has an unsupported architecture (${metadata.arch})`)
          continue
        }
        if (!(metadata.gnuBuildId || metadata.goBuildId || metadata.fileHash)) {
          reportFailure(`Skipped ${p} because it has no build id`)
          continue
        }
        if (
          !metadata.hasDebugInfo &&
          !metadata.hasSymbolTable &&
          (!metadata.hasDynamicSymbolTable || !this.acceptDynamicSymbolTableAsSymbolSource)
        ) {
          reportFailure(`Skipped ${p} because it has no debug info, nor symbols`)
          continue
        }
        filesMetadata.push(metadata)
      }
    }

    // sort files to make output deterministic
    filesMetadata.sort((a, b) => a.filename.localeCompare(b.filename))

    return filesMetadata
  }

  private removeBuildIdDuplicates(filesMetadata: ElfFileMetadata[]): ElfFileMetadata[] {
    const buildIds = new Map<string, ElfFileMetadata>()
    for (const metadata of filesMetadata) {
      const buildId = getBuildIdWithArch(metadata)
      const existing = buildIds.get(buildId)
      if (existing) {
        if (
          (metadata.hasDebugInfo && !existing.hasDebugInfo) ||
          (metadata.hasSymbolTable && !existing.hasSymbolTable) ||
          (metadata.hasDynamicSymbolTable && !existing.hasDynamicSymbolTable) // this probably should never happen
        ) {
          // if we have a duplicate build_id, we keep the one with debug info and symbols
          this.context.stderr.write(
            renderWarning(
              `Duplicate build_id found: ${buildId} in ${metadata.filename} and ${existing.filename} - skipping ${existing.filename} because it has no debug info or symbols`
            )
          )
          buildIds.set(buildId, metadata)
        } else {
          // if both files have debug info and symbols, we keep the first one
          this.context.stderr.write(
            renderWarning(
              `Duplicate build_id found: ${buildId} in ${metadata.filename} and ${existing.filename} - skipping ${metadata.filename}`
            )
          )
        }
      } else {
        buildIds.set(buildId, metadata)
      }
    }

    return Array.from(buildIds.values()).sort((a, b) => a.filename.localeCompare(b.filename))
  }

  private async performElfSymbolsUpload(): Promise<UploadStatus[]> {
    const metricsLogger = this.getMetricsLogger()
    const apiKeyValidator = this.getApiKeyValidator(metricsLogger)

    let elfFilesMetadata = (
      await Promise.all(this.symbolsLocations.map((location) => this.getElfSymbolFiles(location)))
    ).flat()
    elfFilesMetadata = this.removeBuildIdDuplicates(elfFilesMetadata)

    const requestBuilder = getElfRequestBuilder(this.config.apiKey, this.cliVersion, this.config.datadogSite)
    const tmpDirectory = await createUniqueTmpDirectory()
    const useZstd = supportsZstdCompression()
    if (!this.dryRun && elfFilesMetadata.length > 0) {
      this.context.stdout.write(renderCompressionInfo(useZstd))
    }

    try {
      const results = await doWithMaxConcurrency(this.maxConcurrency, elfFilesMetadata, async (fileMetadata) => {
        const metadata = this.getMappingMetadata(fileMetadata)
        const outputFilename = getOutputFilenameFromBuildId(getBuildIdWithArch(fileMetadata))
        const outputFilePath = buildPath(tmpDirectory, outputFilename)
        await copyElfDebugInfo(fileMetadata.filename, outputFilePath, fileMetadata, true, this.includeUnwindInfo)

        if (this.dryRun) {
          this.context.stdout.write(`[DRYRUN] ${renderUpload(fileMetadata.filename, metadata)}`)

          return UploadStatus.Success
        }

        let uploadFilePath = outputFilePath
        let useGzip = true
        if (useZstd) {
          const compressedFilePath = `${outputFilePath}.zst`
          await compressFileWithZstd(outputFilePath, compressedFilePath)
          await fs.promises.rm(outputFilePath, {force: true})
          uploadFilePath = compressedFilePath
          useGzip = false
        }

        const payload = {
          content: new Map<string, MultipartValue>([
            [
              'event',
              {
                type: 'string',
                value: JSON.stringify(metadata),
                options: {filename: 'event', contentType: 'application/json'},
              },
            ],
            [
              VALUE_NAME_ELF_DEBUG_INFOS,
              {
                type: 'file',
                path: uploadFilePath,
                options: {filename: ELF_DEBUG_INFOS_FILENAME},
              },
            ],
          ]),
        }

        if (this.gitRepositoryPayload !== undefined) {
          payload.content.set('repository', this.gitRepositoryPayload)
        }

        return uploadMultipartHelper(requestBuilder, payload, {
          apiKeyValidator,
          onError: (e) => {
            this.context.stdout.write(renderFailedUpload(fileMetadata.filename, e.message))
            metricsLogger.logger.increment('failed', 1)
          },
          onRetry: (e, attempts) => {
            this.context.stdout.write(renderRetriedUpload(fileMetadata.filename, (e as Error).message, attempts))
            metricsLogger.logger.increment('retries', 1)
          },
          onUpload: () => {
            this.context.stdout.write(renderUpload(fileMetadata.filename, metadata))
          },
          retries: 5,
          useGzip,
        }).finally(() => {
          // ignore errors when removing the file
          fs.rm(uploadFilePath, () => {})
        })
      })

      return results
    } finally {
      await deleteDirectory(tmpDirectory)
      try {
        await metricsLogger.flush()
      } catch (err) {
        this.context.stdout.write(`WARN: ${err}\n`)
      }
    }
  }

  private async checkBinUtils(): Promise<boolean> {
    try {
      await execute('objcopy --version')

      return true
    } catch (e) {
      return false
    }
  }

  private async verifyParameters(): Promise<boolean> {
    let parametersOkay = true

    if (!this.symbolsLocations || this.symbolsLocations.length === 0) {
      this.context.stderr.write(renderArgumentMissingError('symbols locations'))
      parametersOkay = false
    } else {
      for (const symbolsLocation of this.symbolsLocations) {
        if (fs.existsSync(symbolsLocation)) {
          const stats = fs.statSync(symbolsLocation)
          if (!stats.isDirectory() && !stats.isFile()) {
            this.context.stderr.write(renderInvalidSymbolsLocation(symbolsLocation))
            parametersOkay = false
          }
        } else {
          this.context.stderr.write(renderInvalidSymbolsLocation(symbolsLocation))
          parametersOkay = false
        }
      }
    }

    if (!(await this.checkBinUtils())) {
      this.context.stderr.write(renderMissingBinUtils())
      parametersOkay = false
    }

    return parametersOkay
  }
}
