import type {
  Assertion,
  MainReporter,
  Result,
  ServerResult,
  SyntheticsOrgSettings,
  Step,
  Summary,
  Test,
  UserConfigOverride,
  ResultInBatch,
  TestRequest,
  ReporterContext,
  RunTestsCommandConfig,
  TestPlan,
} from '../interfaces'
import type {TunnelReporter} from '../tunnel/tunnel'
import type {InitialSummary} from '../utils/public'
import type {ChalkInstance} from 'chalk'
import type {Ora} from 'ora'
import type {Writable} from 'stream'

import {getTestRunsUrlPath} from '@datadog/datadog-ci-base/helpers/app'
import {CI_JOB_URL, CI_PIPELINE_URL} from '@datadog/datadog-ci-base/helpers/tags'
import chalk from 'chalk'
import ora from 'ora'

import {ExecutionRule} from '../interfaces'
import {formatAssertionValue, isBaseResult, isTimedOutRetry, getPublicIdOrPlaceholder} from '../utils/internal'
import {
  getBatchUrl,
  getResultOutcome,
  getResultUrl,
  getTestOverridesCount,
  isDeviceIdSet,
  isResultSkippedBySelectiveRerun,
  PASSED_RESULT_OUTCOMES,
  pluralize,
  readableOperation,
  ResultOutcome,
} from '../utils/public'

import {ICONS} from './constants'

// Step rendering

const renderStepDuration = (duration: number) => {
  const getColor = () => {
    if (duration > 10000) {
      return chalk.bold.red
    }
    if (duration > 5000) {
      return chalk.bold.yellow
    }

    return chalk.bold
  }
  const color = getColor()

  return `${color(duration.toString())}ms`
}

const renderStepIcon = (step: Step) => {
  if (step.failure) {
    return ICONS.FAILED
  }
  if (step.status === 'skipped') {
    return ICONS.SKIPPED
  }

  return ICONS.SUCCESS
}

const renderStep = (step: Step) => {
  const duration = renderStepDuration(step.duration)
  const icon = renderStepIcon(step)

  const value = step.value ? `\n    ${chalk.dim(step.value)}` : ''
  const error = step.failure ? `\n    ${chalk.red.dim(step.failure.message)}` : ''

  return `    ${icon} | ${duration} - ${step.description}${value}${error}`
}

const renderSkippedSteps = (steps: Step[]): string | undefined => {
  if (!steps.length) {
    return
  }
  if (steps.length === 1) {
    return renderStep(steps[0])
  }

  return `    ${ICONS.SKIPPED} | ${steps.length} skipped steps`
}

const renderApiError = (errorCode: string, errorMessage: string, color: ChalkInstance) => {
  if (errorCode === 'INCORRECT_ASSERTION') {
    try {
      const assertionsErrors: Assertion[] = JSON.parse(errorMessage)
      const output = [`  - ${pluralize('Assertion', assertionsErrors.length)} failed:`]
      output.push(
        ...assertionsErrors.map((error) => {
          const expected = chalk.underline(formatAssertionValue(error.target))
          const actual = chalk.underline(formatAssertionValue(error.actual))

          return `▶ ${error.type} ${readableOperation[error.operator]} ${expected}. Actual: ${actual}`
        })
      )

      return color(output.join('\n    '))
    } catch (e) {
      // JSON parsing failed, do nothing to return the raw error
    }
  }

  return chalk.red(`    [${chalk.bold(errorCode)}] - ${chalk.dim(errorMessage)}`)
}

