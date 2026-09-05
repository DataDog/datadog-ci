import {execSync} from 'child_process'
import fs from 'fs'
// eslint-disable-next-line no-restricted-imports
import path from 'path'

import chalk from 'chalk'
import {diff} from 'jest-diff'

import {DATADOG_ROUTE_PATHS} from '../packages/base/src/helpers/request/datadog-route'
import {DATADOG_ROUTE_PATHS as CI_VISIBILITY_ROUTES} from '../packages/ci-visibility/src/request/datadog-route'

/**
 * Source of truth for command scopes without plugins: this should be updated manually.
 */
const noPluginExceptions = new Set([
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
])

/**
 * Source of truth for scope-less commands: this should be updated manually.
 */
const scopeLessCommandExceptions = new Set([
  // `datadog-ci tag ...`
  'tag',
  // `datadog-ci measure ...`
  'measure',
  // `datadog-ci trace ...`
  'trace',
  // `datadog-ci trace span ...`
  'span',
  // `datadog-ci version`
  'version',
])

/**
 * Scopes with an associated GitHub Action that doesn't pin the version of `@datadog/datadog-ci`.
 *
 * See https://datadoghq.atlassian.net/wiki/x/awnBVgE
 */
const scopesWithUnpinnedDatadogCiInGithubAction = {
  // `datadog-ci-version` input defaulting to `latest`
  coverage: 'https://github.com/DataDog/coverage-upload-github-action',
  junit: 'https://github.com/DataDog/junit-upload-github-action',
  // Pins the major version
  sarif: 'https://github.com/DataDog/datadog-static-analyzer-github-action',
  sbom: 'https://github.com/DataDog/datadog-static-analyzer-github-action',
}

type Package = {
  folder: string
  packageJson: {
    name: string
    version: string
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
    peerDependencies: Record<string, string>
    datadogCi?: {
      officialContainer?: boolean
      standalone?: boolean
    }
  }
}

type CommandScope = {
  scope: string
  commands: string[]
}

type PluginPackage = Package & CommandScope

const fix = process.argv.includes('--fix')

const camelCase = (str: string) => str.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())

const upperCamelCase = (str: string) => {
  const camel = camelCase(str)

  return camel.charAt(0).toUpperCase() + camel.slice(1)
}

const exec = (cmd: string) => {
  console.log(chalk.bold.blue(`\nRunning ${cmd}...`))
  execSync(cmd, {stdio: 'inherit'})
}

const loadPackage = (folderName: string): Package => {
  const folder = path.join('packages', folderName)
  const packageJson = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'))

  return {
    folder,
    packageJson: {
      name: packageJson.name as string,
      version: packageJson.version as string,
      dependencies: (packageJson.dependencies ?? {}) as Record<string, string>,
      devDependencies: (packageJson.devDependencies ?? {}) as Record<string, string>,
      peerDependencies: (packageJson.peerDependencies ?? {}) as Record<string, string>,
      datadogCi: packageJson.datadogCi,
    },
  }
}

const findCommands = (folder: string, scope: string): string[] => {
  if (noPluginExceptions.has(scope)) {
    return fs
      .readdirSync(folder) // `packages/base/src/commands/<scope>`
      .reduce<string[]>((acc, file) => {
        if (!file.endsWith('.ts')) {
          return acc
        }

        const content = fs.readFileSync(path.join(folder, file), 'utf8')
        if (!content.match(/export class \w+ extends (BaseCommand|CustomSpanCommand)/)) {
          return acc
        }

        return [...acc, file.replace('.ts', '')]
      }, [])
  }

  try {
    return fs
      .readdirSync(path.join(folder, 'src/commands')) // `packages/plugin-<scope>/src/commands`
      .reduce<string[]>((acc, file) => (file.endsWith('.ts') ? [...acc, file.replace('.ts', '')] : acc), [])
  } catch (e) {
    if (e instanceof Error && e.message.includes('no such file or directory')) {
      const alternateFile = path.join('packages/base/src/commands', scope, 'cli.ts')
      console.log(chalk.yellow(`Could not find commands in ${chalk.bold(folder)}. A migration may be in progress...`))
      console.log(chalk.yellow(`Trying to read imports in ${chalk.bold(alternateFile)} instead.\n`))

      const content = fs.readFileSync(alternateFile, 'utf8')

      return [...content.matchAll(/import \{\w+Command\} from '.\/(?<command>\w+)'/g)].reduce(
        (acc, result) => (result.groups?.command ? [...acc, result.groups.command] : acc),
        [] as string[]
      )
    }
    throw e
  }
}

