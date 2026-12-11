import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {readFile, writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import path from 'node:path'

import {build} from 'tsdown'

const require = createRequire(import.meta.url)

export const REPO_ROOT = path.resolve(import.meta.dirname, '..')

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Match a package name prefix, for tsdown's `deps.neverBundle`. */
export const toPackagePrefixRegExp = (prefix) => new RegExp(`^${escapeRegExp(prefix)}`)

export const readRootMeta = async () => JSON.parse(await readFile(path.join(REPO_ROOT, 'datadog-ci.meta.json'), 'utf8'))

/**
 * Runtime dependencies a plugin keeps external in every bundle that contains it (`bundle.externalPatterns` in
 * `datadog-ci.meta.json`), such as native bindings that cannot be inlined. The plugin loads them lazily and works
 * without them, for example in the standalone binary.
 */
export const getPluginExternalPatterns = (rootMeta, pluginName) => {
  const patterns = rootMeta.plugins?.[pluginName]?.bundle?.externalPatterns

  return (Array.isArray(patterns) ? patterns : []).map(toPackagePrefixRegExp)
}

/** {@link getPluginExternalPatterns} of every plugin, for bundles that can contain any plugin. */
export const getAllPluginExternalPatterns = (rootMeta) =>
  Object.keys(rootMeta.plugins ?? {}).flatMap((pluginName) => getPluginExternalPatterns(rootMeta, pluginName))

const LICENSE_FILENAMES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'License']

const normalizePath = (filePath) => filePath.replaceAll(path.sep, '/')

const readPackageLicense = async (packageName) => {
  let packageJsonPath
  try {
    packageJsonPath = require.resolve(`${packageName}/package.json`, {paths: [REPO_ROOT]})
  } catch {
    return undefined
  }

  const packageRoot = path.dirname(packageJsonPath)
  for (const filename of LICENSE_FILENAMES) {
    try {
      const content = await readFile(path.join(packageRoot, filename), 'utf8')

      return {
        label: `${packageName}/${filename}`,
        content,
      }
    } catch {
      // Try the next common filename.
    }
  }

  try {
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'))
    if (packageJson.license) {
      return {
        label: `${packageName}/package.json`,
        content: `License: ${packageJson.license}`,
      }
    }
  } catch {
    // Fall back to skipping the package entry.
  }

  return undefined
}

const createVirtualModulesPlugin = (modules) => ({
  name: 'datadog-virtual-modules',
  resolveId: (source) => {
    if (source in modules) {
      // `\0` is the conventional "virtual module" prefix for Rollup-style plugins.
      // It marks this id as in-memory so the bundler doesn't try to resolve it on disk.
      return `\0${source}`
    }
  },
  load: (id) => {
    if (id.startsWith('\0')) {
      return modules[id.slice(1)]
    }
  },
})

const buildInjectedPluginSubmodulesSource = (pluginCommandsByScope) => {
  const scopeEntries = []
  const packageJsonEntries = []
  const libraryEntries = []

  for (const [scope, commands] of Object.entries(pluginCommandsByScope)) {
    const commandEntries = []
    const pluginPackageJson = require(path.join(REPO_ROOT, 'packages', `plugin-${scope}`, 'package.json'))
    for (const command of commands) {
      const commandPath = path.join(REPO_ROOT, 'packages', `plugin-${scope}`, 'src', 'commands', `${command}.ts`)
      // Lazy imports avoid an import cycle: plugin commands import base commands, which import the plugin loader.
      commandEntries.push(`${JSON.stringify(command)}: () => import(${JSON.stringify(normalizePath(commandPath))})`)
    }

    scopeEntries.push(`${JSON.stringify(scope)}: {${commandEntries.join(', ')}}`)
    const libraryPath = path.join(REPO_ROOT, 'packages', `plugin-${scope}`, 'src', 'index.ts')
    if (existsSync(libraryPath)) {
      libraryEntries.push(`${JSON.stringify(scope)}: () => import(${JSON.stringify(normalizePath(libraryPath))})`)
    }
    packageJsonEntries.push(
      `${JSON.stringify(scope)}: {name: ${JSON.stringify(pluginPackageJson.name)}, version: ${JSON.stringify(
        pluginPackageJson.version
      )}}`
    )
  }

  return [
    `export const injectedPluginSubmodules = {${scopeEntries.join(', ')}};`,
    `export const injectedPluginPackageJsons = {${packageJsonEntries.join(', ')}};`,
    `export const injectedPluginLibraries = {${libraryEntries.join(', ')}};`,
  ].join('\n')
}