// Test execution rendering
const renderResultOutcome = (
  result: ServerResult | undefined,
  test: Test,
  icon: string,
  color: ChalkInstance
): string | undefined => {
  if (result?.unhealthy) {
    const error =
      result.failure && result.failure.message !== 'Unknown error' ? result.failure.message : 'General Error'

    return [
      `  ${chalk.yellow(`${ICONS.SKIPPED} | ${error}`)}`,
      `  ${chalk.yellow('We had an error during the execution of this test. The result will be ignored')}`,
    ].join('\n')
  }

  if (test.type === 'api') {
    const requestDescription = renderApiRequestDescription(test.subtype, test.config)

    if (result?.failure) {
      return [
        `  ${icon} ${color(requestDescription)}`,
        renderApiError(result.failure.code, result.failure.message, color),
      ].join('\n')
    }

    return `  ${icon} ${color(requestDescription)}`
  }

  if (test.type === 'browser') {
    const lines: string[] = []

    if (result?.failure) {
      lines.push(chalk.red(`    [${chalk.bold(result.failure.code)}] - ${chalk.dim(result.failure.message)}`))
    }

    // We render the step only if the test hasn't passed to avoid cluttering the output.
    if (result && result.status !== 'passed' && 'steps' in result) {
      const steps = result.steps as Step[]
      const criticalFailedStepIndex = result.steps.findIndex((s) => s.failure && !s.allow_failure) + 1
      lines.push(...steps.slice(0, criticalFailedStepIndex).map(renderStep))

      const skippedStepDisplay = renderSkippedSteps(steps.slice(criticalFailedStepIndex))
      if (skippedStepDisplay) {
        lines.push(skippedStepDisplay)
      }
    }

    return lines.join('\n')
  }
}

export const renderApiRequestDescription = (
  subType: string | undefined,
  {
    request,
    steps,
  }: {
    request?: Partial<Omit<TestRequest, 'headers' | 'timeout'>>
    steps?: Test['config']['steps']
  }
): string => {
  // DNS result
  if (subType === 'dns') {
    if (!request?.host) {
      return 'Invalid DNS result'
    }

    const text = `Query for ${request.host}`
    if (request.dnsServer) {
      const dnsServerPort = request.dnsServerPort ? `:${request.dnsServerPort}` : ''

      return `${text} on server ${request.dnsServer}${dnsServerPort}`
    }

    return text
  }

  // Multistep result
  if (subType === 'multi') {
    if (!steps) {
      return 'Invalid multistep result'
    }

    const stepsDescription = Object.entries(
      steps
        .map((step) => step.subtype)
        .reduce(
          (counts, type) => {
            counts[type] = (counts[type] || 0) + 1

            return counts
          },
          {} as {[key: string]: number}
        )
    )
      .map(([type, count]) => `${count} ${type.toUpperCase()} test`)
      .join(', ')

    return `Multistep test containing ${stepsDescription}`
  }

  // Fallbacks by order of priority:

  // - Any result with Host + Port
  if (request?.host && request?.port) {
    return `Host: ${request.host}:${request.port}`
  } else if (subType === 'ssl' || subType === 'tcp') {
    return `Invalid ${subType.toUpperCase()} result`
  }

  // - Any result with Method + URL
  if (request?.method && request?.url) {
    return `${chalk.bold(request.method)} - ${request.url}`
  } else if (subType === 'http') {
    return 'Invalid HTTP result'
  }

  // - Result with any subtype
  return `${chalk.bold(subType)} test`
}

