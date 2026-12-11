import chalk from 'chalk'
import {build} from 'tsdown'

import {allPluginCommands} from '../packages/datadog-ci/shims/plugin-commands.mjs'

import {
  REPO_ROOT,
  assertBundlesParse,
  createPluginInjections,
  createOutExtensions,
  createOutputOptions,
  createQuickjsWasmInlining,
  formatBundleSizeMb,
  getAllPluginExternalPatterns,
  readRootMeta,
  summarizeBundle,
  writeLegalFiles,
} from './tsdown-shared.mjs'

const {cliVersion} = await import('@datadog/datadog-ci-base/version')

const packageDir = `${REPO_ROOT}/packages/datadog-ci`
// `pkg` runs standalone binaries as CommonJS.
const outputPath = `${packageDir}/dist/bundle.cjs`

try {
  const {bundles} = await build({
    cwd: packageDir,
    entry: {
      bundle: `${packageDir}/src/cli.ts`,
    },
    define: {
      // Standalone binaries are always executed as the CLI entry point (and CJS has no `import.meta.main`).
      'import.meta.main': 'true',
    },
    banner: {
      js: `// STANDALONE_BINARY_VERSION=${cliVersion}`,
    },
    outDir: `${packageDir}/dist`,
    format: ['cjs'],
    target: 'node22',
    platform: 'node',
    clean: false,
    sourcemap: true,
    dts: false,
    outExtensions: createOutExtensions('.cjs'),
    outputOptions: createOutputOptions(),
    deps: {
      alwaysBundle: [/.*/],
      neverBundle: ['cpu-features', ...getAllPluginExternalPatterns(await readRootMeta())],
      onlyBundle: false,
    },
    plugins: [
      ...createPluginInjections({
        pluginCommandsByScope: allPluginCommands,
      }),
      createQuickjsWasmInlining(),
    ],
  })

  assertBundlesParse([outputPath])
  await writeLegalFiles([outputPath], bundles)

  const summary = summarizeBundle(bundles)
  console.log(chalk.bold.green('Build completed successfully'))
  console.log('Bundled dependencies:', summary.bundledDependencies.length)
  console.log(`Bundle size: ${chalk.bold(formatBundleSizeMb(summary.totalBytes))} MB`)
} catch (error) {
  console.error(chalk.red('Build failed:'), error)
  process.exit(1)
}
