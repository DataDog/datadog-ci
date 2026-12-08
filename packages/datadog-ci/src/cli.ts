#!/usr/bin/env node

import {realpathSync} from 'node:fs'
import {isSea} from 'node:sea'
import {fileURLToPath} from 'node:url'

import type {CommandContext} from '@datadog/datadog-ci-base'

import {BaseCommand} from '@datadog/datadog-ci-base'
import {commands as commandDeclarations} from '@datadog/datadog-ci-base/cli'
import {CliWithAuthHelp} from '@datadog/datadog-ci-base/helpers/auth'
import {Logger, LogLevel} from '@datadog/datadog-ci-base/helpers/logger'
import {cliVersion, printVersion} from '@datadog/datadog-ci-base/version'
import packageJson from '@datadog/datadog-ci/package.json' with {type: 'json'}
import {Builtins} from 'clipanion'

export * as gitMetadata from '@datadog/datadog-ci-base/commands/git-metadata/library'
export * as utils from '@datadog/datadog-ci-base/helpers/utils'
export {cliVersion, printVersion} from '@datadog/datadog-ci-base/version'

export const BETA_COMMANDS = new Set(['deployment', 'elf-symbols', 'wasm-sourcemaps', 'wasm-symbols'])

const betaCommandsEnabled =
  process.env.DD_BETA_COMMANDS_ENABLED === '1' || process.env.DD_BETA_COMMANDS_ENABLED === 'true'

// Enable sourcemaps to translate stack traces
process.setSourceMapsEnabled(true)

const onError = (err: any) => {
  console.log(err)
  process.exitCode = 1
}

process.on('uncaughtException', onError)
process.on('unhandledRejection', onError)

// Adds an "Authentication" section to each command's detailed `--help`.
const cli = new CliWithAuthHelp<CommandContext>({
  binaryLabel: 'Datadog CI',
  binaryName: 'datadog-ci',
  binaryVersion: cliVersion,
})

cli.register(Builtins.HelpCommand)
cli.register(Builtins.VersionCommand)

Object.entries(commandDeclarations).forEach(([scope, commands]) => {
  if (!betaCommandsEnabled && BETA_COMMANDS.has(scope)) {
    return
  }

  commands.forEach((command) => cli.register(command))
})

const builtinPlugins = Object.keys(packageJson.devDependencies).filter((plugin) =>
  plugin.startsWith('@datadog/datadog-ci-plugin-')
)

// Standalone binaries always run the CLI. Otherwise, only run it when this file is the entry point, not when it's imported.
// `process.argv[1]` can be a symlink (such as `node_modules/.bin/datadog-ci`) or a non-file token (such as `-` for stdin).
const isEntryPoint = () => {
  if (isSea() || 'pkg' in process) {
    return true
  }
  if (!process.argv[1]) {
    return false
  }
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  const context = {
    stderr: process.stderr,
    stdin: process.stdin,
    stdout: process.stdout,
    builtinPlugins,
  }

  let command
  try {
    command = cli.process(process.argv.slice(2), context)
  } catch {
    // Parse error: defer to cli.run below for clipanion's error rendering.
  }

  // Write the banner to stderr so it never corrupts captured stdout (e.g. `VAR=$(datadog-ci ...)`),
  // while mirroring the resolved command's `--log-format` so it stays a JSON line in JSON mode.
  // Builtin commands (e.g. --help) and command line parse errors fall back to text format.
  const jsonOutput = command instanceof BaseCommand ? command.logger.isJsonOutput() : false
  const versionLogger = new Logger((s) => context.stderr.write(s), LogLevel.INFO, {jsonOutput})

  printVersion(versionLogger)

  void cli.runExit(command ?? process.argv.slice(2), context)
}

export {cli}
