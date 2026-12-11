import {exec} from 'node:child_process'
import {createRequire, Module} from 'node:module'
import path from 'node:path'
import url from 'node:url'
import {inspect} from 'node:util'

import type {CommandContext} from '..'
import type {Command, CommandClass} from 'clipanion'

import packageJson from '@datadog/datadog-ci-base/package.json' with {type: 'json'}
import chalk from 'chalk'
import createDebug from 'debug'

import {cliVersion} from '../version'

import {isStandaloneBinary} from './is-standalone-binary'
import {messageBox} from './message-box'
import {withPluginUserAgent} from './user-agent'

export type PackageInfo = {name: string; version: string}
export type PluginSubModule = {PluginCommand: CommandClass<CommandContext>}

// Use `DEBUG=plugins` to enable debug logs
const debug = createDebug('plugins')

const {peerDependencies} = packageJson

// Unlike `import.meta.resolve()`, the CommonJS resolver honors `NODE_PATH`, which `patchModulePaths()` updates.
const require = createRequire(import.meta.url)

export const executePluginCommand = async <T extends Command>(instance: T): Promise<number | void> => {
  const [scope, command] = instance.path
  debug(`Executing command ${command} in plugin ${scope}`)

  try {
    const submodule = await importPluginSubmodule(scope, command)
    debug(`Done importing plugin command`)

    const plugin = await importPlugin(scope)
    printPluginVersion(plugin)

    const pluginCommand = Object.assign(new submodule.PluginCommand(), instance)

    return withPluginUserAgent(plugin.name, plugin.version, () => pluginCommand.execute())
  } catch (error) {
    debug('Error in executePluginCommand:', error)

    if (isModuleNotFoundError(error)) {
      console.log()
      showPluginNotInstalledMessageBox(scope, command)
      showInstallPluginInstructions(scope)
      console.log()
    } else {
      console.log(chalk.bold.red('Unexpected error when executing the plugin command:\n'), error)
    }

    console.log(
      [
        `To troubleshoot, run:`,
        `  ${chalk.bold.cyan(`datadog-ci plugin check`)} ${chalk.magenta(scope)}`,
        ...(command
          ? [`or`, `  ${chalk.bold.cyan(`datadog-ci plugin check`)} ${chalk.magenta(scope)} ${chalk.magenta(command)}`]
          : []),
        '',
      ].join('\n')
    )

    return 1
  }
}

export const normalizePluginSubmodule = (submodule: unknown): PluginSubModule => {
  if (isPluginSubmodule(submodule)) {
    return submodule
  }

  if (typeof submodule === 'object' && submodule && 'default' in submodule) {
    const defaultExport = submodule.default
    if (isPluginSubmodule(defaultExport)) {
      return defaultExport
    }
  }

  return submodule as PluginSubModule
}

export const listAllPlugins = (): string[] => {
  return Object.keys(peerDependencies)
}

export const checkPlugin = async (scope: string, command?: string): Promise<boolean> => {
  if (!isValidScope(scope)) {
    console.log(
      [
        '',
        chalk.bold.red("This plugin is not listed as a possible peer dependency. Make sure you didn't make a typo."),
        '',
      ].join('\n')
    )

    return false
  }

  if (await isStandaloneBinary()) {
    console.log(
      [
        '',
        chalk.bold.green('The plugin is ready to be used! 🔌'),
        '',
        `${chalk.bold('Note:')} All plugins are already baked into the standalone binary.`,
        '',
      ].join('\n')
    )

    return true
  }

  try {
    const plugin = await importPlugin(scope)
    printPluginVersion(plugin)

    const module = command ? await importPluginSubmodule(scope, command) : plugin

    console.log(
      [
        '',
        chalk.bold.green('The plugin is ready to be used! 🔌'),
        '',
        chalk.dim(`Contents: ${inspect(module, {colors: true})}`),
        '',
      ].join('\n')
    )
  } catch (error) {
    debug('Error in checkPlugin:', error)

    if (isPnpModuleNotFoundError(error) && error.pnpCode === 'MISSING_PEER_DEPENDENCY') {
      // This error is verbose and gives a lot of information about the PnP error, so we log it as is.
      console.log(error)
      console.log()
      showPnpPeerDependencyErrorMessageBox(scope)
      showInstallPluginInstructions(scope)
      console.log()
    } else if (isModuleNotFoundError(error)) {
      console.log()
      showPluginNotInstalledMessageBox(scope, command)
      showInstallPluginInstructions(scope)
      console.log()
    } else {
      console.log(chalk.bold.red('Unexpected error when checking the plugin:\n'), error)
    }

    return false
  }

  return true
}

