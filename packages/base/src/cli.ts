/* eslint-disable eslint-js/quote-props */
// DO NOT EDIT MANUALLY. Update the source of truth in `bin/lint-packages.ts` instead.

import type {RecordWithKebabCaseKeys} from '@datadog/datadog-ci-base/helpers/types'

import {commands as aasCommands} from './commands/aas/cli'
import {commands as authCommands} from './commands/auth/cli'
import {commands as ciEnvCommands} from './commands/ci-env/cli'
import {commands as cloudRunCommands} from './commands/cloud-run/cli'
import {commands as containerAppCommands} from './commands/container-app/cli'
import {commands as coverageCommands} from './commands/coverage/cli'
import {commands as deploymentCommands} from './commands/deployment/cli'
import {commands as doraCommands} from './commands/dora/cli'
import {commands as dsymsCommands} from './commands/dsyms/cli'
import {commands as ecsFargateCommands} from './commands/ecs-fargate/cli'
import {commands as elfSymbolsCommands} from './commands/elf-symbols/cli'
import {commands as flutterSymbolsCommands} from './commands/flutter-symbols/cli'
import {commands as gateCommands} from './commands/gate/cli'
import {commands as gitMetadataCommands} from './commands/git-metadata/cli'
import {commands as junitCommands} from './commands/junit/cli'
import {commands as jvmMappingsCommands} from './commands/jvm-mappings/cli'
import {commands as lambdaCommands} from './commands/lambda/cli'
import {commands as measureCommands} from './commands/measure/cli'
import {commands as ndkSymbolsCommands} from './commands/ndk-symbols/cli'
import {commands as peSymbolsCommands} from './commands/pe-symbols/cli'
import {commands as pluginCommands} from './commands/plugin/cli'
import {commands as ppdbSymbolsCommands} from './commands/ppdb-symbols/cli'
import {commands as reactNativeCommands} from './commands/react-native/cli'
import {commands as sarifCommands} from './commands/sarif/cli'
import {commands as sbomCommands} from './commands/sbom/cli'
import {commands as sourcemapsCommands} from './commands/sourcemaps/cli'
import {commands as spanCommands} from './commands/span/cli'
import {commands as stepfunctionsCommands} from './commands/stepfunctions/cli'
import {commands as syntheticsCommands} from './commands/synthetics/cli'
import {commands as tagCommands} from './commands/tag/cli'
import {commands as terraformCommands} from './commands/terraform/cli'
import {commands as traceCommands} from './commands/trace/cli'
import {commands as unitySymbolsCommands} from './commands/unity-symbols/cli'
import {commands as versionCommands} from './commands/version/cli'
import {commands as wasmSourcemapsCommands} from './commands/wasm-sourcemaps/cli'
import {commands as wasmSymbolsCommands} from './commands/wasm-symbols/cli'

// DO NOT EDIT MANUALLY. Update the source of truth in `bin/lint-packages.ts` instead.

// prettier-ignore
export const commands = {
  'aas': aasCommands,
  'auth': authCommands,
  'ci-env': ciEnvCommands,
  'cloud-run': cloudRunCommands,
  'container-app': containerAppCommands,
  'coverage': coverageCommands,
  'deployment': deploymentCommands,
  'dora': doraCommands,
  'dsyms': dsymsCommands,
  'ecs-fargate': ecsFargateCommands,
  'elf-symbols': elfSymbolsCommands,
  'flutter-symbols': flutterSymbolsCommands,
  'gate': gateCommands,
  'git-metadata': gitMetadataCommands,
  'junit': junitCommands,
  'jvm-mappings': jvmMappingsCommands,
  'lambda': lambdaCommands,
  'measure': measureCommands,
  'ndk-symbols': ndkSymbolsCommands,
  'pe-symbols': peSymbolsCommands,
  'plugin': pluginCommands,
  'ppdb-symbols': ppdbSymbolsCommands,
  'react-native': reactNativeCommands,
  'sarif': sarifCommands,
  'sbom': sbomCommands,
  'sourcemaps': sourcemapsCommands,
  'span': spanCommands,
  'stepfunctions': stepfunctionsCommands,
  'synthetics': syntheticsCommands,
  'tag': tagCommands,
  'terraform': terraformCommands,
  'trace': traceCommands,
  'unity-symbols': unitySymbolsCommands,
  'version': versionCommands,
  'wasm-sourcemaps': wasmSourcemapsCommands,
  'wasm-symbols': wasmSymbolsCommands,
} satisfies RecordWithKebabCaseKeys

// DO NOT EDIT MANUALLY. Update the source of truth in `bin/lint-packages.ts` instead.

/**
 * Some command scopes do not have a plugin package, and their logic is entirely included in `@datadog/datadog-ci-base`.
 */
export const noPluginExceptions: Set<string> = new Set([
  'ci-env',
  'dsyms',
  'elf-symbols',
  'flutter-symbols',
  'git-metadata',
  'jvm-mappings',
  'measure',
  'ndk-symbols',
  'pe-symbols',
  'plugin',
  'ppdb-symbols',
  'react-native',
  'sourcemaps',
  'span',
  'tag',
  'trace',
  'unity-symbols',
  'version',
  'wasm-sourcemaps',
  'wasm-symbols',
]) satisfies Set<keyof typeof commands>
