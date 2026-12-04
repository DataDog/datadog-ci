import type {Mock} from 'vitest'
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  const automocked = Object.fromEntries(
    Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' ? vi.fn() : value])
  )
  const fsMock = {...automocked, promises: {readFile: vi.fn().mockResolvedValue('')}}

  return {...fsMock, default: fsMock}
})
vi.mock('@aws-sdk/credential-providers', async () => ({
  ...(await vi.importActual('@aws-sdk/credential-providers')),
  fromIni: vi.fn(),
  fromNodeProviderChain: vi.fn(),
}))
vi.mock('../prompt')
vi.mock('@datadog/datadog-ci-base/helpers/prompt')
vi.mock('@datadog/datadog-ci-base/version', () => ({cliVersion: 'XXXX'}))

import type * as fs from 'fs'

import {DeleteRolePolicyCommand, GetRolePolicyCommand, IAMClient, PutRolePolicyCommand} from '@aws-sdk/client-iam'
import {GetFunctionCommand, LambdaClient, ListFunctionsCommand} from '@aws-sdk/client-lambda'
import {fromNodeProviderChain} from '@aws-sdk/credential-providers'
import {makeRunCLI} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import {mockClient} from 'aws-sdk-client-mock'
import 'aws-sdk-client-mock-jest/vitest'

import {PluginCommand as CloudwatchCommand} from '../commands/cloudwatch'
import {DENY_POLICY_NAME, getDenyPolicyDocument} from '../functions/cloudwatch'

import {mockAwsCredentials} from './fixtures'

const MOCK_EXTENSION_LAYER = [{Arn: 'arn:aws:lambda:us-east-1:123456789012:layer:Datadog-Extension:1'}]