/**
 * Installs a plugin as a dev dependency in the current project with the right package manager.
 * Plugin bundles are self-contained (all deps vendored), so only the plugin itself is needed.
 */
export const installPlugin = async (packageOrScope: string): Promise<boolean> => {
  if (!isValidScope(packageOrScope)) {
    console.log(
      [
        '',
        chalk.bold.red("This plugin is not listed as a possible peer dependency. Make sure you didn't make a typo."),
        '',
      ].join('\n')
    )

    return false
  }

  const pluginPackage = getPackageToInstall(packageOrScope)
  const pluginDescriptor = packageDescriptor(pluginPackage.name, pluginPackage.version)

  console.log(chalk.dim(`Installing ${pluginDescriptor}...`))

  const {installPackage} = await importInstallPkg()
  const output = await installPackage([pluginDescriptor], {
    silent: !debug.enabled,
    dev: true,
  })

  if (output.exitCode === 0) {
    console.log()
    messageBox('Installed plugin 🔌', 'green', [`Successfully installed ${chalk.bold(pluginDescriptor)}`])
    console.log()

    return true
  } else {
    console.log(chalk.bold.red(`Failed to install ${pluginDescriptor}! 🔌`))
    console.log('Stdout:', output.stdout)
    console.log('Stderr:', output.stderr)

    return false
  }
}

interface InstallPackageOptions {
  silent: boolean
  dev: boolean
}

interface InstallPackageOutput {
  exitCode: number
  stdout: string
  stderr: string
}

type InstallPackageFn = (names: string[], options: InstallPackageOptions) => Promise<InstallPackageOutput>

// Wrapper function to be mocked in tests
export const importInstallPkg = async () => {
  return import('@antfu/install-pkg') as Promise<{installPackage: InstallPackageFn}>
}

const temporarilyInstallPluginWithNpx = async (scope: string) => {
  const isWindows = process.platform === 'win32'
  const pluginPackage = getPackageToInstall(scope)
  const pluginDescriptor = packageDescriptor(pluginPackage.name, pluginPackage.version)

  const emitPath = isWindows ? 'set PATH' : 'printenv PATH'
  const cmd = `npx --ignore-scripts -y -p ${pluginDescriptor} ${emitPath}`

  debug('Using npx to install the missing plugin:', cmd)
  const output = await new Promise<string>((resolve, reject) => {
    exec(cmd, (error, stdout) => {
      if (error) {
        reject(error)
      } else {
        resolve(stdout)
      }
    })
  })
  debug('Output:', output)

  const tempPath = getTempPath(output, isWindows)

  // The path should end with `node_modules/.bin`
  const nodeModulesPath = path.resolve(tempPath, '..')
  if (!nodeModulesPath.endsWith('node_modules')) {
    throw new Error(
      `Found NPX temporary path of '${tempPath}' but expected to be able to find a 'node_modules' directory by looking in '..'.`
    )
  }

  console.log()
  messageBox('Installed plugin 🔌', 'green', [
    `Successfully installed ${chalk.bold(pluginDescriptor)} into ${chalk.dim(nodeModulesPath)}`,
    '',
    `Consider installing the plugin explicitly with ${chalk.bold.cyan('datadog-ci plugin install')} ${chalk.magenta(scope)}.`,
  ])
  console.log()

  // Make the plugin resolvable.
  patchModulePaths(nodeModulesPath)
}