const formatCodeownersFile = () => {
  const file = '.github/CODEOWNERS'
  const originalContent = fs.readFileSync(file, 'utf8')

  const lines = originalContent.split('\n')
  const formattedLines: string[] = []

  let currentBlockPadding: number | undefined
  for (const line of lines) {
    const match = line.match(/^(?<pattern>[\w/.*-]+?)(?<spacing>[ ]{1,})(?<owners>[@\w/ -]+)/d)
    if (!match || !match.indices?.groups) {
      currentBlockPadding = undefined
      formattedLines.push(line)
      continue
    }

    const {pattern, owners} = match.groups ?? {}
    const ownersStart = match.indices.groups.owners[0]

    if (currentBlockPadding === undefined) {
      currentBlockPadding = ownersStart
    }

    formattedLines.push(`${pattern.padEnd(currentBlockPadding)}${owners}`)
  }

  const newContent = formattedLines.join('\n')

  return makeApplyChanges(file, originalContent, newContent)
}

const formatBasePackageCliFile = () => {
  const file = `packages/base/src/cli.ts`
  const originalContent = fs.readFileSync(file, 'utf8')

  const imports = [
    ...pluginPackages.map((p) => ({
      importName: `${camelCase(p.scope)}Commands`,
      importPath: `./commands/${p.scope}/cli`,
      scope: p.scope,
    })),
    ...Array.from(noPluginExceptions).map((exceptionScope) => ({
      importName: `${camelCase(exceptionScope)}Commands`,
      importPath: `./commands/${exceptionScope}/cli`,
      scope: exceptionScope,
    })),
  ].sort((a, b) => a.importPath.localeCompare(b.importPath))

  const newContent = `/* eslint-disable eslint-js/quote-props */
// DO NOT EDIT MANUALLY. Update the source of truth in \`bin/lint-packages.ts\` instead.

import type {RecordWithKebabCaseKeys} from '@datadog/datadog-ci-base/helpers/types'

${imports.map((p) => `import {commands as ${p.importName}} from '${p.importPath}'`).join('\n')}

// DO NOT EDIT MANUALLY. Update the source of truth in \`bin/lint-packages.ts\` instead.

// prettier-ignore
export const commands = {
${imports.map((p) => `  '${p.scope}': ${p.importName},`).join('\n')}
} satisfies RecordWithKebabCaseKeys

// DO NOT EDIT MANUALLY. Update the source of truth in \`bin/lint-packages.ts\` instead.

/**
 * Some command scopes do not have a plugin package, and their logic is entirely included in \`@datadog/datadog-ci-base\`.
 */
export const noPluginExceptions: Set<string> = new Set([
${Array.from(noPluginExceptions)
  .map((e) => `  '${e}',`)
  .join('\n')}
]) satisfies Set<keyof typeof commands>
`

  return makeApplyChanges(file, originalContent, newContent)
}

const formatBasePackageScopeCliFile = ({scope, commands}: CommandScope) => {
  const file = `packages/base/src/commands/${scope}/cli.ts`
  const originalContent = fs.readFileSync(file, 'utf8')

  const imports = commands
    .map((command) => ({
      importName: scopeLessCommandExceptions.has(scope)
        ? `${upperCamelCase(command)}Command`
        : `${upperCamelCase(scope)}${upperCamelCase(command)}Command`,
      importPath: `./${command}`,
    }))
    .sort((a, b) => a.importPath.localeCompare(b.importPath))

  const newContent = `${imports.map((i) => `import {${i.importName}} from '${i.importPath}'`).join('\n')}

// prettier-ignore
export const commands = [
${imports.map((i) => `  ${i.importName},`).join('\n')}
]
`

  return makeApplyChanges(file, originalContent, newContent)
}