const renderExecutionResult = (test: Test, execution: Result, baseUrl: string, batchId: string) => {
  const {executionRule, test: overriddenTest, resultId} = execution
  const resultOutcome = getResultOutcome(execution)
  const [icon, setColor] = getResultIconAndColor(resultOutcome)

  const editedText =
    execution.selectiveRerun?.decision === 'run' && execution.selectiveRerun.reason === 'edited'
      ? chalk.dim('(edited) ')
      : ''

  const executionRuleText = PASSED_RESULT_OUTCOMES.includes(resultOutcome)
    ? ''
    : `[${setColor(executionRule === ExecutionRule.BLOCKING ? 'blocking' : 'non-blocking')}] `

  const publicId = getPublicIdOrPlaceholder(test)
  const testLabel = `${editedText}${executionRuleText}[${chalk.bold.dim(publicId)}] ${chalk.bold(test.name)}`

  const resultIdentificationSuffix = getResultIdentificationSuffix(execution, setColor)
  const resultIdentification = `${icon} ${testLabel}${resultIdentificationSuffix}`

  const outputLines = [resultIdentification]

  // Unhealthy test results don't have a duration or result URL
  if (isBaseResult(execution) && !execution.result?.unhealthy) {
    const durationText = execution.duration ? ` Total duration: ${execution.duration} ms -` : ''

    const resultUrl = getResultUrl(baseUrl, test, resultId, batchId)
    const resultUrlStatus = getResultUrlSuffix(execution)

    outputLines.push(`  •${durationText} View test run details:`)
    outputLines.push(`    ⎋ ${chalk.dim.cyan(resultUrl)}${resultUrlStatus}`)
  }

  if (isResultSkippedBySelectiveRerun(execution)) {
    const resultUrl = getResultUrl(baseUrl, test, resultId, batchId)

    outputLines.push(chalk.dim(`  ${setColor('◀')} Successful result from a ${setColor('previous')} CI batch:`))
    outputLines.push(`    ⎋ ${chalk.dim.cyan(resultUrl)}`)
  } else {
    const resultOutcomeText = renderResultOutcome(execution.result, overriddenTest || test, icon, setColor)

    if (resultOutcomeText) {
      outputLines.push(resultOutcomeText)
    }
  }

  return outputLines.join('\n')
}

const getResultIdentificationSuffix = (execution: Result, setColor: ChalkInstance) => {
  if (isBaseResult(execution)) {
    const {result, passed, retries, maxRetries, timedOut} = execution
    const location = execution.location ? setColor(`location: ${chalk.bold(execution.location)}`) : ''
    const device =
      result && isDeviceIdSet(execution) ? ` - ${setColor(`device: ${chalk.bold(execution.device.id)}`)}` : ''
    const attempt = getAttemptSuffix(passed, retries, maxRetries, timedOut)

    return ` - ${location}${device}${attempt}`
  }

  return ''
}

export const getResultUrlSuffix = (execution: Result) => {
  if (isBaseResult(execution)) {
    const {retries, maxRetries, timedOut} = execution
    const timedOutRetry = isTimedOutRetry(retries, maxRetries, timedOut)

    if (timedOutRetry) {
      return ' (previous attempt)'
    }

    if (timedOut) {
      return ' (not yet received)'
    }
  }

  return ''
}

const getAttemptSuffix = (passed: boolean, retries: number, maxRetries: number, timedOut: boolean) => {
  const currentAttempt = retries + 1
  const maxAttempts = maxRetries + 1

  if (maxAttempts === 1) {
    // No need to talk about "attempts" if retries aren't configured.
    return ''
  }

  if (passed && retries === 0) {
    // No need to display anything if the test passed on the first attempt.
    return ''
  }

  const attempt = (current: number, max: number) => {
    if (!passed && current < max) {
      return chalk.dim(`attempt ${current} of ${max}, retrying…`)
    }

    return chalk.dim(`attempt ${current}, done`)
  }

  if (isTimedOutRetry(retries, maxRetries, timedOut)) {
    // Current attempt is still that of the last received result, so we increment it to refer to the expected retry.
    return ` (${attempt(currentAttempt + 1, maxAttempts)})`
  }

  return ` (${attempt(currentAttempt, maxAttempts)})`
}

const getResultIconAndColor = (resultOutcome: ResultOutcome): [string, ChalkInstance] => {
  if (PASSED_RESULT_OUTCOMES.includes(resultOutcome)) {
    return [ICONS.SUCCESS, chalk.bold.green]
  }

  if (resultOutcome === ResultOutcome.FailedNonBlocking) {
    return [ICONS.FAILED_NON_BLOCKING, chalk.bold.yellow]
  }

  return [ICONS.FAILED, chalk.bold.red]
}

export class DefaultReporter implements MainReporter {
  private context: ReporterContext
  private testWaitSpinner?: Ora
  private write: Writable['write']
  private totalDuration?: number

  constructor({context}: {context: ReporterContext}) {
    this.context = context
    this.write = context.stdout.write.bind(context.stdout)
  }