const handlePluginAutoInstall = async (scope: string) => {
  if (!!process.env['DISABLE_PLUGIN_AUTO_INSTALL']) {
    debug('Found DISABLE_PLUGIN_AUTO_INSTALL env variable, skipping auto-install')

    return
  }

  try {
    await importPlugin(scope)

    debug('Auto-install check: plugin is installed, skipping installation')
  } catch (error) {
    debug('Error in handlePluginAutoInstall:', error)

    if (!isModuleNotFoundError(error)) {
      // Re-throw unexpected errors.
      throw error
    }

    if (isPnpModuleNotFoundError(error) && error.pnpCode === 'MISSING_PEER_DEPENDENCY') {
      // Re-throw PnP errors.
      console.log(chalk.red(`The plugin auto-install feature is not supported with Yarn Plug'n'Play (PnP).`))
      throw error
    }

    const pluginName = scopeToPackageName(scope)
    console.log(chalk.yellowBright(`Could not find ${chalk.bold(pluginName)}. Installing...`))
    await temporarilyInstallPluginWithNpx(pluginName)
  }
}

const printPluginVersion = (plugin: PackageInfo) => {
  if (plugin.version !== cliVersion) {
    // CTA about syncing the plugin version with datadog-ci, but it's dimmed to not be too intrusive.
    console.log(
      chalk.dim(
        `${plugin.name} v${plugin.version} (run ${chalk.cyan('datadog-ci plugin install')} to sync with datadog-ci)`
      )
    )
  } else {
    console.log(chalk.dim(`${plugin.name} v${plugin.version}`))
  }
}

// Injected by tsdown in bundled builds (SEA and NPM bundle).
// eslint-disable-next-line @typescript-eslint-js/naming-convention
declare const __getInjectedPlugins:
  | (() => {
      injectedPluginSubmodules?: Record<string, Record<string, () => Promise<PluginSubModule>>>
      injectedPluginPackageJsons?: Record<string, PackageInfo>
      injectedPluginLibraries?: Record<string, () => Promise<unknown>>
    })
  | undefined

const getInjectedPluginSubmodules = () => {
  if (typeof __getInjectedPlugins === 'undefined') {
    return undefined
  }

  return __getInjectedPlugins().injectedPluginSubmodules
}

const getInjectedPluginPackageJson = (scope: string): PackageInfo | undefined => {
  if (typeof __getInjectedPlugins === 'undefined') {
    return undefined
  }

  return __getInjectedPlugins().injectedPluginPackageJsons?.[scope]
}

/**
 * Import the library exports (`src/index.ts`) of an installed plugin, without auto-installing it.
 * Returns `undefined` when the plugin is not installed or has no library exports.
 */
export const importPluginLibrary = async (scope: string): Promise<unknown> => {
  if (!isValidScope(scope)) {
    throw new Error(`Invalid scope: ${scope}`)
  }

  // 1. Bundled: injected at build time (SEA has all plugins, NPM bundle has only the builtin ones)
  const injected =
    typeof __getInjectedPlugins === 'undefined' ? undefined : __getInjectedPlugins().injectedPluginLibraries?.[scope]
  if (injected) {
    debug('Loading pre-bundled plugin library')

    return injected()
  }

  patchModulePaths()

  // 2. Development/default package export.
  // `yarn launch` passes `--conditions=development`, so this resolves to local source files.
  const pluginPackage = scopeToPackageName(scope)
  try {
    return await import(url.pathToFileURL(require.resolve(pluginPackage)).href)
  } catch (error) {
    debug(`Could not import the ${pluginPackage} library:`, error)

    return undefined
  }
}

