import path from 'node:path'

import type * as DatadogMetrics from 'datadog-metrics'
import type * as Os from 'node:os'

const initialEnv = {...process.env}

// Tests that clear `process.env = {}` wipe TEMP/TMP/SystemRoot on Windows, causing `os.tmpdir()` to return
// `'undefined\\temp'`. Preserve the initial temp directory as a fallback and restore `process.env` after each file.
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof Os>()
  const initialTmpdir = actual.tmpdir()
  const mocked = {
    ...actual,
    tmpdir: () => process.env.TMPDIR || process.env.TEMP || process.env.TMP || initialTmpdir,
  }

  return {...mocked, default: mocked}
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof Os>()
  const initialTmpdir = actual.tmpdir()
  const mocked = {
    ...actual,
    tmpdir: () => process.env.TMPDIR || process.env.TEMP || process.env.TMP || initialTmpdir,
  }

  return {...mocked, default: mocked}
})

afterAll(() => {
  process.env = {...initialEnv}
})

vi.mock('chalk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  type ChalkFn = ((text: unknown) => unknown) & Record<string, unknown>

  const spit = (text: unknown) => text
  const colors = ['red', 'green', 'yellow', 'cyan', 'blue', 'magenta', 'gray', 'blueBright', 'bgRed', 'bgGreen']
  const modifiers = ['bold', 'underline', 'italic', 'dim', 'inverse', 'strikethrough']

  const chalk: Record<string, unknown> = {...actual, level: 0}

  for (const modifier of modifiers) {
    chalk[modifier] = Object.assign((text: unknown) => text, {})
    for (const anotherModifier of modifiers) {
      if (modifier !== anotherModifier) {
        ;(chalk[modifier] as ChalkFn)[anotherModifier] = spit
      }
    }
  }

  for (const color of colors) {
    chalk[color] = Object.assign((text: unknown) => text, {})
    for (const modifier of modifiers) {
      ;(chalk[color] as ChalkFn)[modifier] = spit
      ;(chalk[modifier] as ChalkFn)[color] = spit
    }
  }

  chalk['hex'] = Object.assign(() => ({bold: spit}), {})
  class ChalkCtor {
    constructor() {
      return chalk
    }
  }
  chalk['Chalk'] = ChalkCtor
  chalk['Instance'] = ChalkCtor

  return {...chalk, default: chalk}
})

vi.mock('datadog-metrics', async (importOriginal) => {
  const metrics = await importOriginal<typeof DatadogMetrics>()
  const BufferedMetricsLogger = metrics.BufferedMetricsLogger

  class NullReporter {
    public report = vi.fn((_metrics: unknown, onSuccess?: () => void) => {
      if (typeof onSuccess === 'function') {
        onSuccess()
      }
    })
  }

  class NullBufferedMetricsLogger extends BufferedMetricsLogger {
    constructor(opts: ConstructorParameters<typeof BufferedMetricsLogger>[0] = {}) {
      super({...opts, reporter: new NullReporter() as unknown as NonNullable<typeof opts.reporter>})
    }
  }

  const mocked = {...metrics, BufferedMetricsLogger: NullBufferedMetricsLogger}

  return {...mocked, default: mocked}
})

// Never read the developer's real `datadog-ci auth login` session (keychain or config file) in tests.
vi.mock('./packages/base/src/helpers/login-session', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLoginSessionAccessToken: vi.fn(async () => undefined),
  withLoginSession: vi.fn(async (credentials: unknown) => credentials),
}))

const changeDirToPackageRoot = () => {
  const {testPath} = expect.getState()
  if (!testPath) {
    return
  }

  // Assumes all tests are in the `./packages` directory
  const packagesDir = path.join(__dirname, 'packages')
  const relativeToPackagesDir = path.relative(packagesDir, testPath)
  const packageName = relativeToPackagesDir.split(path.sep)[0]
  const packageRoot = path.join(packagesDir, packageName)
  process.chdir(packageRoot)
}

// Ensure tests that reference './src/...' run with CWD at the package root.
// This allows to run `yarn test <file>` on files from any package.
changeDirToPackageRoot()
