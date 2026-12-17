import {stripVTControlCharacters} from 'util'

import type {PluginSubModule} from '@datadog/datadog-ci-base/helpers/plugin'
import type {CommandClass} from 'clipanion'
import type {Mock} from 'vitest'

import {commands as commandDeclarations, noPluginExceptions} from '@datadog/datadog-ci-base/cli'
import {enableFips} from '@datadog/datadog-ci-base/helpers/fips'
import {Builtins, Cli} from 'clipanion'

// Test all commands, including beta ones.
vi.hoisted(() => {
  process.env.DD_BETA_COMMANDS_ENABLED = '1'
})

import {cli, isBetaCommand} from '../cli'

const builtins: CommandClass[] = [Builtins.HelpCommand, Builtins.VersionCommand]

vi.mock('@datadog/datadog-ci-base/helpers/fips')

// Prevent real network calls and expensive I/O in fips tests
vi.mock('@datadog/datadog-ci-base/helpers/request')
vi.mock('simple-git')
vi.mock('@datadog/datadog-ci-base/helpers/metrics')

const NONEXISTENT_FILE = '/nonexistent'

const supportsDryRun = (commandClass: CommandClass): boolean => {
  try {
    const testCli = new Cli()
    testCli.register(commandClass)
    const defs = testCli.definitions()

    return defs.some((def) => def.options.some((opt) => opt.definition.includes('--dry-run')))
  } catch {
    return false
  }
}