const importPluginSubmodule = async (scope: string, command: string): Promise<PluginSubModule> => {
  if (!isValidScope(scope)) {
    throw new Error(`Invalid scope: ${scope}`)
  }

  // 1. Bundled: injected at build time (SEA has all plugins, NPM bundle has only the builtin ones)
  const injectedPluginSubmodules = getInjectedPluginSubmodules()
  if (injectedPluginSubmodules) {
    const injected = injectedPluginSubmodules[scope]?.[command]
    if (injected) {
      debug('Loading pre-bundled plugin')

      return injected()
    }
  }

  // Add current working directory's `node_modules` to the module resolution paths
  // in case the command is running in NPX.
  patchModulePaths()
  await handlePluginAutoInstall(scope)

  // 2. Development/default submodule export.
  // `yarn launch` passes `--conditions=development`, so this resolves to local source files.
  // Published CLI/plugin usage resolves the same export to the dist command wrapper.
  const submoduleName = `@datadog/datadog-ci-plugin-${scope}/commands/${command}`
  debug('Resolving submodule:', submoduleName)
  let submoduleResolveError: unknown
  let resolvedSubmodulePath: string | undefined
  try {
    resolvedSubmodulePath = require.resolve(submoduleName)
  } catch (error) {
    debug(`Could not require.resolve() the ${submoduleName} submodule: ${error}`)
    submoduleResolveError = error
  }

  if (resolvedSubmodulePath) {
    const submodulePath = url.pathToFileURL(resolvedSubmodulePath).href
    debug('Importing submodule:', submodulePath)

    return normalizePluginSubmodule(await import(submodulePath))
  }

  const pluginPackage = `@datadog/datadog-ci-plugin-${scope}`

  // 3. Self-contained plugin bundle fallback (published vendored bundles without submodule exports)
  try {
    const bundle = await import(url.pathToFileURL(require.resolve(pluginPackage)).href)
    const submodule = bundle.commands?.[command] ?? bundle.default?.commands?.[command]
    if (submodule) {
      debug('Loading self-contained plugin bundle')

      return submodule as PluginSubModule
    }
  } catch (error) {
    debug('Plugin bundle load failed:', error)
  }

  throw submoduleResolveError
}

export const scopeToPackageName = (scope: string): string => {
  if (scope.match(/^@datadog\/datadog-ci-plugin-[a-z-]+$/)) {
    return scope
  }

  return `@datadog/datadog-ci-plugin-${scope}`
}

const patchModulePaths = (preferredPath?: string) => {
  const workingDirNodeModules = path.join(process.cwd(), 'node_modules')

  process.env['NODE_PATH'] = [process.env['NODE_PATH'], workingDirNodeModules, preferredPath]
    .filter(Boolean)
    .join(path.delimiter)

  ;(Module as unknown as {_initPaths: () => void})._initPaths()
  debug('Module resolution paths set to:', process.env['NODE_PATH'])
}

const isValidScope = (scope: string): boolean => {
  return scopeToPackageName(scope) in peerDependencies
}

const isPluginSubmodule = (submodule: unknown): submodule is PluginSubModule => {
  return (
    typeof submodule === 'object' &&
    !!submodule &&
    'PluginCommand' in submodule &&
    typeof submodule.PluginCommand === 'function'
  )
}

/**
 * @example "1.2.3"
 * @example "file:./artifacts/@datadog-datadog-ci-base-20.tgz"
 */
export const VERSION_OVERRIDE_REGEX = /^(\d+\.\d+\.\d+|file:\.\/[a-zA-Z0-9.\-/@]+)$/

const getPackageToInstall = (scope: string): PackageInfo => {
  const pluginName = scopeToPackageName(scope)
  const pluginVersionOverride = process.env['PLUGIN_INSTALL_VERSION_OVERRIDE']

  if (pluginVersionOverride && !VERSION_OVERRIDE_REGEX.test(pluginVersionOverride)) {
    throw new Error(`Invalid PLUGIN_INSTALL_VERSION_OVERRIDE value: ${pluginVersionOverride}`)
  }

  const pluginVersion = pluginVersionOverride ?? cliVersion

  return {
    name: pluginName,
    version: pluginVersion,
  }
}

const importPlugin = async (scope: string): Promise<PackageInfo> => {
  const packageNameMatch = scope.match(/^@datadog\/datadog-ci-plugin-([a-z-]+)$/)
  const normalizedScope = packageNameMatch?.[1] ?? scope

  const injectedPackageJson = getInjectedPluginPackageJson(normalizedScope)
  if (injectedPackageJson) {
    return injectedPackageJson
  }

  return extractPackageJson(require(`@datadog/datadog-ci-plugin-${normalizedScope}/package.json`))
}

const extractPackageJson = (content: unknown): PackageInfo => {
  if (typeof content !== 'object' || !content) {
    throw new Error('Invalid package.json: not an object')
  }

  if (!('name' in content) || typeof content.name !== 'string') {
    throw new Error('Invalid package.json: missing name')
  }

  if (!('version' in content) || typeof content.version !== 'string') {
    throw new Error('Invalid package.json: missing version')
  }

  const {name, version} = content

  return {
    name,
    version,
  }
}