const datadogCiPackage = loadPackage('datadog-ci')
const basePackage = loadPackage('base')
const ciVisibilityPackage = loadPackage('ci-visibility')

// The source of truth is the filesystem and `noPluginExceptions`
const pluginPackages = fs
  .readdirSync('packages')
  .filter((dir) => dir.startsWith('plugin-'))
  .map((dir) => {
    let loadedPackage: Package
    try {
      loadedPackage = loadPackage(dir)
    } catch {
      console.log(chalk.yellow(`Could not load ${chalk.bold(dir)} package. Skipping it...\n`))

      return undefined
    }

    const {folder, packageJson} = loadedPackage
    const scope = dir.replace('plugin-', '')

    try {
      const commands = findCommands(folder, scope)

      return {
        folder,
        packageJson,
        scope,
        commands,
      }
    } catch {
      console.log(chalk.bold.red(`Invalid state for ${folder}.`))
      console.log(
        `Did you recently run ${chalk.bold(`yarn plugin:create ${scope}`)}? Please complete the structure of the plugin before merging your PR.`
      )
      process.exit(1)
    }
  })
  .filter((p): p is PluginPackage => p !== undefined)

const builtinPlugins = pluginPackages.filter((p) => p.packageJson.name in datadogCiPackage.packageJson.devDependencies)
const installablePlugins = pluginPackages.filter(
  (p) => !(p.packageJson.name in datadogCiPackage.packageJson.devDependencies)
)
const containerPlugins = installablePlugins.filter((p) => p.packageJson.datadogCi?.officialContainer !== false)
const standalonePlugins = pluginPackages.filter((p) => p.packageJson.datadogCi?.standalone !== false)

const exceptionScopes: CommandScope[] = [...noPluginExceptions].map((scope) => ({
  scope,
  commands: findCommands(path.join('packages/base/src/commands', scope), scope),
}))

type ApplyChanges = () => 0 | 1
type Replacer = (strings: TemplateStringsArray, replacement: string) => ApplyChanges

// XXX: `RegExp.escape()` is only available in Node.js 24
const escapeRegex = (part: string) => part.replace(/[-[\]/{}()*+?.\\^$|]/g, '\\$&')

const offsetAtIndex = (s: string, index: number) => {
  const upToIndex = s.slice(0, index)
  const lastNewLine = upToIndex.lastIndexOf('\n')
  const lineSubstring = upToIndex.slice(lastNewLine + 1)

  return lineSubstring.length - lineSubstring.trimStart().length
}

const indentString = (s: string, indent: number) => {
  return s.replace(/\n/g, '\n' + ' '.repeat(indent))
}

const success = (message: string): 0 => {
  console.log(chalk.green(message))

  return 0
}

const error = (message: string): 1 => {
  console.log(chalk.red(message))

  return 1
}

const makeApplyChanges = (
  file: string,
  originalContent: string,
  newContent: string,
  warnings?: string[]
): ApplyChanges => {
  const delta = diff(originalContent, newContent, {
    aColor: chalk.red,
    bColor: chalk.green,
    contextLines: 1,
    expand: false,
    omitAnnotationLines: true,
  })

  const applyChanges = (): 0 | 1 => {
    if (warnings) {
      console.warn(chalk.yellow(warnings.join('\n')))
    }

    if (!delta || delta.includes('no visual difference')) {
      return success(`${chalk.bold(file)} is up to date\n`)
    }

    console.log(`${chalk.bold(file)} should be updated:\n${delta}\n`)

    if (fix) {
      fs.writeFileSync(file, newContent)

      return success(`Updated ${chalk.bold(file)}\n`)
    } else {
      return error(`Run with ${chalk.bold('--fix')} to apply changes to ${chalk.bold(file)}\n`)
    }
  }

  return applyChanges
}