describe('cli', () => {
  const commands = Array.from(cli['registrations'].keys())
  const userDefinedCommands = commands.filter((command) => !builtins.includes(command))
  const commandPaths: {command: CommandClass; commandPath: string[]}[] = []
  for (const command of userDefinedCommands) {
    for (const commandPath of command.paths ?? []) {
      commandPaths.push({command, commandPath})
    }
  }

  const cases: [string, string, string[], CommandClass][] = commandPaths.map(({command, commandPath}) => {
    const [rootPath, subPath] = commandPath
    const commandName = isBetaCommand({paths: [commandPath]}) ? `${rootPath} (beta)` : rootPath // e.g. synthetics
    const subcommandName = subPath || '<root>' // e.g. run-tests

    return [commandName, subcommandName, commandPath, command]
  })

  describe('isBetaCommand', () => {
    test.each([
      [['deployment', 'gate'], false],
      [['deployment', 'mark'], true],
      [['deployment', 'correlate'], true],
      [['deployment', 'correlate-image'], true],
      [['elf-symbols', 'upload'], true],
      [['synthetics', 'run-tests'], false],
    ])('%j is beta: %s', (commandPath, expected) => {
      expect(isBetaCommand({paths: [commandPath]})).toBe(expected)
    })
  })

  describe('all commands have the right metadata', () => {
    test.each(cases)('%s %s', (commandName, _subcommandName, _commandPath, command) => {
      expect(command).toHaveProperty('paths')
      expect(command).toHaveProperty('usage')

      if (commandName !== 'version') {
        // Please categorize the commands by product. You can refer to the CODEOWNERS file.
        // eslint-disable-next-line jest/no-conditional-expect
        expect(command.usage).toHaveProperty('category')
      }

      // You should at least document the command with a description, otherwise it will show as "undocumented" in `--help`.
      expect(command.usage).toHaveProperty('description')

      // Please end your description with a period.
      expect(command.usage?.description).toMatch(/\.$/)

      // Please uppercase the first letter of the category and description.
      expect(command.usage?.category?.charAt(0)).toStrictEqual(command.usage?.category?.charAt(0).toUpperCase())
      expect(command.usage?.description?.charAt(0)).toStrictEqual(command.usage?.description?.charAt(0).toUpperCase())

      // The CLI adds an "Authentication" section from each command's `authRequirement` to its detailed `--help`.
      expect(
        stripVTControlCharacters(
          cli.usage(command as Parameters<typeof cli.usage>[0], {colored: false, detailed: true})
        )
      ).toContain('\nAuthentication\n\nThis command ')
    })
  })

  describe('fips', () => {
    const mockedEnableFips = enableFips as Mock<typeof enableFips>
    mockedEnableFips.mockImplementation(() => true)

    // Strip API keys so commands bail out early instead of doing real work.
    const savedApiKey = process.env.DATADOG_API_KEY
    const savedDDApiKey = process.env.DD_API_KEY
    const originalFetch = global.fetch
    beforeAll(() => {
      delete process.env.DATADOG_API_KEY
      delete process.env.DD_API_KEY
      global.fetch = vi.fn().mockRejectedValue(new Error('fetch calls are not allowed in tests'))
    })
    afterAll(() => {
      if (savedApiKey !== undefined) {
        process.env.DATADOG_API_KEY = savedApiKey
      }
      if (savedDDApiKey !== undefined) {
        process.env.DD_API_KEY = savedDDApiKey
      }
      global.fetch = originalFetch
    })

    const pluginCommandPaths = new Set<string>()
    const pluginCommandClasses = Object.values(commandDeclarations)
      .flat()
      .filter((commandClass) => !noPluginExceptions.has(commandClass.paths?.[0]?.[0] ?? ''))
    pluginCommandClasses.forEach((commandClass) =>
      commandClass.paths?.forEach((paths) => pluginCommandPaths.add(paths.join(' ')))
    )

    beforeAll(async () => {
      // Register the plugin commands as `__plugin__` commands.
      for (const commandClass of pluginCommandClasses) {
        // We assume the first path is always the real import, and other paths are only aliases.
        const [scope, command] = commandClass.paths?.[0] ?? []
        const submodule = (await import(`@datadog/datadog-ci-plugin-${scope}/commands/${command}`)) as PluginSubModule
        submodule.PluginCommand.paths = submodule.PluginCommand.paths?.map((paths) => ['__plugin__', ...paths])
        cli.register(submodule.PluginCommand)
      }
    })

    // Without the required options, the commands are not executed at all.
    // Use non-existent paths instead of '.' to avoid scanning the whole repo tree.
    const requiredOptions: Record<string, string[]> = {
      'coverage upload': [NONEXISTENT_FILE],
      'dora deployment': ['--started-at', '0'],
      'dsyms upload': [NONEXISTENT_FILE],
      'ecs-fargate instrument': ['--task-definition', 'my-task-definition'],
      'ecs-fargate uninstrument': ['--task-definition', 'my-task-definition'],
      'elf-symbols upload': [NONEXISTENT_FILE],
      'jvm-mappings upload': [
        NONEXISTENT_FILE,
        '--build-id',
        '01234567-89ab-cdef-0123-456789abcdef',
        '--service-name',
        'service',
        '--version',
        '1.0.0',
      ],
      'ndk-symbols upload': [NONEXISTENT_FILE, '--build-id', '01234567-89ab-cdef-0123-456789abcdef'],
      'pe-symbols upload': [NONEXISTENT_FILE],
      'ppdb-symbols upload': [NONEXISTENT_FILE, '--debug-id-manifest', NONEXISTENT_FILE],
      'gate evaluate': ['--no-wait'],
      'lambda cloudwatch': ['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'],
      'junit upload': [NONEXISTENT_FILE],
      'sarif upload': [NONEXISTENT_FILE],
      'sbom upload': [NONEXISTENT_FILE],
      'sourcemaps inject': [NONEXISTENT_FILE],
      'sourcemaps find': [NONEXISTENT_FILE, '--missing-debug-id'],
      'sourcemaps upload': [NONEXISTENT_FILE],
      'terraform upload': ['plan', NONEXISTENT_FILE],
      trace: ['id'],
      'wasm-sourcemaps upload': [NONEXISTENT_FILE],
      'wasm-symbols upload': [NONEXISTENT_FILE],
    }

    // some commands do not support --fips option
    const fipsCases = cases.filter(([commandName]) => !['version', 'plugin', 'ci-env'].includes(commandName))

    describe.each(fipsCases)('%s %s', (_commandName, _subcommandName, commandPath, commandClass) => {
      const path = commandPath.join(' ')
      const command = [
        ...(pluginCommandPaths.has(path) && !noPluginExceptions.has(commandPath[0]) ? ['__plugin__'] : []),
        ...commandPath,
        ...(requiredOptions[path] ?? []),
        // Auto-add --dry-run to prevent real API calls in tests
        ...(supportsDryRun(commandClass) ? ['--dry-run'] : []),
      ]

      beforeEach(() => {
        mockedEnableFips.mockClear()
      })

      test('supports the --fips option', async () => {
        // When running the command with the --fips option
        const exitCode = await cli.run([...command, '--fips'], {builtinPlugins: []})

        // The command calls the enableFips function with the right parameters
        expect([0, 1]).toContain(exitCode)
        expect(mockedEnableFips).toHaveBeenCalledWith(true, false)
      })

      test('supports the --fips-ignore-error option', async () => {
        // When running the command with the --fips and --fips-ignore-error options
        const exitCode = await cli.run([...command, '--fips', '--fips-ignore-error'], {builtinPlugins: []})

        // The command calls the enableFips function with the right parameters
        expect([0, 1]).toContain(exitCode)
        expect(mockedEnableFips).toHaveBeenCalledWith(true, true)
      })
    })
  })
})
