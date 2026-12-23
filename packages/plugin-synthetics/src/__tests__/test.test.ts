vi.mock('@datadog/datadog-ci-base/helpers/request', async () => ({
  ...(await vi.importActual('@datadog/datadog-ci-base/helpers/request')),
  httpRequest: vi.fn(),
}))

import type {APIHelper} from '../api'
import type {InitialSummary} from '../utils/public'
import type {ProxyConfiguration} from '@datadog/datadog-ci-base/helpers/utils'

import {getRequestError} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import * as requestModule from '@datadog/datadog-ci-base/helpers/request'

import {apiConstructor} from '../api'
import {CiError} from '../errors'
import {ExecutionRule} from '../interfaces'
import * as mobile from '../mobile'
import {getTestAndOverrideConfig, getTestsFromSearchQuery, getTestsToTrigger, MAX_TESTS_TO_TRIGGER} from '../test'

import {getApiTest, getSummary, mockReporter} from './fixtures'

describe('getTestsFromSearchQuery', () => {
  it('should return an empty array if an empty string is given', async () => {
    const api = {
      searchTests: vi.fn().mockResolvedValue({tests: []}),
    }
    const config = {defaultTestOverrides: {}, testSearchQuery: ''}

    const result = await getTestsFromSearchQuery(api as any, config, mockReporter)

    expect(result).toEqual([])
  })

  it('should return an empty array if no tests are found', async () => {
    const api = {
      searchTests: vi.fn().mockResolvedValue({tests: []}),
    }
    const config = {defaultTestOverrides: {}, testSearchQuery: 'my search query'}

    const result = await getTestsFromSearchQuery(api as any, config, mockReporter)

    expect(result).toEqual([])
  })

  it('should send a legacy query unchanged and warn once', async () => {
    const api = {
      searchTests: vi.fn().mockResolvedValue({tests: [{public_id: 'aaa-bbb-ccc'}]}),
    }
    const reporter = {...mockReporter, log: vi.fn()}
    const config = {defaultTestOverrides: {}, testSearchQuery: 'tag:team:unicorn [TO_DELETE]'}

    const result = await getTestsFromSearchQuery(api as any, config, reporter)

    expect(api.searchTests).toHaveBeenCalledWith('tag:team:unicorn [TO_DELETE]')
    expect(reporter.log).toHaveBeenCalledTimes(1)
    expect(reporter.log.mock.calls[0][0]).toContain('use `tag:"team:unicorn"`')
    expect(reporter.log.mock.calls[0][0]).toContain('`[TO_DELETE]`: square brackets')
    expect(result).toEqual([{id: 'aaa-bbb-ccc', suite: 'Query: tag:team:unicorn [TO_DELETE]', testOverrides: {}}])
  })

  it('should send a valid query unchanged without warning', async () => {
    const api = {
      searchTests: vi.fn().mockResolvedValue({tests: []}),
    }
    const reporter = {...mockReporter, log: vi.fn()}
    const config = {defaultTestOverrides: {}, testSearchQuery: 'team:unicorn tag:"managedBy:terraform"'}

    await getTestsFromSearchQuery(api as any, config, reporter)

    expect(api.searchTests).toHaveBeenCalledWith('team:unicorn tag:"managedBy:terraform"')
    expect(reporter.log).not.toHaveBeenCalled()
  })
})