const matchAndReplace = (file: string): Replacer => {
  return (strings: TemplateStringsArray, replacement: string): ApplyChanges => {
    const warnings: string[] = []
    const originalContent = fs.readFileSync(file, 'utf8')

    // Remove leading and trailing newlines
    const before = strings[0][0] === '\n' ? strings[0].slice(1) : strings[0]
    const after = strings[1].at(-1) === '\n' ? strings[1].slice(0, -1) : strings[1]

    const beforeMatch = originalContent.match(escapeRegex(before))
    if (!beforeMatch?.index) {
      return () => error(`Could not match given before text in ${chalk.bold(file)}\n`)
    }

    const middleStart = beforeMatch.index + beforeMatch[0].length
    const middleAndAfter = originalContent.slice(middleStart)
    const afterMatch = middleAndAfter.match(escapeRegex(after))
    if (!afterMatch?.index) {
      warnings.push(
        `Could not match after text in ${chalk.bold(file)}\nWill add the middle text instead of replacing it.\n`
      )
    }

    const newContent =
      originalContent.slice(0, middleStart) + // < middle
      indentString(replacement, offsetAtIndex(originalContent, middleStart)) + // = middle
      (afterMatch?.index // > middle
        ? middleAndAfter.slice(afterMatch.index)
        : originalContent.slice(originalContent.indexOf(after)))

    return makeApplyChanges(file, originalContent, newContent, warnings)
  }
}

const replaceWholeFile = (file: string, newContent: string): ApplyChanges => {
  return () => {
    const originalContent = fs.readFileSync(file, 'utf8')

    if (originalContent === newContent) {
      return success(`${chalk.bold(file)} is up to date\n`)
    }

    const delta = diff(originalContent, newContent, {expand: false, aAnnotation: 'current', bAnnotation: 'expected'})

    if (!delta || delta.includes('no visual difference')) {
      return success(`${chalk.bold(file)} is up to date\n`)
    }

    console.log(`${chalk.bold(file)} should be updated:\n${delta}\n`)

    if (fix) {
      fs.writeFileSync(file, newContent)

      return success(`Updated ${chalk.bold(file)}\n`)
    } else {
      return error(`Run with ${chalk.bold('--fix')} to apply changes to ${chalk.bold(file)}\n`)
    }
  }
}

// Use "Fold All Regions" command in VSCode to collapse all regions

// #region ================================ REPLACERS ================================
const TO_APPLY: ApplyChanges[] = []

// #region - Format file: .github/workflows/ci.yml
const resolutions = builtinPlugins
  .map((p) => p.packageJson.name)
  .map((name) => `    "${name}": "file:./artifacts/${name.replace('/', '-')}-\${{ matrix.version }}.tgz"`)
  .join(',\n')

const dependencies = ['@datadog/datadog-ci', ...installablePlugins.map((p) => p.packageJson.name)]
  .map((name) => `    "${name}": "./artifacts/${name.replace('/', '-')}-\${{ matrix.version }}.tgz"`)
  .join(',\n')

const e2eTestDependencies = [
  '"@types/jest": "29.5.14"',
  '"jest": "29.6.2"',
  '"ts-jest": "29.1.1"',
  '"typescript": "5.1.6"',
  '"@datadog/datadog-api-client": "^1.0.0"',
]
  .map((dep) => `    ${dep}`)
  .join(',\n')

const e2eProjectPackageJson = `{
  "name": "datadog-ci-e2e-tests",
  "resolutions": {
${resolutions}
  },
  "dependencies": {
${dependencies},
${e2eTestDependencies}
  }
}`

const AUTO_INSTALL_NODE_VERSION = 26

const npxArguments = ['@datadog/datadog-ci', ...builtinPlugins.map((p) => p.packageJson.name)]
  .map((name) => `-p ./artifacts/${name.replace('/', '-')}-${AUTO_INSTALL_NODE_VERSION}.tgz \\`)
  .join('\n')

// No matrix version for auto-install e2e tests.
const autoInstallBuiltinPluginOverrides = builtinPlugins
  .map((p) => p.packageJson.name)
  .map((name) => `    "${name}": "file:./artifacts/${name.replace('/', '-')}-${AUTO_INSTALL_NODE_VERSION}.tgz"`)
  .join(',\n')

// No plugins installed. Only the built-in plugins are overridden.
const npmTestProjectPackageJson = `{
  "name": "datadog-ci-plugin-auto-install-npm",
  "overrides": {
${autoInstallBuiltinPluginOverrides}
  },
  "dependencies": {
    "@datadog/datadog-ci": "file:./artifacts/@datadog-datadog-ci-${AUTO_INSTALL_NODE_VERSION}.tgz"
  }
}`

