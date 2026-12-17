#!/usr/bin/env node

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

// Entries are either a whole scope (`elf-symbols`) or a single command (`deployment mark`).
export const BETA_COMMANDS = new Set([
  'deployment mark',
  'deployment correlate',
  'deployment correlate-image',
  'elf-symbols',
  'wasm-sourcemaps',
  'wasm-symbols',
])

export const isBetaCommand = (command: {paths?: string[][]}): boolean =>
  (command.paths ?? []).some(
    ([scope, subcommand]) => BETA_COMMANDS.has(scope) || BETA_COMMANDS.has(`${scope} ${subcommand}`)
  )

const betaCommandsEnabled =
  process.env.DD_BETA_COMMANDS_ENABLED === '1' || process.env.DD_BETA_COMMANDS_ENABLED === 'true'

// Adds an "Authentication" section to each command's detailed `--help`.
const cli = new CliWithAuthHelp<CommandContext>({
  binaryLabel: 'Datadog CI',
  binaryName: 'datadog-ci',
  binaryVersion: cliVersion,
})

cli.register(Builtins.HelpCommand)
cli.register(Builtins.VersionCommand)

Object.values(commandDeclarations).forEach((commands) => {
  commands
    .filter((command) => betaCommandsEnabled || !isBetaCommand(command))
    .forEach((command) => cli.register(command))
})

const builtinPlugins = Object.keys(packageJson.devDependencies).filter((plugin) =>
  plugin.startsWith('@datadog/datadog-ci-plugin-')
)

const runCli = () => {
  // Enable sourcemaps to translate stack traces
  process.setSourceMapsEnabled(true)

  const onError = (err: any) => {
    console.log(err)
    process.exitCode = 1
  }

  process.on('uncaughtException', onError)
  process.on('unhandledRejection', onError)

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

if (import.meta.main) {
  runCli()
}

export {cli}
