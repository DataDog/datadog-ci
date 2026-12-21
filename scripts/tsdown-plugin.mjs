import {access, mkdir, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import path from 'node:path'

import chalk from 'chalk'
// eslint-disable-next-line no-restricted-imports
import {glob} from 'glob'

import {
  REPO_ROOT,
  assertBundlesParse,
  buildJsAndDts,
  createOutExtensions,
  createOutputOptions,
  createQuickjsWasmInlining,
  formatBundleSizeMb,
  getPluginExternalPatterns,
  summarizeBundle,
  toPackagePrefixRegExp,
  writeLegalFiles,
} from './tsdown-shared.mjs'

const packageDir = process.cwd()
const packageJson = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'))
const pluginName = packageJson.name
const typesEntrypoint = packageJson.types ?? packageJson.typings
const rootMetaPath = path.join(REPO_ROOT, 'datadog-ci.meta.json')
const rootMeta = JSON.parse(await readFile(rootMetaPath, 'utf8'))
const bundleConfig = rootMeta.plugins?.[pluginName]?.bundle ?? {}
const extraBundlePatterns = Array.isArray(bundleConfig.extraBundlePatterns) ? bundleConfig.extraBundlePatterns : []
const extraBundleExternalPatterns = Array.isArray(bundleConfig.extraBundleExternalPatterns)
  ? bundleConfig.extraBundleExternalPatterns
  : []
const srcDir = path.join(packageDir, 'src')

const srcCommandsDir = path.join(packageDir, 'src', 'commands')

const commandFiles = (await readdir(srcCommandsDir)).filter(
  (fileName) => fileName.endsWith('.ts') && !fileName.endsWith('.d.ts')
)
const commands = commandFiles.map((fileName) => fileName.slice(0, -'.ts'.length))

// e.g. `src/functions/*.ts`
const extraBundleEntries = (
  await Promise.all(
    extraBundlePatterns.map(async (pattern) => {
      const filePaths = await glob(pattern, {cwd: packageDir, nodir: true})

      return filePaths
        .filter((filePath) => filePath.endsWith('.ts') && !filePath.endsWith('.d.ts'))
        .sort()
        .map((filePath) => {
          const normalizedFilePath = path.normalize(filePath)
          const sourcePath = path.join(packageDir, normalizedFilePath)
          const relativeToSrc = path.relative(srcDir, sourcePath)

          if (relativeToSrc.startsWith('..')) {
            throw new Error(
              `extraBundlePatterns entry ${JSON.stringify(pattern)} must match files under src/, got ${JSON.stringify(filePath)}`
            )
          }

          return {
            sourcePath,
            outputName: relativeToSrc.slice(0, -'.ts'.length).replaceAll(path.sep, '/'),
          }
        })
    })
  )
).flat()

console.log(`Bundling ${chalk.bold(pluginName)} with commands: ${commands.join(', ')}`)

// Not all plugins have an `index.ts` file for library exports.
let hasIndex = false
try {
  await access(path.join(packageDir, 'src', 'index.ts'))
  hasIndex = true
} catch {
  hasIndex = false
}

const temporaryEntryPath = path.join(packageDir, 'src', '__bundle-entry.ts')
const commandWrapperPaths = commands.map((command) => path.join(packageDir, 'dist', 'commands', `${command}.js`))
const toCommandImportName = (command) => `command_${command.replaceAll(/[^a-zA-Z0-9_$]+/g, '_')}`
const virtualEntryLines = [
  ...(hasIndex ? [`export * from './index'`] : []),

  ...commands.map((command) => {
    const commandImportName = toCommandImportName(command)

    return `import {PluginCommand as ${commandImportName}} from ${JSON.stringify(`./commands/${command}`)}`
  }),
  '',
  `export const commands = {`,
  ...commands.map((command) => `  ${JSON.stringify(command)}: {PluginCommand: ${toCommandImportName(command)}},`),
  `}`,
]

try {
  await mkdir(path.join(packageDir, 'dist/commands'), {recursive: true})
  await writeFile(temporaryEntryPath, virtualEntryLines.join('\n'))

  const buildOptions = {
    cwd: packageDir,
    outDir: path.join(packageDir, 'dist'),
    format: ['esm'],
    // Bundled CommonJS dependencies use `__dirname` and `__filename`.
    shims: true,
    target: 'node22',
    platform: 'node',
    clean: false,
    sourcemap: true,
    outExtensions: createOutExtensions('.js'),
    outputOptions: createOutputOptions(),
    deps: {
      alwaysBundle: [/.*/],
      neverBundle: ['cpu-features', ...getPluginExternalPatterns(rootMeta, pluginName)],
      onlyBundle: false,
    },
    plugins: [createQuickjsWasmInlining()],
  }

  const {bundles: mainBundles} = await buildJsAndDts({
    ...buildOptions,
    entry: {
      bundle: temporaryEntryPath,
    },
  })

  const extraBuildDeps =
    extraBundleExternalPatterns.length > 0
      ? {
          ...buildOptions.deps,
          neverBundle: [
            ...buildOptions.deps.neverBundle,
            ...extraBundleExternalPatterns.map(toPackagePrefixRegExp),
          ],
        }
      : buildOptions.deps

  const extraBundles = []
  for (const {outputName, sourcePath} of extraBundleEntries) {
    const {bundles: entryBundles} = await buildJsAndDts({
      ...buildOptions,
      deps: extraBuildDeps,
      outputOptions: createOutputOptions(),
      entry: {
        [outputName]: sourcePath,
      },
    })
    extraBundles.push(...entryBundles)
  }

  const outputPaths = [path.join(packageDir, 'dist', 'bundle.js')]
  outputPaths.push(...extraBundleEntries.map(({outputName}) => path.join(packageDir, 'dist', `${outputName}.js`)))

  await Promise.all(
    commandWrapperPaths.map((commandWrapperPath, index) =>
      writeFile(
        commandWrapperPath,
        `import {commands} from "../bundle.js"\nexport const {PluginCommand} = commands[${JSON.stringify(commands[index])}]\n`
      )
    )
  )

  assertBundlesParse(outputPaths)
  await writeLegalFiles([outputPaths[0]], mainBundles)
  if (outputPaths.length > 1) {
    await writeLegalFiles(outputPaths.slice(1), extraBundles)
  }
  const bundles = [...mainBundles, ...extraBundles]
  const emittedArtifacts = new Set(
    bundles.flatMap((bundle) =>
      bundle.chunks
        .map((chunk) => path.join(chunk.outDir, chunk.fileName))
        .filter(
          (filePath) => filePath.endsWith('.js') || filePath.endsWith('.js.map') || filePath.endsWith('.js.LEGAL.txt')
        )
    )
  )
  emittedArtifacts.add(path.join(packageDir, 'dist', 'bundle.js.LEGAL.txt'))
  commandWrapperPaths.forEach((commandWrapperPath) => emittedArtifacts.add(commandWrapperPath))
  for (const outputPath of outputPaths.slice(1)) {
    emittedArtifacts.add(`${outputPath}.LEGAL.txt`)
  }
  if (typeof typesEntrypoint === 'string') {
    emittedArtifacts.add(path.resolve(packageDir, typesEntrypoint))
  }

  const summary = summarizeBundle(bundles)
  console.log(chalk.bold.green(`  ${pluginName} bundle(s) completed successfully`))
  console.log(`  Bundled dependencies: ${summary.bundledDependencies.length}`)
  console.log(`  Bundle size: ${formatBundleSizeMb(summary.totalBytes)} MB`)
} catch (error) {
  console.error(chalk.red(`Failed to bundle ${pluginName}:`), error)
  process.exitCode = 1
} finally {
  await rm(temporaryEntryPath, {force: true})
}
