import {writeFile} from 'node:fs/promises'

import chalk from 'chalk'

import {builtinPluginCommands} from '../packages/datadog-ci/shims/plugin-commands.mjs'

import {
  REPO_ROOT,
  assertBundlesParse,
  buildJsAndDts,
  createPluginInjections,
  createOutExtensions,
  createOutputOptions,
  createQuickjsWasmInlining,
  formatBundleSizeMb,
  summarizeBundle,
  writeLegalFiles,
} from './tsdown-shared.mjs'

const packageDir = `${REPO_ROOT}/packages/datadog-ci`
const cliEntryPath = `${packageDir}/src/cli.ts`
const outputPath = `${packageDir}/dist/bundle.js`
const binOutputPath = `${packageDir}/dist/bin.js`

try {
  const bundles = await buildJsAndDts({
    cwd: packageDir,
    entry: {
      bundle: cliEntryPath,
    },
    outDir: `${packageDir}/dist`,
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
      neverBundle: ['cpu-features'],
      onlyBundle: false,
    },
    plugins: [
      ...createPluginInjections({
        pluginCommandsByScope: builtinPluginCommands,
      }),
      createQuickjsWasmInlining(),
    ],
  })

  await writeFile(binOutputPath, "#!/usr/bin/env node\nimport {runCli} from './bundle.js'\nrunCli()\n", {mode: 0o755})

  assertBundlesParse([outputPath, binOutputPath])
  await writeLegalFiles([outputPath], bundles)

  const summary = summarizeBundle(bundles)
  console.log(chalk.bold.green('NPM bundle completed successfully'))
  console.log('Bundled dependencies:', summary.bundledDependencies.length)
  console.log(`Bundle size: ${chalk.bold(formatBundleSizeMb(summary.totalBytes))} MB`)
} catch (error) {
  console.error(chalk.red('NPM bundle failed:'), error)
  process.exit(1)
}