const packageDescriptor = (name: string, version: string) => `${name}@${version}`

const showPluginNotInstalledMessageBox = (scope: string, command?: string) => {
  const packageName = `@datadog/datadog-ci-plugin-${scope}`

  if (command) {
    messageBox('Plugin not installed 🔌', 'red', [
      `The ${chalk.cyan(`datadog-ci ${scope} ${command}`)} command could not be found.`,
      `To use this command, please install ${chalk.bold.magenta(packageName)} alongside datadog-ci.`,
    ])
  } else {
    messageBox('Plugin not installed 🔌', 'red', [
      `The ${chalk.bold.magenta(packageName)} package could not be found.`,
      `To use the any command in this plugin, please install it alongside datadog-ci.`,
    ])
  }
}

const showPnpPeerDependencyErrorMessageBox = (scope: string) => {
  const packageName = `@datadog/datadog-ci-plugin-${scope}`

  messageBox("Yarn Plug'n'Play (PnP) error 🔌", 'red', [
    `Yarn Plug'n'Play (PnP) detected that ${chalk.bold.magenta(packageName)} was not installed alongside datadog-ci.`,
  ])
}

const showInstallPluginInstructions = (scope: string) => {
  const packageName = `@datadog/datadog-ci-plugin-${scope}`

  console.log(
    [
      '',
      `You can install the plugin using:`,
      `  ${chalk.bold.cyan('datadog-ci plugin install')} ${chalk.magenta(scope)}`,
      `or`,
      `  ${chalk.bold.cyan('datadog-ci plugin install')} ${chalk.magenta(packageName)}`,
      '',
    ].join('\n')
  )
}

const isModuleNotFoundError = (error: unknown): error is NodeJS.ErrnoException => {
  return (
    error instanceof Error &&
    ['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes((error as NodeJS.ErrnoException).code ?? '')
  )
}

// See: https://github.com/yarnpkg/berry/blob/571363e6d64044b85a1f8885491c7f3b84c09f4b/packages/yarnpkg-pnp/sources/loader/internalTools.ts#L15-L23
interface PnpModuleNotFoundError extends NodeJS.ErrnoException {
  pnpCode:
    | 'BUILTIN_NODE_RESOLUTION_FAILED'
    | 'MISSING_DEPENDENCY'
    | 'MISSING_PEER_DEPENDENCY'
    | 'QUALIFIED_PATH_RESOLUTION_FAILED'
    | 'UNDECLARED_DEPENDENCY'
}

const isPnpModuleNotFoundError = (error: unknown): error is PnpModuleNotFoundError => {
  return isModuleNotFoundError(error) && (error as PnpModuleNotFoundError).pnpCode !== undefined
}

const NPX_PATH_REGEX = /\.npm\/_npx\//
const NPX_PATH_WIN_REGEX = /\\npm[-\\]+cache\\_npx\\/

/**
 * Find where NPX just installed the package.
 *
 * https://github.com/geelen/npx-import/blob/8a1e17ca4f88981b11be5090e20871f8704166b8/src/index.ts#L221-L250
 */
export const getTempPath = (stdout: string, isWindows: boolean): string => {
  if (isWindows) {
    const paths = stdout
      .replace(/^PATH=/i, '')
      .replace(/\\r\\n/g, ';')
      .split(';')
    const tempPath = paths.find((p) => NPX_PATH_WIN_REGEX.exec(p))

    if (!tempPath) {
      const list = paths.map((p) => ` - ${p}`).join('\n')
      throw new Error(
        `Failed to find temporary install directory. Looking for paths matching '\\npm-cache\\_npx\\' in:\n${list}`
      )
    }

    return tempPath
  } else {
    const paths = stdout.split(':')
    const tempPath = paths.find((p) => NPX_PATH_REGEX.exec(p))

    if (!tempPath) {
      const list = paths.map((p) => ` - ${p}`).join('\n')
      throw new Error(
        `Failed to find temporary install directory. Looking for paths matching '/.npm/_npx/' in:\n${list}`
      )
    }

    return tempPath
  }
}