  public error(error: string) {
    this.removeSpinner()
    this.write(error)
  }

  public initErrors(errors: string[]) {
    this.removeSpinner()
    this.write(errors.join('\n') + '\n\n')
  }

  public log(log: string) {
    this.removeSpinner()
    this.write(log)
  }

  public reportStart(timings: {startTime: number}) {
    this.totalDuration = Date.now() - timings.startTime

    this.removeSpinner()
    this.write(
      ['', chalk.bold.cyan('=== REPORT ==='), `Took ${chalk.bold(this.totalDuration).toString()}ms`, '\n'].join('\n')
    )
  }

  public resultEnd(result: Result, baseUrl: string, batchId: string) {
    // Stop the spinner so it doesn't show multiple times in a burst of received results.
    this.testWaitSpinner?.stop()
    this.write(renderExecutionResult(result.test, result, baseUrl, batchId) + '\n\n')
  }

  public resultReceived(result: ResultInBatch): void {
    return
  }

  public dryRunEnd(
    summary: InitialSummary,
    testPlan: TestPlan,
    config: RunTestsCommandConfig,
    orgSettings?: SyntheticsOrgSettings
  ) {
    const {bold: b, gray, red, yellow} = chalk

    const lines: string[] = []

    if (summary.testsNotFound.size > 0) {
      const testsNotFoundListStr = gray(`(${[...summary.testsNotFound].join(', ')})`)
      lines.push(
        `${yellow(
          `${b(summary.testsNotFound.size)} ${pluralize('test', summary.testsNotFound.size)} not found`
        )} ${testsNotFoundListStr}\n`
      )
    }

    if (summary.testsNotAuthorized.size > 0) {
      const testsNotAuthorizedListStr = gray(`(${[...summary.testsNotAuthorized].join(', ')})`)
      lines.push(
        `${red(
          `${b(summary.testsNotAuthorized.size)} ${pluralize('test', summary.testsNotAuthorized.size)} not authorized`
        )} ${testsNotAuthorizedListStr}\n`
      )
    }

    const testsToTriggerCount = testPlan.filter((item) => item.executionRule !== ExecutionRule.SKIPPED).length
    lines.push(`${b('Dry Run Summary:')}`)
    lines.push(`• Would trigger ${b(testsToTriggerCount)} ${pluralize('test', testsToTriggerCount)}`)

    const skippedCount = testPlan.filter((item) => item.executionRule === ExecutionRule.SKIPPED).length
    if (skippedCount) {
      lines.push(`• ${b(skippedCount)} skipped`)
    }

    if (config.defaultTestOverrides) {
      const defaultOverrideKeys = Object.keys(config.defaultTestOverrides)
      if (defaultOverrideKeys.length > 0) {
        lines.push(`• Default overrides applied to all tests: ${gray(defaultOverrideKeys.join(', '))}`)
      }
    }

    if (config) {
      const {
        batchTimeout,
        failOnCriticalErrors,
        failOnMissingTests,
        failOnTimeout,
        selectiveRerun,
        tunnel,
        jUnitReport,
        jsonReport,
      } = config

      lines.push(`• Fail on timeout: ${b(failOnTimeout)}`)
      lines.push(`• Fail on missing tests: ${b(failOnMissingTests)}`)
      lines.push(`• Fail on critical errors: ${b(failOnCriticalErrors)}`)
      if (selectiveRerun !== undefined) {
        lines.push(`• Selective rerun: ${b(selectiveRerun)}`)
      }
      if (tunnel) {
        lines.push(`• Tunnel: ${b('enabled')}`)
      }
      if (batchTimeout !== undefined) {
        lines.push(`• Batch timeout: ${b(batchTimeout)}ms`)
      }
      if (jUnitReport) {
        lines.push(`• JUnit report: ${b(jUnitReport)}`)
      }
      if (jsonReport) {
        lines.push(`• JSON report: ${b(jsonReport)}`)
      }
    }

    if (orgSettings && orgSettings.onDemandConcurrencyCap > 0) {
      const cap = orgSettings.onDemandConcurrencyCap
      lines.push(`• Max parallelization configured: ${b(cap)} ${pluralize('test', cap)} running at the same time`)
    }

    this.write(lines.join('\n') + '\n')
  }