describe('getTestsToTrigger', () => {
  const apiConfiguration = {
    apiKey: '123',
    appKey: '123',
    baseIntakeUrl: 'baseintake',
    baseUnstableUrl: 'baseUnstable',
    baseV1Url: 'basev1',
    baseV2Url: 'basev2',
    proxyOpts: {protocol: 'http'} as ProxyConfiguration,
  }
  const api = apiConstructor(apiConfiguration)

  const fakeTests: {[id: string]: any} = {
    '123-456-789': {
      config: {request: {url: 'http://example.org/'}},
      name: 'Fake Test',
      public_id: '123-456-789',
      suite: 'Suite 1',
    },
    'mob-ile-tes': {
      config: {},
      name: 'Fake Mobile Test',
      options: {
        mobileApplication: {
          applicationId: 'appId',
          referenceId: 'versionId',
          referenceType: 'version',
        },
      },
      public_id: 'mob-ile-tes',
      suite: 'Suite 3',
      type: 'mobile',
    },
    'ski-ppe-d01': {
      config: {request: {url: 'http://example.org/'}},
      name: 'Skipped Fake Test',
      options: {ci: {executionRule: 'skipped'}},
      public_id: 'ski-ppe-d01',
      suite: 'Suite 3',
    },
  }

  beforeEach(() => {
    vi.mocked(requestModule.httpRequest).mockImplementation(((e: any) => {
      const publicId = e.url.slice(18)
      if (fakeTests[publicId]) {
        return Promise.resolve({data: fakeTests[publicId], status: 200, statusText: 'OK', headers: {}, config: e})
      }

      throw getRequestError(404, {errors: ['Not found']})
    }) as any)
  })

  test('only existing tests are returned', async () => {
    const triggerConfigs = [
      {suite: 'Suite 1', id: '123-456-789'},
      {suite: 'Suite 2', id: '987-654-321'},
      {suite: 'Suite 3', id: 'ski-ppe-d01'},
    ]
    const {testPlan, initialSummary} = await getTestsToTrigger(api, triggerConfigs, mockReporter)

    expect(testPlan.map((item) => item.test)).toStrictEqual([fakeTests['123-456-789'], fakeTests['ski-ppe-d01']])
    expect(testPlan.map((item) => item.testOverrides)).toStrictEqual([
      {public_id: '123-456-789', version: undefined},
      {public_id: 'ski-ppe-d01', version: undefined},
    ])

    const expectedSummary: InitialSummary = {
      criticalErrors: 0,
      expected: 0,
      failed: 0,
      failedNonBlocking: 0,
      passed: 0,
      previouslyPassed: 0,
      skipped: 1,
      testsNotAuthorized: new Set(),
      testsNotFound: new Set(['987-654-321']),
      timedOut: 0,
    }
    expect(initialSummary).toEqual(expectedSummary)
  })

  test('no tests triggered throws an error', async () => {
    await expect(getTestsToTrigger(api, [], mockReporter)).rejects.toEqual(new CiError('NO_TESTS_TO_RUN'))
  })

  describe('too many tests to trigger', () => {
    const fakeApi: APIHelper = {
      ...api,
      getTest: (id: string) => {
        if (id === 'missing') {
          throw new Error('Request error')
        }

        const test = {...getApiTest(id)}
        if (id === 'skipped') {
          test.options.ci = {executionRule: ExecutionRule.SKIPPED}
        }

        return Promise.resolve(test)
      },
    }

    test('trim and warn if from search', async () => {
      const tooManyTests = Array(MAX_TESTS_TO_TRIGGER + 10).fill({id: 'stu-vwx-yza'})
      const tests = await getTestsToTrigger(fakeApi, tooManyTests, mockReporter, true)
      expect(tests.testPlan.filter((item) => item.executionRule !== ExecutionRule.SKIPPED).length).toBe(
        MAX_TESTS_TO_TRIGGER
      )
      expect(mockReporter.initErrors).toMatchSnapshot()
    })

    test('fails outside of search', async () => {
      const tooManyTests = Array(MAX_TESTS_TO_TRIGGER + 10).fill({id: 'stu-vwx-yza'})
      await expect(getTestsToTrigger(fakeApi, tooManyTests, mockReporter, false)).rejects.toThrow(
        new CiError(
          'TOO_MANY_TESTS_TO_TRIGGER',
          `Cannot trigger more than ${MAX_TESTS_TO_TRIGGER} tests (received ${tooManyTests.length})`
        )
      )
    })

    test('does not account for skipped/not found tests outside of search', async () => {
      const tooManyTests = [...Array(MAX_TESTS_TO_TRIGGER).fill({id: 'stu-vwx-yza'}), {id: 'skipped'}, {id: 'missing'}]
      const tests = await getTestsToTrigger(fakeApi, tooManyTests, mockReporter, true)
      expect(tests.testPlan.filter((item) => item.executionRule !== ExecutionRule.SKIPPED).length).toBe(
        MAX_TESTS_TO_TRIGGER
      )
    })
  })

  test('call uploadApplicationAndOverrideConfig on mobile test', async () => {
    const spy = vi.spyOn(mobile, 'uploadMobileApplicationsAndUpdateOverrideConfigs').mockResolvedValue(undefined)
    const triggerConfigs = [
      {suite: 'Suite 1', id: '123-456-789'},
      {suite: 'Suite 3', id: 'mob-ile-tes'},
    ]

    await getTestsToTrigger(api, triggerConfigs, mockReporter)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe('getTestAndOverrideConfig', () => {
  const apiConfiguration = {
    apiKey: '123',
    appKey: '123',
    baseIntakeUrl: 'baseintake',
    baseUnstableUrl: 'baseUnstable',
    baseV1Url: 'basev1',
    baseV2Url: 'basev2',
    proxyOpts: {protocol: 'http'} as ProxyConfiguration,
  }
  const api = apiConstructor(apiConfiguration)

  test('Forbidden error when getting a test', async () => {
    vi.mocked(requestModule.httpRequest).mockImplementation(((_e: any) => {
      throw getRequestError(403, {message: 'Forbidden'})
    }) as any)

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}

    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary())).toStrictEqual({
      errorMessage: '[123-456-789] Test not authorized: could not query https://app.datadoghq.com/example\nForbidden',
    })
  })

  test('Passes when public ID is valid', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: {subtype: 'http', public_id: '123-456-789'},
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary())).toEqual(
      expect.objectContaining({test: expect.objectContaining({public_id: '123-456-789', subtype: 'http'})})
    )
  })

  test('Fails when public ID is NOT valid', async () => {
    const expectedError = new CiError('INVALID_CONFIG', `No valid public ID found in: \`a123-456-789\``)

    const triggerConfig = {suite: 'Suite 1', id: 'a123-456-789'}
    await expect(getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary())).rejects.toThrow(
      expectedError
    )
  })

  test('Version not found error when version is provided', async () => {
    vi.mocked(requestModule.httpRequest).mockImplementation(((e: any) => {
      if (e.url?.includes('/synthetics/tests/123-456-789/version_history/50')) {
        throw getRequestError(404, {errors: ['Version not found']})
      }

      return Promise.resolve({
        data: {subtype: 'http', public_id: '123-456-789'},
        status: 200,
        statusText: 'OK',
        headers: {},
        config: e,
      })
    }) as any)

    const triggerConfig = {id: '123-456-789', version: 50}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary())).toStrictEqual({
      errorMessage:
        '[123-456-789@50] Test version not found: query on https://app.datadoghq.com/example returned: "Version not found"',
    })
  })

  test('Passes when version exists and is provided', async () => {
    vi.mocked(requestModule.httpRequest).mockImplementation(((e: any) => {
      const data = e.url?.includes('/synthetics/tests/123-456-789/version_history/50')
        ? {}
        : {subtype: 'http', public_id: '123-456-789'}

      return Promise.resolve({data, status: 200, statusText: 'OK', headers: {}, config: e})
    }) as any)

    const triggerConfig = {id: '123-456-789', version: 50}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary())).toEqual(
      expect.objectContaining({test: expect.objectContaining({public_id: '123-456-789', subtype: 'http'})})
    )
  })

  test('Passes when the tunnel is enabled for HTTP test', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: {subtype: 'http', public_id: '123-456-789'},
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary(), true)).toEqual(
      expect.objectContaining({test: expect.objectContaining({public_id: '123-456-789', subtype: 'http'})})
    )
  })

  test('Passes when the tunnel is enabled for Browser test', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: {type: 'browser', public_id: '123-456-789'},
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary(), true)).toEqual(
      expect.objectContaining({test: expect.objectContaining({public_id: '123-456-789', type: 'browser'})})
    )
  })

  test('Passes when the tunnel is enabled for Multi step test with HTTP steps only', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: {
        type: 'api',
        subtype: 'multi',
        config: {steps: [{subtype: 'http'}, {subtype: 'http'}]},
        public_id: '123-456-789',
      },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary(), true)).toEqual(
      expect.objectContaining({
        test: expect.objectContaining({
          public_id: '123-456-789',
          type: 'api',
          subtype: 'multi',
          config: {steps: [{subtype: 'http'}, {subtype: 'http'}]},
        }),
      })
    )
  })

  test('Fails when the tunnel is enabled for an unsupported test type', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: {subtype: 'grpc', type: 'api', public_id: '123-456-789'},
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}
    await expect(() => getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary(), true)).rejects.toThrow(
      'The tunnel is only supported with HTTP API tests and Browser tests (public ID: 123-456-789, type: api, sub-type: grpc).'
    )
  })

  test('Fails when the tunnel is enabled for unsupported steps in a Multi step test', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: {
        type: 'api',
        subtype: 'multi',
        config: {steps: [{subtype: 'dns'}, {subtype: 'ssl'}, {subtype: 'http'}]},
        public_id: '123-456-789',
      },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}
    await expect(() => getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary(), true)).rejects.toThrow(
      'The tunnel is only supported with HTTP API tests and Browser tests (public ID: 123-456-789, type: api, sub-type: multi, step sub-types: [dns, ssl]).'
    )
  })

  test('Not found error when public ID is neither a test nor a suite', async () => {
    vi.mocked(requestModule.httpRequest).mockImplementation(((_e: any) => {
      throw getRequestError(404, {errors: ['Not found']})
    }) as any)

    const triggerConfig = {suite: 'Suite 1', id: '123-456-789'}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary())).toStrictEqual({
      errorMessage: '[123-456-789] Test not found: query on https://app.datadoghq.com/example returned: "Not found"',
    })
  })

  test('Resolves a Test Suite public ID as a suite placeholder', async () => {
    vi.mocked(requestModule.httpRequest).mockImplementation(((e: any) => {
      if (e.url?.includes('/synthetics/suites/aet-7st-a66')) {
        return Promise.resolve({
          data: {
            data: {
              id: 'aet-7st-a66',
              attributes: {
                name: 'User profile management',
                tests: [{public_id: 'gb2-jzk-t3k'}],
              },
            },
          },
          status: 200,
          statusText: 'OK',
          headers: {},
          config: e,
        })
      }

      throw getRequestError(404, {errors: ['Synthetics test not found']})
    }) as any)

    const triggerConfig = {suite: 'Suite 1', id: 'aet-7st-a66'}
    expect(await getTestAndOverrideConfig(api, triggerConfig, mockReporter, getSummary())).toEqual(
      expect.objectContaining({
        test: expect.objectContaining({
          public_id: 'aet-7st-a66',
          type: 'suite',
          name: 'User profile management',
          memberPublicIds: ['gb2-jzk-t3k'],
        }),
      })
    )
  })
})