// No plugins installed. Only the built-in plugins are overridden.
const yarnTestProjectPackageJson = `{
  "name": "datadog-ci-plugin-auto-install-yarn",
  "resolutions": {
${autoInstallBuiltinPluginOverrides}
  },
  "dependencies": {
    "@datadog/datadog-ci": "file:./artifacts/@datadog-datadog-ci-${AUTO_INSTALL_NODE_VERSION}.tgz"
  }
}`

TO_APPLY.push(matchAndReplace('.github/workflows/ci.yml')`
      - name: Create e2e project
        run: |
          echo '${e2eProjectPackageJson}' > package.json
`)

TO_APPLY.push(matchAndReplace('.github/workflows/ci.yml')`
      - name: Create e2e project (Windows)
        run: |
          echo '${e2eProjectPackageJson}' > package.json
`)

TO_APPLY.push(matchAndReplace('.github/workflows/ci.yml')`
      - name: Run AAS command with auto-install (NPX)
        run: |
          output=$(npx \\
              ${npxArguments}
              datadog-ci aas instrument || true
          )
`)

TO_APPLY.push(matchAndReplace('.github/workflows/ci.yml')`
      - name: Create test project (NPM)
        run: |
          echo '${npmTestProjectPackageJson}' > package.json
`)

TO_APPLY.push(matchAndReplace('.github/workflows/ci.yml')`
      - name: Create test project (Yarn)
        run: |
          echo '${yarnTestProjectPackageJson}' > package.json
`)
// #endregion

// #region - Format file: packages/base/package.json
TO_APPLY.push(matchAndReplace('packages/base/package.json')`
  "peerDependencies": {
    ${pluginPackages.map((p) => `"${p.packageJson.name}": "workspace:*"`).join(',\n')}
  }
`)

TO_APPLY.push(matchAndReplace('packages/base/package.json')`
  "peerDependenciesMeta": {
    ${pluginPackages.map((p) => `"${p.packageJson.name}": {\n  "optional": true\n}`).join(',\n')}
  }
`)
// #endregion

// #region - Format files: packages/base/src/cli.ts and packages/base/src/commands/<scope>/cli.ts
TO_APPLY.push(formatBasePackageCliFile())

TO_APPLY.push(...exceptionScopes.concat(pluginPackages).map(formatBasePackageScopeCliFile))
// #endregion

// #region - Format file: tsconfig.json
TO_APPLY.push(matchAndReplace('tsconfig.json')`
  "references": [
    {"path": "./packages/base"},
    {"path": "./packages/datadog-ci"},
    {"path": "./packages/ci-visibility"},
    ${pluginPackages.map((p) => `{"path": "./packages/plugin-${p.scope}"}`).join(',\n')}
  ],
`)
// #endregion

// #region - Format file: packages/datadog-ci/tsconfig.json
TO_APPLY.push(matchAndReplace('packages/datadog-ci/tsconfig.json')`
  "references": [
    {"path": "../base"},
    ${builtinPlugins.map((p) => `{"path": "../plugin-${p.scope}"}`).join(',\n')}
  ]
`)
// #endregion

// #region - Format file: packages/datadog-ci/shims/plugin-commands.mjs
const formatCommandList = (plugin: PluginPackage) => {
  return `  '${plugin.scope}': [${plugin.commands.map((command) => `'${command}'`).join(', ')}],`
}

TO_APPLY.push(
  replaceWholeFile(
    'packages/datadog-ci/shims/plugin-commands.mjs',
    `/* eslint-disable eslint-js/quote-props */
export const builtinPluginCommands = {
${builtinPlugins.map(formatCommandList).join('\n')}
}

export const allPluginCommands = {
${standalonePlugins.map(formatCommandList).join('\n')}
}
`
  )
)
// #endregion

// #region - Format file: container/Dockerfile
TO_APPLY.push(matchAndReplace('container/Dockerfile')`
RUN npm install -g @datadog/datadog-ci@$VERSION \\
    ${containerPlugins.map((p) => `@datadog/datadog-ci-plugin-${p.scope}@$VERSION \\`).join('\n')}
    && echo -e "Installed packages:\\n$(npm list -g | grep -o '@datadog/.*')"
`)
// #endregion