export const createPluginInjections = ({pluginCommandsByScope}) => {
  const virtualModuleId = 'virtual:datadog-ci-injected-plugin'
  const pluginLoaderPath = normalizePath(path.join(REPO_ROOT, 'packages', 'base', 'dist', 'helpers', 'plugin.js'))

  return [
    createVirtualModulesPlugin({
      [virtualModuleId]: buildInjectedPluginSubmodulesSource(pluginCommandsByScope),
    }),
    {
      name: 'datadog-injected-plugin-loader',
      transform: (code, id) => {
        const normalizedId = normalizePath(id)
        const injectionLine = `import * as __injectedPlugins from "${virtualModuleId}";\nconst __getInjectedPlugins = () => __injectedPlugins;`

        if (normalizedId === pluginLoaderPath) {
          return {code: `${injectionLine}\n${code}`, map: undefined}
        }

        return
      },
    },
  ]
}

// Bundles don't ship `quickjs-wasi`, so pac-proxy-agent's `import.meta.resolve('quickjs-wasi/quickjs.wasm')` throws once a PAC proxy is used.
// Inlining embeds the ~830 KB base64 WASM in the CLI npm/SEA bundles and each plugin's main `dist/bundle.js` (all bundle base).
// Versus 5.27.0 (`@tootallnate/quickjs-emscripten` already embedded its WASM): about +0.37 MB for the npm CLI, +0.2 MB per plugin.
// The unbundled `@datadog/datadog-ci-base` is unaffected: Node resolves the `.wasm` from `node_modules`.
const QUICKJS_WASM_LOADER = "readFile(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')))"

export const createQuickjsWasmInlining = () => ({
  name: 'datadog-inline-quickjs-wasm',
  transform: async (code, id) => {
    const normalizedId = normalizePath(id)
    if (!normalizedId.includes('/node_modules/pac-proxy-agent/') || !code.includes('quickjs-wasi/quickjs.wasm')) {
      return
    }

    if (!code.includes(QUICKJS_WASM_LOADER)) {
      throw new Error(`Unexpected QuickJS WASM loader in ${id}, please update \`createQuickjsWasmInlining()\``)
    }

    const wasmPath = createRequire(id).resolve('quickjs-wasi/quickjs.wasm')
    const wasmBase64 = (await readFile(wasmPath)).toString('base64')

    return {
      code: code.replace(QUICKJS_WASM_LOADER, `Promise.resolve(Buffer.from(${JSON.stringify(wasmBase64)}, 'base64'))`),
      map: undefined,
    }
  },
})

// Rolldown can emit duplicate declarations when deconflicting identifiers, so fail the build if a bundle does not parse.
export const assertBundlesParse = (outputPaths) => {
  for (const outputPath of outputPaths) {
    execFileSync(process.execPath, ['--check', outputPath], {stdio: 'inherit'})
  }
}

// In ESM builds, tsdown emits `.d.ts` files in the same build as `.js` files, so the shared rolldown runtime ends up in its own chunk.
// Building types separately keeps each JavaScript bundle self-contained.
export const buildJsAndDts = async (options) => [
  ...(await build({...options, dts: false})),
  ...(await build({...options, sourcemap: false, dts: {emitDtsOnly: true}})),
]

export const createOutExtensions = (jsExtension) => () => ({js: jsExtension})

export const createOutputOptions = () => ({
  codeSplitting: false,
  comments: {
    legal: false,
  },
})

export const formatBundleSizeMb = (totalBytes) => (totalBytes / 1024 / 1024).toFixed(2)

const getBundledDependencyNames = (bundles) =>
  [...new Set(bundles.flatMap((bundle) => [...bundle.inlinedDeps.keys()]))].sort((a, b) => a.localeCompare(b))

export const writeLegalFiles = async (outputPaths, bundles) => {
  const packageNames = getBundledDependencyNames(bundles)
  const sections = []

  for (const packageName of packageNames) {
    const license = await readPackageLicense(packageName)
    if (!license) {
      continue
    }

    sections.push(`\n${license.label}:\n  /*\n${license.content.trimEnd().replace(/^/gm, '   * ')}\n   */\n`)
  }

  const legalText = `Bundled license information:\n${sections.join('')}`

  await Promise.all(outputPaths.map((outputPath) => writeFile(`${outputPath}.LEGAL.txt`, legalText)))
}

export const summarizeBundle = (bundles) => {
  const totalBytes = bundles
    .flatMap((bundle) => bundle.chunks)
    .reduce((sum, chunk) => sum + ('code' in chunk ? chunk.code.length : String(chunk.source).length), 0)

  return {
    totalBytes,
    bundledDependencies: getBundledDependencyNames(bundles),
  }
}