  public runEnd(summary: Summary, baseUrl: string, orgSettings?: SyntheticsOrgSettings) {
    const {bold: b, gray, green, red, yellow} = chalk

    const lines: string[] = []
    const runSummary = []

    if (summary.previouslyPassed) {
      runSummary.push(green(`${b(summary.passed)} passed (${b(summary.previouslyPassed)} in a previous CI batch)`))
    } else {
      runSummary.push(green(`${b(summary.passed)} passed`))
    }

    runSummary.push(red(`${b(summary.failed)} failed`))

    if (summary.failedNonBlocking) {
      runSummary.push(yellow(`${b(summary.failedNonBlocking)} failed (non-blocking)`))
    }

    if (summary.skipped) {
      runSummary.push(`${b(summary.skipped)} skipped`)
    }

    if (summary.testsNotFound.size > 0) {
      const testsNotFoundListStr = gray(`(${[...summary.testsNotFound].join(', ')})`)
      lines.push(
        `${yellow(
          `${b(summary.testsNotFound.size)} ${pluralize('test', summary.testsNotFound.size)} not found`
        )} ${testsNotFoundListStr}\n`
      )
    }

    if (summary.testsNotAuthorized.size > 0) {
      const testsNotAuthorizedListStr = gray(`(${[...summary.testsNotAuthorized].join(', ')})`)
      lines.push(
        `${red(
          `${b(summary.testsNotAuthorized.size)} ${pluralize('test', summary.testsNotAuthorized.size)} not authorized`
        )} ${testsNotAuthorizedListStr}\n`
      )
    }

    const extraInfo = []
    if (summary.timedOut) {
      extraInfo.push(yellow(`${b(summary.timedOut)} timed out`))
    }
    if (summary.criticalErrors) {
      extraInfo.push(red(`${b(summary.criticalErrors)} critical errors`))
    }
    const extraInfoStr = extraInfo.length ? ' (' + extraInfo.join(', ') + ')' : ''

    if (summary.batchId) {
      const batchUrl = getBatchUrl(baseUrl, summary.batchId)
      lines.push('View full summary in Datadog: ' + chalk.dim.cyan(batchUrl))
    }
    lines.push(`\n${b('Continuous Testing Summary:')}`)
    lines.push(`• Test Results: ${runSummary.join(', ')}${extraInfoStr}`)

    if (orgSettings && orgSettings.onDemandConcurrencyCap > 0) {
      lines.push(
        `• Max parallelization configured: ${orgSettings.onDemandConcurrencyCap} test${
          orgSettings.onDemandConcurrencyCap > 1 ? 's' : ''
        } running at the same time`
      )
    }

    if (summary.previouslyPassed) {
      lines.push(
        `• Selective rerun: ran ${summary.expected - summary.previouslyPassed} out of ${summary.expected} tests`
      )
    }

    if (this.totalDuration) {
      const min = Math.floor(this.totalDuration / (60 * 1000))
      const sec = Math.round((this.totalDuration % (60 * 1000)) / 1000)
      lines.push(
        `• Total Duration:${min > 0 ? ' ' + min.toString() + 'm' : ''}${sec > 0 ? ' ' + sec.toString() + 's' : ''}`
      )
    }

    const testRunsUrlPath = getTestRunsUrlPath(
      {
        [CI_JOB_URL]: summary.metadata?.ci.job?.url,
        [CI_PIPELINE_URL]: summary.metadata?.ci.pipeline?.url,
      },
      '@test.framework:synthetics'
    )
    if (testRunsUrlPath) {
      lines.push(`\nView test runs in Test Optimization: ${chalk.dim.cyan(baseUrl + testRunsUrlPath)}`)
    }

    if (orgSettings && orgSettings.onDemandConcurrencyCap > 0) {
      lines.push(
        `\nIncrease your parallelization to reduce the CI batch duration: ${chalk.dim.cyan(
          baseUrl + 'synthetics/settings/continuous-testing'
        )}`
      )
    }

    this.write(lines.join('\n') + '\n')
  }