console.log(chalk.bold.blue('Linting files...\n'))

TO_APPLY.push(formatCodeownersFile())

const sum = TO_APPLY.map((apply) => apply()).reduce<number>((acc, result) => acc + result, 0)
if (sum > 0) {
  console.error(
    chalk.red(`Found ${chalk.bold(sum)} errors. Run ${chalk.bold('yarn lint:packages --fix')} to fix them.`)
  )
  process.exit(1)
}
// #endregion

// #region ================================ OTHER CHECKS ================================
console.log(chalk.bold.blue('Running other checks...\n'))

// #region - The standalone SDK only uses routes registered in the base catalogue
const registeredRoutes = new Set<string>(DATADOG_ROUTE_PATHS)
for (const route of CI_VISIBILITY_ROUTES) {
  if (!registeredRoutes.has(route)) {
    error(`CI Visibility route ${route} is missing from the base route catalogue`)
    process.exit(1)
  }
}
// #endregion

// #region - All packages have the same version
const allPackages = [datadogCiPackage, basePackage, ciVisibilityPackage, ...pluginPackages]
const versions = allPackages.reduce<Record<string, string[]>>(
  (acc, p) => ({...acc, [p.packageJson.version]: [...(acc[p.packageJson.version] || []), p.packageJson.name]}),
  {}
)
if (Object.keys(versions).length > 1) {
  error(`All packages must have the same version. Found: ${JSON.stringify(versions, undefined, 2)}`)
  process.exit(1)
} else {
  success(`All packages have the same version: ${chalk.bold(Object.keys(versions)[0])}`)
}
// #endregion

// #region - Guard rail about making some plugins not built-in
const impactedGithubActions = Object.fromEntries(
  installablePlugins.reduce<[string, string][]>((acc, p) => {
    const impactedGithubAction = scopesWithUnpinnedDatadogCiInGithubAction[p.scope]

    return impactedGithubAction ? [...acc, [p.scope, impactedGithubAction]] : acc
  }, [])
)

if (Object.keys(impactedGithubActions).length > 0) {
  error(
    `\n${chalk.bold('Detected newly installable plugin(s) with an associated GitHub Action that does not pin the version of @datadog/datadog-ci:')} ${JSON.stringify(impactedGithubActions, undefined, 2)}`
  )
  error(
    '\nRelying on the automatic installation of plugins in a GitHub Action is not recommended.\nIf you really want to change the list of built-in plugins, consider adding them as dependencies of the impacted GitHub Actions.'
  )
  process.exit(1)
}
// #endregion

// #endregion

if (fix) {
  // Both commands always exit with 0, even when they make changes
  exec('yarn syncpack fix')
  exec('yarn syncpack format')
} else {
  try {
    exec('yarn syncpack lint')
    exec('yarn syncpack format --check')
  } catch {
    console.log()
    console.log(chalk.red('Syncpack detected issues! Run `yarn lint:packages --fix` to fix it.\n'))
    process.exit(1)
  }
}

if (fix) {
  // We aren't using `knip:strict --fix` on purpose because it ignores test files,
  // so it could remove dependencies that are actually used in tests and should be in `devDependencies` instead.
  try {
    // This command exits with 1 when it makes changes
    exec('yarn knip --fix')
  } catch {
    // ignore error
  }
} else {
  try {
    // Using `--strict` implies `--production`. See https://knip.dev/features/production-mode#strict-mode
    // Note that we ignore `@datadog/datadog-ci-plugin-*` dependencies (see `ignoreDependencies` in `package.json`)
    // because they are not used in production code in the base package, but they are marked as **optional** `peerDependencies`.
    exec('yarn knip:strict')
  } catch {
    console.log()
    console.log(chalk.bold.red('Knip detected unused dependencies in production code!'))
    console.log(chalk.red('- Run `yarn lint:packages --fix` to fix it.'))
    console.log(
      chalk.red(
        "- If issues are left, it's probably because some dependencies are type-only or only used in tests, and should be moved to `devDependencies`."
      )
    )
    console.log()
    process.exit(1)
  }
}

exec('yarn install')
