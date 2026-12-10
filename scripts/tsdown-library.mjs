import {readFile, rm} from 'node:fs/promises'
import path from 'node:path'

import chalk from 'chalk'

import {buildJsAndDts, createOutExtensions} from './tsdown-shared.mjs'

const packageDir = process.cwd()
const outDir = path.join(packageDir, 'dist')
const packageJson = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'))
const escapedName = packageJson.name.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')

try {
  await rm(outDir, {recursive: true, force: true})

  await buildJsAndDts({
    cwd: packageDir,
    entry: ['src/**/*.ts', '!src/**/__tests__/**', '!src/**/*.test.ts'],
    outDir,
    format: ['esm'],
    target: 'node22',
    platform: 'node',
    unbundle: true,
    clean: false,
    sourcemap: true,
    outExtensions: createOutExtensions('.js'),
    deps: {
      skipNodeModulesBundle: true,
      // Keep package self-imports (such as `@datadog/datadog-ci-base/...`) external so they resolve via `exports` instead of duplicating files in `dist/`.
      neverBundle: [new RegExp(`^${escapedName}(?:/|$)`)],
    },
  })
} catch (error) {
  console.error(chalk.red(`Library build failed for ${packageJson.name}:`), error)
  process.exit(1)
}