  public testsWait(tests: Test[], baseUrl: string, batchId: string, skippedCount?: number) {
    const testsList = tests.map((t) => getPublicIdOrPlaceholder(t))
    if (testsList.length > 10) {
      testsList.splice(10)
      testsList.push('…')
    }

    const testsDisplay = chalk.gray(`(${testsList.join(', ')})`)
    const testCountText = pluralize('test', tests.length)
    const skippingCountText = skippedCount ? ` (skipping ${chalk.bold.cyan(skippedCount)} already successful)` : ''

    const text =
      tests.length > 0
        ? `Waiting for ${chalk.bold.cyan(tests.length)} ${testCountText}${skippingCountText} ${testsDisplay}…\n`
        : 'Waiting for the batch to end…\n'

    if (this.testWaitSpinner) {
      // Only refresh the spinner when the text changes.
      // The refreshed text will be persisted in the CI logs.
      if (this.testWaitSpinner.text !== text) {
        this.testWaitSpinner.text = text
        this.testWaitSpinner.start()
      }

      return
    }

    const batchUrl = getBatchUrl(baseUrl, batchId)
    this.write(`View pending summary in Datadog: ${chalk.dim.cyan(batchUrl)}\n\n`)

    this.testWaitSpinner = ora({
      stream: this.context.stdout,
      prefixText: '\n',
      text,
    })

    this.testWaitSpinner.start()
  }

  public testTrigger(test: Test, testId: string, executionRule: ExecutionRule, testOverrides: UserConfigOverride) {
    const idDisplay = `[${chalk.bold.dim(testId)}]`

    if (test.type === 'suite') {
      const testCount = test.memberPublicIds?.length ?? 0

      this.write(
        `${idDisplay} Found suite "${chalk.green.bold(test.name)}" containing ${testCount} ${pluralize(
          'test',
          testCount
        )}\n`
      )

      return
    }

    const getMessage = () => {
      if (executionRule === ExecutionRule.SKIPPED) {
        // Test is either skipped from datadog-ci config or from test config
        const isSkippedByCIConfig = testOverrides.executionRule === ExecutionRule.SKIPPED
        if (isSkippedByCIConfig) {
          return `Skipped test "${chalk.yellow.dim(test.name)}"`
        } else {
          return `Skipped test "${chalk.yellow.dim(test.name)}" because of execution rule configuration in Datadog`
        }
      }

      if (executionRule === ExecutionRule.NON_BLOCKING) {
        return `Found test "${chalk.green.bold(test.name)}" (non-blocking)`
      }

      return `Found test "${chalk.green.bold(test.name)}"`
    }

    const getTestOverridesPart = () => {
      const nbConfigsOverridden = getTestOverridesCount(testOverrides)
      if (nbConfigsOverridden === 0 || executionRule === ExecutionRule.SKIPPED) {
        return ''
      }

      return ' ' + chalk.gray(`(${nbConfigsOverridden} test ${pluralize('override', nbConfigsOverridden)})`)
    }

    this.write(`${idDisplay} ${getMessage()}${getTestOverridesPart()}\n`)
  }

  public testWait(test: Test) {
    return
  }

  private removeSpinner() {
    this.testWaitSpinner?.stop()
    delete this.testWaitSpinner
  }
}

export const getTunnelReporter = (reporter: MainReporter): TunnelReporter => ({
  log: (message) => reporter.log(`[${chalk.bold.blue('Tunnel')}] ${message}\n`),
  error: (message) => reporter.error(`[${chalk.bold.yellow('Tunnel')}] ${message}\n`),
  warn: (message) => reporter.error(`[${chalk.bold.red('Tunnel')}] ${message}\n`),
})