describe('lambda cloudwatch', () => {
  const runCLI = makeRunCLI(CloudwatchCommand, ['lambda', 'cloudwatch'], {skipResetEnv: true})
  const lambdaClientMock = mockClient(LambdaClient)
  const iamClientMock = mockClient(IAMClient)

  beforeEach(() => {
    ;(fromNodeProviderChain as Mock).mockReturnValue(vi.fn().mockResolvedValue(mockAwsCredentials))
  })

  describe('invalid action', () => {
    beforeEach(() => {
      lambdaClientMock.reset()
      iamClientMock.reset()
      process.env = {}
    })

    test('returns 1 for unknown action', async () => {
      const {code, context} = await runCLI(['hello', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toContain(
        'Invalid value for action: expected one of "disable" or "enable" (got "hello")'
      )
    })
  })

  describe('enable', () => {
    const OLD_ENV = process.env
    beforeEach(() => {
      lambdaClientMock.reset()
      iamClientMock.reset()
      vi.resetModules()
      process.env = {}

      lambdaClientMock.on(ListFunctionsCommand).resolves({Functions: []})
      const noSuchEntity = Object.assign(new Error('Policy not found'), {name: 'NoSuchEntityException'})
      iamClientMock.on(GetRolePolicyCommand).rejects(noSuchEntity)
      iamClientMock.on(DeleteRolePolicyCommand).resolves({})
    })
    afterAll(() => {
      process.env = OLD_ENV
    })

    test('returns 1 when no functions are specified', async () => {
      const {code, context} = await runCLI(['enable'])
      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '[Error] No functions specified. Use -f, --function, or --functions-regex.\n'
      )
    })

    test('removes deny policy for a single function (dry run)', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
          },
        })

      const {code, context} = await runCLI([
        'enable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:my-func',
        '--dry-run',
      ])

      expect(code).toBe(0)
      expect(iamClientMock).not.toHaveReceivedCommand(DeleteRolePolicyCommand)
      expect(context.stdout.toString()).toBe(
        '\n[Dry Run] 🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '[Dry Run] Remove DenyCloudWatchLogs policy on role my-role for arn:aws:lambda:us-east-1:123456789012:function:my-func\n' +
          '\n✔ Successfully enabled CloudWatch Logs for 1 function.\n'
      )
    })

    test('removes deny policy for a single function', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
          },
        })

      const {code, context} = await runCLI(['enable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandWith(DeleteRolePolicyCommand, {
        RoleName: 'my-role',
        PolicyName: DENY_POLICY_NAME,
      })
      expect(context.stdout.toString()).toBe(
        '\n🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '✔ Removed DenyCloudWatchLogs policy on role my-role for arn:aws:lambda:us-east-1:123456789012:function:my-func\n' +
          '\n✔ Successfully enabled CloudWatch Logs for 1 function.\n'
      )
    })

    test('handles multiple functions across regions', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:func1'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:func1',
            FunctionName: 'func1',
            Role: 'arn:aws:iam::123456789012:role/role1',
          },
        })
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:eu-west-1:123456789012:function:func2'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:eu-west-1:123456789012:function:func2',
            FunctionName: 'func2',
            Role: 'arn:aws:iam::123456789012:role/role2',
          },
        })

      const {code, context} = await runCLI([
        'enable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:func1',
        '-f',
        'arn:aws:lambda:eu-west-1:123456789012:function:func2',
      ])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandTimes(DeleteRolePolicyCommand, 2)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '✔ Removed DenyCloudWatchLogs policy on role role1 for arn:aws:lambda:us-east-1:123456789012:function:func1\n' +
          '✔ Removed DenyCloudWatchLogs policy on role role2 for arn:aws:lambda:eu-west-1:123456789012:function:func2\n' +
          '\n✔ Successfully enabled CloudWatch Logs for 2 functions.\n'
      )
    })

    test('handles NoSuchEntity gracefully when policy does not exist', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
          },
        })
      const noSuchEntityError = new Error('Policy not found')
      ;(noSuchEntityError as any).name = 'NoSuchEntityException'
      iamClientMock.on(DeleteRolePolicyCommand).rejects(noSuchEntityError)

      const {code, context} = await runCLI(['enable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(0)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '✔ Removed DenyCloudWatchLogs policy on role my-role for arn:aws:lambda:us-east-1:123456789012:function:my-func\n' +
          '\n✔ Successfully enabled CloudWatch Logs for 1 function.\n'
      )
    })

    test('removes only targeted log groups from existing policy', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:func1'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:func1',
            FunctionName: 'func1',
            Role: 'arn:aws:iam::123456789012:role/shared-role',
          },
        })
      iamClientMock.on(GetRolePolicyCommand).resolves({
        PolicyDocument: encodeURIComponent(getDenyPolicyDocument(['/aws/lambda/func1', '/aws/lambda/func2'])),
      })
      iamClientMock.on(PutRolePolicyCommand).resolves({})

      const {code} = await runCLI(['enable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:func1'])

      expect(code).toBe(0)
      expect(iamClientMock).not.toHaveReceivedCommand(DeleteRolePolicyCommand)
      expect(iamClientMock).toHaveReceivedCommandWith(PutRolePolicyCommand, {
        RoleName: 'shared-role',
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: getDenyPolicyDocument(['/aws/lambda/func2']),
      })
    })

    test('handles function not found error', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:missing'})
        .rejects(new Error('Function not found'))

      const {code, context} = await runCLI(['enable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:missing'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '[Error] Failed processing arn:aws:lambda:us-east-1:123456789012:function:missing: Error: Function not found\n' +
          '\n✖ Failed to enable CloudWatch Logs for 1 out of 1 function. See errors above for details.\n'
      )
    })

    test('handles IAM permission denied error', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
          },
        })
      iamClientMock.on(DeleteRolePolicyCommand).rejects(new Error('Access Denied'))

      const {code, context} = await runCLI(['enable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '[Error] Failed processing role my-role (arn:aws:lambda:us-east-1:123456789012:function:my-func): Error: Access Denied\n' +
          '\n✖ Failed to enable CloudWatch Logs for 1 out of 1 function. See errors above for details.\n'
      )
    })

    test('supports --functions-regex', async () => {
      lambdaClientMock.on(ListFunctionsCommand).resolves({
        Functions: [
          {FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func-1', FunctionName: 'my-func-1'},
          {FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func-2', FunctionName: 'my-func-2'},
          {FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:other', FunctionName: 'other'},
        ],
      })
      lambdaClientMock.on(GetFunctionCommand).resolves({
        Configuration: {
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func-1',
          FunctionName: 'my-func-1',
          Role: 'arn:aws:iam::123456789012:role/my-role',
        },
      })

      const {code, context} = await runCLI(['enable', '--functions-regex', 'my-func', '-r', 'us-east-1'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommand(DeleteRolePolicyCommand)
      const output = context.stdout.toString()
      expect(output).toContain('Enabling CloudWatch Logs for Lambda functions')
      expect(output).toContain('Removed DenyCloudWatchLogs policy on role')
      expect(output).toContain('my-role')
    })

    test('returns error when both --function and --functions-regex are specified', async () => {
      const {code, context} = await runCLI([
        'enable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:my-func',
        '--functions-regex',
        'my-func',
        '-r',
        'us-east-1',
      ])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Enabling CloudWatch Logs for Lambda functions\n' +
          '[Error] "--functions" and "--functions-regex" should not be used at the same time.\n'
      )
    })

    test('function names with --region (not ARNs)', async () => {
      lambdaClientMock.on(GetFunctionCommand, {FunctionName: 'my-func'}).resolves({
        Configuration: {
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
          FunctionName: 'my-func',
          Role: 'arn:aws:iam::123456789012:role/my-role',
        },
      })

      const {code, context} = await runCLI(['enable', '-f', 'my-func', '-r', 'us-east-1'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandWith(DeleteRolePolicyCommand, {
        RoleName: 'my-role',
        PolicyName: DENY_POLICY_NAME,
      })
      expect(context.stdout.toString()).toContain('Removed DenyCloudWatchLogs policy on role my-role')
    })

    test('--functions-regex without --region returns error', async () => {
      const {code, context} = await runCLI(['enable', '--functions-regex', 'my-func'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toContain('No default region specified')
    })

    test('--functions-regex containing ":" returns error', async () => {
      const {code, context} = await runCLI(['enable', '--functions-regex', 'arn:aws:lambda', '-r', 'us-east-1'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toContain('"--functions-regex" isn\'t meant to be used with ARNs')
    })

    test('dry-run returns 1 when function lookup fails', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:missing'})
        .rejects(new Error('Function not found'))

      const {code, context} = await runCLI([
        'enable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:missing',
        '--dry-run',
      ])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toContain('Failed processing')
    })
  })

  describe('disable', () => {
    const OLD_ENV = process.env
    beforeEach(() => {
      lambdaClientMock.reset()
      iamClientMock.reset()
      vi.resetModules()
      process.env = {}

      lambdaClientMock.on(ListFunctionsCommand).resolves({Functions: []})
      const noSuchEntity = Object.assign(new Error('Policy not found'), {name: 'NoSuchEntityException'})
      iamClientMock.on(GetRolePolicyCommand).rejects(noSuchEntity)
      iamClientMock.on(PutRolePolicyCommand).resolves({})
    })
    afterAll(() => {
      process.env = OLD_ENV
    })

    test('returns 1 when no functions are specified', async () => {
      const {code, context} = await runCLI(['disable'])
      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '[Error] No functions specified. Use -f, --function, or --functions-regex.\n'
      )
    })

    test('attaches deny policy for a single function (dry run)', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })

      const {code, context} = await runCLI([
        'disable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:my-func',
        '--dry-run',
      ])

      expect(code).toBe(0)
      expect(iamClientMock).not.toHaveReceivedCommand(PutRolePolicyCommand)
      expect(context.stdout.toString()).toBe(
        '\n[Dry Run] 🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '[Dry Run] Attach DenyCloudWatchLogs policy on role my-role for arn:aws:lambda:us-east-1:123456789012:function:my-func\n' +
          '\n✔ Successfully disabled CloudWatch Logs for 1 function.\n'
      )
    })

    test('attaches deny policy for a single function', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })

      const {code, context} = await runCLI(['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandWith(PutRolePolicyCommand, {
        RoleName: 'my-role',
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: getDenyPolicyDocument(['/aws/lambda/my-func']),
      })
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '✔ Attached DenyCloudWatchLogs policy on role my-role for arn:aws:lambda:us-east-1:123456789012:function:my-func\n' +
          '\n✔ Successfully disabled CloudWatch Logs for 1 function.\n'
      )
    })

    test('handles multiple functions across regions', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:func1'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:func1',
            FunctionName: 'func1',
            Role: 'arn:aws:iam::123456789012:role/role1',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:eu-west-1:123456789012:function:func2'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:eu-west-1:123456789012:function:func2',
            FunctionName: 'func2',
            Role: 'arn:aws:iam::123456789012:role/role2',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })

      const {code, context} = await runCLI([
        'disable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:func1',
        '-f',
        'arn:aws:lambda:eu-west-1:123456789012:function:func2',
      ])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandTimes(PutRolePolicyCommand, 2)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '✔ Attached DenyCloudWatchLogs policy on role role1 for arn:aws:lambda:us-east-1:123456789012:function:func1\n' +
          '✔ Attached DenyCloudWatchLogs policy on role role2 for arn:aws:lambda:eu-west-1:123456789012:function:func2\n' +
          '\n✔ Successfully disabled CloudWatch Logs for 2 functions.\n'
      )
    })

    test('dedupes functions sharing the same role into a single policy', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:func1'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:func1',
            FunctionName: 'func1',
            Role: 'arn:aws:iam::123456789012:role/shared-role',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:func2'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:func2',
            FunctionName: 'func2',
            Role: 'arn:aws:iam::123456789012:role/shared-role',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })

      const {code, context} = await runCLI([
        'disable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:func1',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:func2',
      ])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandTimes(PutRolePolicyCommand, 1)
      expect(iamClientMock).toHaveReceivedCommandWith(PutRolePolicyCommand, {
        RoleName: 'shared-role',
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: getDenyPolicyDocument(['/aws/lambda/func1', '/aws/lambda/func2']),
      })
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '✔ Attached DenyCloudWatchLogs policy on role shared-role for arn:aws:lambda:us-east-1:123456789012:function:func1, arn:aws:lambda:us-east-1:123456789012:function:func2\n' +
          '\n✔ Successfully disabled CloudWatch Logs for 2 functions.\n'
      )
    })

    test('merges with existing deny policy on the role', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:func2'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:func2',
            FunctionName: 'func2',
            Role: 'arn:aws:iam::123456789012:role/shared-role',
          },
        })
      iamClientMock.on(GetRolePolicyCommand).resolves({
        PolicyDocument: encodeURIComponent(getDenyPolicyDocument(['/aws/lambda/func1'])),
      })

      const {code} = await runCLI(['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:func2'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandWith(PutRolePolicyCommand, {
        RoleName: 'shared-role',
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: getDenyPolicyDocument(['/aws/lambda/func1', '/aws/lambda/func2']),
      })
    })

    test('uses custom log group from LoggingConfig', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
            LoggingConfig: {LogGroup: '/custom/my-app/logs'},
          },
        })

      const {code} = await runCLI(['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandWith(PutRolePolicyCommand, {
        RoleName: 'my-role',
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: getDenyPolicyDocument(['/custom/my-app/logs']),
      })
    })

    test('warns when function does not have the Datadog Extension layer', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
          },
        })

      const {code, context} = await runCLI(['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(0)
      const output = context.stdout.toString()
      expect(output).toContain('[Warning]')
      expect(output).toContain('does not have the Datadog Extension layer')
      expect(output).toContain('arn:aws:lambda:us-east-1:123456789012:function:my-func')
    })

    test('handles function not found error', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:missing'})
        .rejects(new Error('Function not found'))

      const {code, context} = await runCLI(['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:missing'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '[Error] Failed processing arn:aws:lambda:us-east-1:123456789012:function:missing: Error: Function not found\n' +
          '\n✖ Failed to disable CloudWatch Logs for 1 out of 1 function. See errors above for details.\n'
      )
    })

    test('handles IAM permission denied error', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/my-role',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })
      iamClientMock.on(PutRolePolicyCommand).rejects(new Error('Access Denied'))

      const {code, context} = await runCLI(['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '[Error] Failed processing role my-role (arn:aws:lambda:us-east-1:123456789012:function:my-func): Error: Access Denied\n' +
          '\n✖ Failed to disable CloudWatch Logs for 1 out of 1 function. See errors above for details.\n'
      )
    })

    test('supports --functions-regex', async () => {
      lambdaClientMock.on(ListFunctionsCommand).resolves({
        Functions: [
          {FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func-1', FunctionName: 'my-func-1'},
          {FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func-2', FunctionName: 'my-func-2'},
          {FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:other', FunctionName: 'other'},
        ],
      })
      lambdaClientMock.on(GetFunctionCommand).resolves({
        Configuration: {
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func-1',
          FunctionName: 'my-func-1',
          Role: 'arn:aws:iam::123456789012:role/my-role',
        },
      })

      const {code, context} = await runCLI(['disable', '--functions-regex', 'my-func', '-r', 'us-east-1'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommand(PutRolePolicyCommand)
      const output = context.stdout.toString()
      expect(output).toContain('Disabling CloudWatch Logs for Lambda functions')
      expect(output).toContain('Attached DenyCloudWatchLogs policy on role')
      expect(output).toContain('my-role')
    })

    test('returns error when both --function and --functions-regex are specified', async () => {
      const {code, context} = await runCLI([
        'disable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:my-func',
        '--functions-regex',
        'my-func',
        '-r',
        'us-east-1',
      ])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '[Error] "--functions" and "--functions-regex" should not be used at the same time.\n'
      )
    })

    test('extracts role name from ARN with path', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:my-func'})
        .resolves({
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
            FunctionName: 'my-func',
            Role: 'arn:aws:iam::123456789012:role/service-role/my-role',
            Layers: MOCK_EXTENSION_LAYER,
          },
        })

      const {code, context} = await runCLI(['disable', '-f', 'arn:aws:lambda:us-east-1:123456789012:function:my-func'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandWith(PutRolePolicyCommand, {
        RoleName: 'my-role',
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: getDenyPolicyDocument(['/aws/lambda/my-func']),
      })
      expect(context.stdout.toString()).toBe(
        '\n🐶 Disabling CloudWatch Logs for Lambda functions\n' +
          '✔ Attached DenyCloudWatchLogs policy on role my-role for arn:aws:lambda:us-east-1:123456789012:function:my-func\n' +
          '\n✔ Successfully disabled CloudWatch Logs for 1 function.\n'
      )
    })

    test('function names with --region (not ARNs)', async () => {
      lambdaClientMock.on(GetFunctionCommand, {FunctionName: 'my-func'}).resolves({
        Configuration: {
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func',
          FunctionName: 'my-func',
          Role: 'arn:aws:iam::123456789012:role/my-role',
        },
      })

      const {code, context} = await runCLI(['disable', '-f', 'my-func', '-r', 'us-east-1'])

      expect(code).toBe(0)
      expect(iamClientMock).toHaveReceivedCommandWith(PutRolePolicyCommand, {
        RoleName: 'my-role',
        PolicyName: DENY_POLICY_NAME,
        PolicyDocument: getDenyPolicyDocument(['/aws/lambda/my-func']),
      })
      expect(context.stdout.toString()).toContain('Attached DenyCloudWatchLogs policy on role my-role')
    })

    test('--functions-regex without --region returns error', async () => {
      const {code, context} = await runCLI(['disable', '--functions-regex', 'my-func'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toContain('No default region specified')
    })

    test('--functions-regex containing ":" returns error', async () => {
      const {code, context} = await runCLI(['disable', '--functions-regex', 'arn:aws:lambda', '-r', 'us-east-1'])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toContain('"--functions-regex" isn\'t meant to be used with ARNs')
    })

    test('dry-run returns 1 when function lookup fails', async () => {
      lambdaClientMock
        .on(GetFunctionCommand, {FunctionName: 'arn:aws:lambda:us-east-1:123456789012:function:missing'})
        .rejects(new Error('Function not found'))

      const {code, context} = await runCLI([
        'disable',
        '-f',
        'arn:aws:lambda:us-east-1:123456789012:function:missing',
        '--dry-run',
      ])

      expect(code).toBe(1)
      expect(context.stdout.toString()).toContain('Failed processing')
    })
  })
})
