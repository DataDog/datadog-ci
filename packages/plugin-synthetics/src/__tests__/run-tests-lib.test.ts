/* oxlint-disable prefer-arrow/prefer-arrow-functions -- mocked constructors must be callable with `new` */
import fs from 'fs'
import os from 'os'

import type {Suite} from '../interfaces'

import {getRequestError, MOCK_BASE_URL} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import {RequestError} from '@datadog/datadog-ci-base/helpers/request'
import {thirdParty} from '@datadog/datadog-ci-base/helpers/request/third-party'
import * as ciUtils from '@datadog/datadog-ci-base/helpers/utils'

import * as api from '../api'
import * as batchUtils from '../batch'
import {CiError, CriticalError} from '../errors'
import {ExecutionRule} from '../interfaces'
import {DefaultReporter} from '../reporters/default'
import {JSONReporter} from '../reporters/json'
import {JUnitReporter} from '../reporters/junit'
import * as appUploadReporterModule from '../reporters/mobile/app-upload'
import * as runTests from '../run-tests-lib'
import * as testUtils from '../test'
import {Tunnel} from '../tunnel'
import * as internalUtils from '../utils/internal'
import * as utils from '../utils/public'

import {
  ciConfig,
  getApiResult,
  getApiTest,
  getMobileTest,
  MOBILE_PRESIGNED_URLS_PAYLOAD,
  mockReporter,
  mockServerTriggerResponse,
  mockTriggerInfo,
} from './fixtures'

describe('run-test', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(ciUtils, 'getConfig').mockImplementation(async () => ({}))
    process.env = {}
  })

  describe('executeTests', () => {
    test('should apply config override for tests triggered by public id', async () => {
      const getTestsToTriggersMock = vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [],
          initialSummary: utils.createInitialSummary(),
        })
      )
      vi.spyOn(batchUtils, 'runTests').mockResolvedValue(undefined as any)

      const startUrl = '{{PROTOCOL}}//myhost{{PATHNAME}}{{PARAMS}}'
      const locations = ['location1', 'location2']
      const userConfigOverride = {locations, startUrl}

      const apiHelper = {}

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => ({}) as any)

      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          defaultTestOverrides: userConfigOverride,
          publicIds: ['aaa-aaa-aaa', 'bbb-bbb-bbb'],
        })
      ).rejects.toThrow()
      expect(getTestsToTriggersMock).toHaveBeenCalledWith(
        apiHelper,
        expect.arrayContaining([
          expect.objectContaining({id: 'aaa-aaa-aaa', testOverrides: userConfigOverride}),
          expect.objectContaining({id: 'bbb-bbb-bbb', testOverrides: userConfigOverride}),
        ]),
        expect.anything(),
        false,
        false,
        false
      )
    })

    test('Use appropriate list of locations for tests triggered by public id', async () => {
      const getTestsToTriggersMock = vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [],
          initialSummary: utils.createInitialSummary(),
        })
      )

      const apiHelper = {}

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => ({}) as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          defaultTestOverrides: {locations: ['defaultTestOverrides-location-1']},
          publicIds: ['aaa-aaa-aaa', 'bbb-bbb-bbb'],
        })
      ).rejects.toThrow(new CiError('NO_TESTS_TO_RUN'))
      expect(getTestsToTriggersMock).toHaveBeenCalledWith(
        apiHelper,
        expect.arrayContaining([
          expect.objectContaining({id: 'aaa-aaa-aaa', testOverrides: {locations: ['defaultTestOverrides-location-1']}}),
          expect.objectContaining({id: 'bbb-bbb-bbb', testOverrides: {locations: ['defaultTestOverrides-location-1']}}),
        ]),
        expect.anything(),
        false,
        false,
        false
      )
    })

    test('should not wait for `skipped` only tests batch results', async () => {
      const getTestsToTriggersMock = vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [],
          initialSummary: utils.createInitialSummary(),
        })
      )

      const apiHelper = {}
      const configOverride = {executionRule: ExecutionRule.SKIPPED}

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => ({}) as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          defaultTestOverrides: configOverride,
          publicIds: ['aaa-aaa-aaa', 'bbb-bbb-bbb'],
        })
      ).rejects.toThrow(new CiError('NO_TESTS_TO_RUN'))
      expect(getTestsToTriggersMock).toHaveBeenCalledWith(
        apiHelper,
        expect.arrayContaining([
          expect.objectContaining({id: 'aaa-aaa-aaa', testOverrides: configOverride}),
          expect.objectContaining({id: 'bbb-bbb-bbb', testOverrides: configOverride}),
        ]),
        expect.anything(),
        false,
        false,
        false
      )
    })

    test('should not open tunnel if no test to run', async () => {
      const getTestsToTriggersMock = vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [],
          initialSummary: utils.createInitialSummary(),
        })
      )

      const apiHelper = {
        getTunnelPresignedURL: vi.fn(),
      }
      const configOverride = {executionRule: ExecutionRule.SKIPPED}
      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)

      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          defaultTestOverrides: configOverride,
          publicIds: ['aaa-aaa-aaa', 'bbb-bbb-bbb'],
          tunnel: true,
        })
      ).rejects.toThrow(new CiError('NO_TESTS_TO_RUN'))
      expect(getTestsToTriggersMock).toHaveBeenCalledWith(
        apiHelper,
        expect.arrayContaining([
          expect.objectContaining({id: 'aaa-aaa-aaa', testOverrides: configOverride}),
          expect.objectContaining({id: 'bbb-bbb-bbb', testOverrides: configOverride}),
        ]),
        expect.anything(),
        false,
        false,
        true
      )
      expect(apiHelper.getTunnelPresignedURL).not.toHaveBeenCalled()
    })

    test('open and close tunnel for successful runs', async () => {
      vi.spyOn(internalUtils, 'wait').mockImplementation(() => new Promise((res) => setTimeout(res, 10)))
      const startTunnelSpy = vi
        .spyOn(Tunnel.prototype, 'start')
        .mockImplementation(async () => ({host: 'host', id: 'id', privateKey: 'key'}))
      const stopTunnelSpy = vi.spyOn(Tunnel.prototype, 'stop')

      vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [
            {
              test: {options: {ci: {executionRule: ExecutionRule.BLOCKING}}, public_id: '123-456-789'} as any,
              testOverrides: {} as any,
              executionRule: ExecutionRule.BLOCKING,
            },
          ],
          initialSummary: utils.createInitialSummary(),
        })
      )

      vi.spyOn(batchUtils, 'runTests').mockResolvedValue(mockTriggerInfo)

      const apiHelper = {
        getBatch: () => ({results: []}),
        getTunnelPresignedURL: () => ({url: 'url'}),
        pollResults: () => [getApiResult('1', getApiTest())],
        triggerTests: () => mockServerTriggerResponse,
      }

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await runTests.executeTests(mockReporter, {
        ...ciConfig,
        failOnCriticalErrors: true,
        publicIds: ['123-456-789'],
        tunnel: true,
      })

      expect(startTunnelSpy).toHaveBeenCalledTimes(1)
      expect(stopTunnelSpy).toHaveBeenCalledTimes(1)
    })

    test(`403 in getTestsList throws AUTHORIZATION_ERROR`, async () => {
      const apiHelper = {
        searchTests: vi.fn(() => {
          throw getRequestError(403, {message: 'Some message'})
        }),
      }
      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          testSearchQuery: 'a-search-query',
        })
      ).rejects.toThrow(new CriticalError('AUTHORIZATION_ERROR', 'Some message'))
    })

    test(`502 in getTestsList throws UNAVAILABLE_TEST_CONFIG`, async () => {
      const apiHelper = {
        searchTests: vi.fn(() => {
          throw getRequestError(502, {message: 'Some message'})
        }),
      }
      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          testSearchQuery: 'a-search-query',
        })
      ).rejects.toThrow(new CriticalError('UNAVAILABLE_TEST_CONFIG', 'Some message'))
    })

    test(`403 in getTestsToTrigger is not a critical error`, async () => {
      const apiHelper = {
        getTest: vi.fn(() => {
          throw getRequestError(403, {errors: ['Some message']})
        }),
      }
      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          publicIds: ['aaa-aaa-aaa'],
        })
      ).rejects.toThrow(new CiError('NO_TESTS_TO_RUN'))
    })

    test(`502 in getTestsToTrigger throws UNAVAILABLE_TEST_CONFIG`, async () => {
      const apiHelper = {
        getTest: vi.fn(() => {
          throw getRequestError(502, {errors: ['Some message']})
        }),
      }
      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          publicIds: ['aaa-aaa-aaa'],
        })
      ).rejects.toThrow(
        new CriticalError(
          'UNAVAILABLE_TEST_CONFIG',
          'Failed to get test: query on https://app.datadoghq.com/example returned 502: "Some message"\n'
        )
      )
    })

    test('getTunnelPresignedURL throws', async () => {
      vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [
            {
              test: {options: {ci: {executionRule: ExecutionRule.BLOCKING}}, public_id: 'publicId'} as any,
              testOverrides: {} as any,
              executionRule: ExecutionRule.BLOCKING,
            },
          ],
          initialSummary: utils.createInitialSummary(),
        })
      )

      const apiHelper = {
        getTunnelPresignedURL: vi.fn(() => {
          throw getRequestError(502, {message: 'Server Error'})
        }),
      }

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          publicIds: ['aaa-aaa-aaa', 'bbb-bbb-bbb'],
          tunnel: true,
        })
      ).rejects.toThrow(new CriticalError('UNAVAILABLE_TUNNEL_CONFIG', 'Server Error'))
    })

    test('getMobileApplicationPresignedURLs throws', async () => {
      const mobileTest = getMobileTest()
      // use /dev/null to create a valid empty fs.ReadStream
      const testStream = fs.createReadStream(os.devNull)
      vi.spyOn(fs, 'createReadStream').mockReturnValue(testStream)

      const {AppUploadReporter} = await vi.importActual<typeof appUploadReporterModule>(
        '../reporters/mobile/app-upload'
      )
      vi.spyOn(appUploadReporterModule, 'AppUploadReporter').mockImplementation(function () {
        return new AppUploadReporter({stdout: {write: vi.fn()}} as any)
      })

      const apiHelper = {
        getTest: vi.fn(async () => mobileTest),
        getMobileApplicationPresignedURLs: vi.fn(() => {
          throw getRequestError(502, {message: 'Server Error'})
        }),
      }

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          defaultTestOverrides: {mobileApplicationVersionFilePath: 'filePath'},
          publicIds: [mobileTest.public_id],
        })
      ).rejects.toThrow('Failed to get presigned URL: could not query https://app.datadoghq.com/example')
    })

    test('uploadMobileApplicationPart throws', async () => {
      const mobileTest = getMobileTest()
      // use /dev/null to create a valid empty fs.ReadStream
      const testStream = fs.createReadStream(os.devNull)
      vi.spyOn(fs, 'createReadStream').mockReturnValue(testStream)

      const {AppUploadReporter} = await vi.importActual<typeof appUploadReporterModule>(
        '../reporters/mobile/app-upload'
      )
      vi.spyOn(appUploadReporterModule, 'AppUploadReporter').mockImplementation(function () {
        return new AppUploadReporter({stdout: {write: vi.fn()}} as any)
      })

      vi.spyOn(fs.promises, 'readFile').mockImplementation(async () => Buffer.from('aa'))

      const apiHelper = {
        getTest: vi.fn(async () => mobileTest),
        getMobileApplicationPresignedURLs: vi.fn(() => MOBILE_PRESIGNED_URLS_PAYLOAD),
        uploadMobileApplicationPart: vi.fn(() => {
          throw getRequestError(502, {message: 'Server Error'})
        }),
      }

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          defaultTestOverrides: {mobileApplicationVersionFilePath: 'filePath'},
          publicIds: [mobileTest.public_id],
        })
      ).rejects.toThrow('Failed to upload mobile application: could not query https://app.datadoghq.com/example')
    })

    test('runTests throws', async () => {
      vi.spyOn(Tunnel.prototype, 'start').mockImplementation(async () => ({host: 'host', id: 'id', privateKey: 'key'}))
      const stopTunnelSpy = vi.spyOn(Tunnel.prototype, 'stop')

      vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [
            {
              test: {options: {ci: {executionRule: ExecutionRule.BLOCKING}}, public_id: 'publicId'} as any,
              testOverrides: {public_id: 'publicId'} as any,
              executionRule: ExecutionRule.BLOCKING,
            },
          ],
          initialSummary: utils.createInitialSummary(),
        })
      )

      const apiHelper = {
        getTunnelPresignedURL: () => ({url: 'url'}),
        triggerTests: vi.fn(() => {
          throw getRequestError(502, {errors: ['Bad Gateway']})
        }),
      }

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          publicIds: ['aaa-aaa-aaa', 'bbb-bbb-bbb'],
          tunnel: true,
        })
      ).rejects.toThrow(
        new CriticalError(
          'TRIGGER_TESTS_FAILED',
          '[publicId] Failed to trigger tests: query on https://app.datadoghq.com/example returned 502: "Bad Gateway"\n'
        )
      )
      expect(stopTunnelSpy).toHaveBeenCalledTimes(1)
    })

    test('runTests throws with a hint when application keys are rejected', async () => {
      vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [
            {
              test: {options: {ci: {executionRule: ExecutionRule.BLOCKING}}, public_id: 'publicId'} as any,
              testOverrides: {public_id: 'publicId'} as any,
              executionRule: ExecutionRule.BLOCKING,
            },
          ],
          initialSummary: utils.createInitialSummary(),
        })
      )

      const apiHelper = {
        triggerTests: vi.fn(() => {
          // Body returned by the trigger endpoint when application keys are rejected.
          throw new RequestError(
            'Request failed with status code 403',
            {baseURL: MOCK_BASE_URL, url: thirdParty('example')},
            {
              data: {
                status: '403',
                code: 'access_token_required',
                title: 'Forbidden',
                detail:
                  "Application keys can't make this request. Use a personal or service access token, or OAuth, instead.",
              },
              status: 403,
              statusText: 'Forbidden',
            }
          )
        }),
      }

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(runTests.executeTests(mockReporter, {...ciConfig, publicIds: ['publicId']})).rejects.toThrow(
        new CriticalError(
          'TRIGGER_TESTS_FAILED',
          '[publicId] Failed to trigger tests: query on https://app.datadoghq.com/example returned 403: ' +
            '"Forbidden: Application keys can\'t make this request. Use a personal or service access token, or OAuth, instead."\n' +
            'Use a personal or service access token (PAT/SAT) instead of an application key: ' +
            'set it in DD_ACCESS_TOKEN or --accessToken, or in place of the application key in DD_APP_KEY. ' +
            'See https://docs.datadoghq.com/account_management/personal-access-tokens/\n'
        )
      )
    })

    test('waitForResults throws', async () => {
      const location = {
        display_name: 'us1',
        id: 1,
        is_active: true,
        name: 'us1',
        region: 'us1',
      }
      vi.spyOn(Tunnel.prototype, 'start').mockImplementation(async () => ({host: 'host', id: 'id', privateKey: 'key'}))
      const stopTunnelSpy = vi.spyOn(Tunnel.prototype, 'stop')
      vi.spyOn(testUtils, 'getTestsToTrigger').mockResolvedValue({
        testPlan: [
          {
            test: {options: {ci: {executionRule: ExecutionRule.BLOCKING}}, public_id: 'publicId'} as any,
            testOverrides: {} as any,
            executionRule: ExecutionRule.BLOCKING,
          },
        ],
        initialSummary: utils.createInitialSummary(),
      })
      vi.spyOn(batchUtils, 'runTests').mockResolvedValue({...mockTriggerInfo, locations: [location]})

      const apiHelper = {
        getBatch: () => ({results: []}),
        getTunnelPresignedURL: () => ({url: 'url'}),
        pollResults: vi.fn(() => {
          throw getRequestError(502, {errors: ['Bad Gateway']})
        }),
      }

      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)
      await expect(
        runTests.executeTests(mockReporter, {
          ...ciConfig,
          failOnCriticalErrors: true,
          publicIds: ['aaa-aaa-aaa', 'bbb-bbb-bbb'],
          tunnel: true,
        })
      ).rejects.toThrow(
        new CriticalError(
          'POLL_RESULTS_FAILED',
          'Failed to poll results: query on https://app.datadoghq.com/example returned 502: "Bad Gateway"\n'
        )
      )
      expect(stopTunnelSpy).toHaveBeenCalledTimes(1)
    })

    test('log when selective rerun is rate-limited', async () => {
      vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [
            {
              test: {options: {ci: {executionRule: ExecutionRule.BLOCKING}}, public_id: 'aaa-aaa-aaa'} as any,
              testOverrides: {} as any,
              executionRule: ExecutionRule.BLOCKING,
            },
          ],
          initialSummary: utils.createInitialSummary(),
        })
      )
      vi.spyOn(batchUtils, 'runTests').mockImplementation(async () => ({
        batchId: 'bid',
        locations: [],
        selectiveRerunRateLimited: true,
        testsNotAuthorized: new Set(),
      }))

      const apiHelper = {
        getBatch: () => ({results: []}),
        getTunnelPresignedURL: () => ({url: 'url'}),
        pollResults: () => [getApiResult('1', getApiTest())],
        triggerTests: () => mockServerTriggerResponse,
      }
      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)

      await runTests.executeTests(mockReporter, {
        ...ciConfig,
        publicIds: ['aaa-aaa-aaa'],
        selectiveRerun: true,
      })

      expect(mockReporter.error).toHaveBeenCalledWith(
        'The selective rerun feature was rate-limited. All tests will be re-run.\n\n'
      )
    })

    test('selective rerun defaults to undefined', async () => {
      vi.spyOn(testUtils, 'getTestsToTrigger').mockReturnValue(
        Promise.resolve({
          testPlan: [
            {
              test: {options: {ci: {executionRule: ExecutionRule.BLOCKING}}, public_id: 'aaa-aaa-aaa'} as any,
              testOverrides: {} as any,
              executionRule: ExecutionRule.BLOCKING,
            },
          ],
          initialSummary: utils.createInitialSummary(),
        })
      )

      const triggerTestsSpy = vi.fn(() => mockServerTriggerResponse)
      const apiHelper = {
        getBatch: () => ({results: []}),
        getTunnelPresignedURL: () => ({url: 'url'}),
        pollResults: () => [getApiResult('1', getApiTest())],
        triggerTests: triggerTestsSpy,
      }
      vi.spyOn(api, 'getApiHelper').mockImplementation(() => apiHelper as any)

      await runTests.executeTests(mockReporter, {
        ...ciConfig,
        publicIds: ['aaa-aaa-aaa'],
        // no `selectiveRerun` provided
      })

      expect(triggerTestsSpy).toHaveBeenCalledWith({
        tests: expect.any(Array),
        options: {
          batch_timeout: ciConfig.batchTimeout,
          selective_rerun: undefined,
        },
      })
    })
  })

  describe('executeWithDetails', () => {
    const testPlan = [
      {
        test: getApiTest('aaa-aaa-aaa'),
        testOverrides: {public_id: 'aaa-aaa-aaa'},
        executionRule: ExecutionRule.BLOCKING,
      },
    ]

    beforeEach(() => {
      vi.restoreAllMocks()
      vi.spyOn(api, 'getApiHelper').mockImplementation(
        () =>
          ({
            getSyntheticsOrgSettings: () => ({
              onDemandConcurrencyCap: 1,
            }),
          }) as any
      )
      vi.spyOn(batchUtils, 'runTests').mockResolvedValue(mockTriggerInfo)
      vi.spyOn(batchUtils, 'waitForResults').mockResolvedValue([])
      vi.spyOn(utils, 'renderResults').mockImplementation(vi.fn())
    })

    test('should call executeTests and renderResults', async () => {
      await runTests.executeWithDetails({}, {testPlan})
      expect(batchUtils.runTests).toHaveBeenCalled()
      expect(utils.renderResults).toHaveBeenCalled()
    })

    test('should extend config', async () => {
      const runConfig = {apiKey: 'apiKey', appKey: 'appKey'}
      await runTests.executeWithDetails(runConfig, {testPlan})
      expect(api.getApiHelper).toHaveBeenCalledWith(expect.objectContaining(runConfig))
    })

    test('should bypass files if suite is passed', async () => {
      const suites = [{content: {tests: [{id: 'aaa-aaa-aaa'}]}}]
      const getSuitesSpy = vi.spyOn(utils, 'getSuites')
      const getTestsToTriggerSpy = vi
        .spyOn(testUtils, 'getTestsToTrigger')
        .mockResolvedValue({testPlan, initialSummary: utils.createInitialSummary()})

      await runTests.executeWithDetails({}, {suites})

      expect(getSuitesSpy).not.toHaveBeenCalled()
      expect(getTestsToTriggerSpy.mock.calls[0][1]).toEqual([expect.objectContaining({id: 'aaa-aaa-aaa'})])
    })

    test('should return values returned by executeTests, and an exitCode', async () => {
      const returnValue = await runTests.executeWithDetails({}, {testPlan})
      expect(returnValue.results).toBeDefined()
      expect(returnValue.summary).toBeDefined()
      expect(returnValue.exitCode).toBeDefined()
    })

    describe('reporters', () => {
      beforeEach(() => {
        vi.spyOn(utils, 'getReporter').mockImplementation(vi.fn())
      })

      test('should use default reporter with empty config', async () => {
        await runTests.executeWithDetails({}, {testPlan})
        expect(utils.getReporter).toHaveBeenCalledWith(expect.arrayContaining([expect.any(DefaultReporter)]))
      })

      test('should use custom reporters', async () => {
        const CustomReporter = {}
        await runTests.executeWithDetails({}, {testPlan, reporters: ['junit', 'json', CustomReporter]})
        expect(utils.getReporter).toHaveBeenCalledWith(
          expect.arrayContaining([expect.any(JUnitReporter), expect.any(JSONReporter), CustomReporter])
        )
      })
    })
  })

  describe('execute', () => {
    const testPlan = [
      {
        test: getApiTest('aaa-aaa-aaa'),
        testOverrides: {public_id: 'aaa-aaa-aaa'},
        executionRule: ExecutionRule.BLOCKING,
      },
    ]

    beforeEach(() => {
      vi.restoreAllMocks()
      vi.spyOn(api, 'getApiHelper').mockImplementation(
        () => ({getSyntheticsOrgSettings: () => ({onDemandConcurrencyCap: 1})}) as any
      )
      vi.spyOn(batchUtils, 'runTests').mockResolvedValue(mockTriggerInfo)
      vi.spyOn(batchUtils, 'waitForResults').mockResolvedValue([])
      vi.spyOn(utils, 'renderResults').mockImplementation(vi.fn())
    })

    test('should call executeWithDetails', async () => {
      await runTests.execute({}, {testPlan})
      expect(batchUtils.runTests).toHaveBeenCalled()
      expect(utils.renderResults).toHaveBeenCalled()
    })

    test('should return the exitCode returned by executeWithDetails', async () => {
      const returnValue = await runTests.execute({}, {testPlan})
      expect(returnValue).toBe(0)
    })
  })

  describe('getTriggerConfigs', () => {
    beforeEach(() => {
      vi.restoreAllMocks()
    })

    const startUrl = 'fakeUrl'
    const locations = ['aws:ap-northeast-1']
    const conf1 = {
      tests: [{testOverrides: {deviceIds: ['chrome.laptop_large']}, id: 'abc-def-ghi'}],
    }
    const conf2 = {
      tests: [{testOverrides: {startUrl: 'someOtherFakeUrl'}, id: 'jkl-mno-pqr'}],
    }
    const fakeSuites = [
      {
        content: conf1,
        name: 'Suite 1',
      },
      {
        content: conf2,
        name: 'Suite 2',
      },
    ]
    const fakeApi = {
      searchTests: () => ({
        tests: [
          {
            public_id: 'stu-vwx-yza',
          },
        ],
      }),
    } as any

    test('should extend global config and execute all tests from test config files when no clue what to run', async () => {
      const getSuitesMock = vi.spyOn(utils, 'getSuites').mockResolvedValue(fakeSuites)
      const defaultTestOverrides = {locations, startUrl}

      await expect(
        runTests.getTriggerConfigs(fakeApi, {...ciConfig, defaultTestOverrides}, mockReporter)
      ).resolves.toEqual([
        {
          testOverrides: {deviceIds: ['chrome.laptop_large'], startUrl, locations},
          id: 'abc-def-ghi',
          suite: 'Suite 1',
        },
        {
          testOverrides: {startUrl: 'someOtherFakeUrl', locations},
          id: 'jkl-mno-pqr',
          suite: 'Suite 2',
        },
      ])

      expect(getSuitesMock).toHaveBeenCalledTimes(1)
      expect(getSuitesMock).toHaveBeenCalledWith('{,!(node_modules)/**/}*.synthetics.json', mockReporter)
    })

    test('should override and execute only publicIds that were defined in the global config', async () => {
      const getSuitesMock = vi.spyOn(utils, 'getSuites')
      const defaultTestOverrides = {locations, startUrl}

      await expect(
        runTests.getTriggerConfigs(
          fakeApi,
          {
            ...ciConfig,
            defaultTestOverrides,
            publicIds: ['abc-def-ghi', '123-456-789'],
          },
          mockReporter
        )
      ).resolves.toEqual([
        {
          testOverrides: {startUrl, locations},
          id: 'abc-def-ghi',
        },
        {
          testOverrides: {startUrl, locations},
          id: '123-456-789',
        },
      ])

      expect(getSuitesMock).toHaveBeenCalledTimes(0)
    })

    test('should override and execute only publicIds that were defined in the global config and use given globs', async () => {
      const getSuitesMock = vi.spyOn(utils, 'getSuites').mockResolvedValue(fakeSuites)
      const defaultTestOverrides = {locations, startUrl}
      const files = ['glob']

      await expect(
        runTests.getTriggerConfigs(
          fakeApi,
          {
            ...ciConfig,
            defaultTestOverrides,
            files,
            publicIds: ['abc-def-ghi'],
          },
          mockReporter
        )
      ).resolves.toEqual([
        {
          testOverrides: {startUrl, locations, deviceIds: ['chrome.laptop_large']},
          id: 'abc-def-ghi',
          suite: 'Suite 1',
        },
      ])

      expect(getSuitesMock).toHaveBeenCalledTimes(1)
      expect(getSuitesMock).toHaveBeenCalledWith('glob', mockReporter)
    })

    test('should search tests and extend global config', async () => {
      const getSuitesMock = vi.spyOn(utils, 'getSuites')
      const defaultTestOverrides = {locations, startUrl}
      const searchQuery = 'fake search'

      await expect(
        runTests.getTriggerConfigs(
          fakeApi,
          {
            ...ciConfig,
            defaultTestOverrides,
            testSearchQuery: searchQuery,
          },
          mockReporter
        )
      ).resolves.toEqual([
        {
          testOverrides: {locations, startUrl},
          id: 'stu-vwx-yza',
          suite: 'Query: fake search',
        },
      ])

      expect(getSuitesMock).toHaveBeenCalledTimes(0)
    })

    test('should not use testSearchQuery if global config has defined publicIds', async () => {
      const defaultTestOverrides = {startUrl}
      const searchQuery = 'fake search'

      await expect(
        runTests.getTriggerConfigs(
          fakeApi,
          {...ciConfig, defaultTestOverrides, publicIds: ['abc-def-ghi'], testSearchQuery: searchQuery},
          mockReporter
        )
      ).resolves.toEqual([
        {
          testOverrides: {startUrl},
          id: 'abc-def-ghi',
        },
      ])
    })

    test('should search tests with testSearchQuery and use given globs', async () => {
      const getSuitesMock = vi.spyOn(utils, 'getSuites').mockResolvedValue(fakeSuites)

      const defaultTestOverrides = {startUrl}
      const searchQuery = 'fake search'
      const files = ['glob']

      await expect(
        runTests.getTriggerConfigs(
          fakeApi,
          {
            ...ciConfig,
            defaultTestOverrides,
            files,
            testSearchQuery: searchQuery,
          },
          mockReporter
        )
      ).resolves.toEqual([
        {
          testOverrides: {startUrl},
          id: 'stu-vwx-yza',
          suite: 'Query: fake search',
        },
      ])

      expect(getSuitesMock).toHaveBeenCalledTimes(1)
      expect(getSuitesMock).toHaveBeenCalledWith('glob', mockReporter)
    })

    test('should use given globs to get tests list', async () => {
      const getSuitesMock = vi.spyOn(utils, 'getSuites').mockResolvedValue(fakeSuites)
      const defaultTestOverrides = {startUrl}
      const files = ['new glob', 'another one']

      await runTests.getTriggerConfigs(fakeApi, {...ciConfig, defaultTestOverrides, files}, mockReporter)

      expect(getSuitesMock).toHaveBeenCalledTimes(2)
      expect(getSuitesMock).toHaveBeenCalledWith('new glob', mockReporter)
      expect(getSuitesMock).toHaveBeenCalledWith('another one', mockReporter)
    })

    test('should return tests from provided suites with overrides', async () => {
      const getSuitesMock = vi.spyOn(utils, 'getSuites')
      const defaultTestOverrides = {startUrl}
      const files: string[] = []

      const tests = await runTests.getTriggerConfigs(
        fakeApi,
        {...ciConfig, defaultTestOverrides, files},
        mockReporter,
        fakeSuites
      )

      expect(tests).toEqual([
        {
          testOverrides: {deviceIds: ['chrome.laptop_large'], startUrl},
          id: conf1.tests[0].id,
          suite: fakeSuites[0].name,
        },
        {testOverrides: {startUrl: 'someOtherFakeUrl'}, id: conf2.tests[0].id, suite: fakeSuites[1].name},
      ])

      expect(getSuitesMock).toHaveBeenCalledTimes(0)
    })

    test('should merge getSuites and user provided suites', async () => {
      const userSuites = [fakeSuites[0]]
      const globSuites = [fakeSuites[1]]

      const getSuitesMock = vi.spyOn(utils, 'getSuites').mockResolvedValue(globSuites)
      const defaultTestOverrides = {startUrl}
      const files = ['glob']

      const tests = await runTests.getTriggerConfigs(
        fakeApi,
        {...ciConfig, defaultTestOverrides, files},
        mockReporter,
        userSuites
      )

      expect(tests).toEqual([
        {
          testOverrides: {deviceIds: ['chrome.laptop_large'], startUrl},
          id: conf1.tests[0].id,
          suite: fakeSuites[0].name,
        },
        {testOverrides: {startUrl: 'someOtherFakeUrl'}, id: conf2.tests[0].id, suite: fakeSuites[1].name},
      ])

      expect(getSuitesMock).toHaveBeenCalledTimes(1)
      expect(getSuitesMock).toHaveBeenCalledWith('glob', mockReporter)
    })

    test('should handle test configurations with the same test ID correctly', async () => {
      const suite: Suite = {
        name: 'Suite with duplicate IDs',
        content: {
          tests: [
            {
              id: 'abc-abc-abc',
              testOverrides: {
                allowInsecureCertificates: true,
                basicAuth: {username: 'test', password: 'test'},
                body: '{"fakeContent":true}',
                bodyType: 'application/json',
                cookies: 'name1=value1;name2=value2;',
                setCookies: 'name1=value1 \n name2=value2; Secure',
                defaultStepTimeout: 15,
                deviceIds: ['chrome.laptop_large'],
                executionRule: ExecutionRule.NON_BLOCKING,
                followRedirects: true,
                headers: {NEW_HEADER: 'NEW VALUE'},
                locations: ['aws:us-east-1'],
                mobileApplicationVersion: '01234567-8888-9999-abcd-efffffffffff',
                mobileApplicationVersionFilePath: 'path/to/application.apk',
                retry: {count: 2, interval: 300},
                testTimeout: 300,
                variables: {MY_VARIABLE: 'new title'},
              },
            },
            {
              id: 'abc-abc-abc',
              testOverrides: {
                executionRule: ExecutionRule.SKIPPED,
              },
            },
          ],
        },
      }
      vi.spyOn(utils, 'getSuites').mockResolvedValue([suite])

      const defaultTestOverrides = {locations: ['aws:us-east-1'], startUrl: 'fakeUrl'}

      await expect(
        runTests.getTriggerConfigs(fakeApi, {...ciConfig, defaultTestOverrides}, mockReporter)
      ).resolves.toEqual([
        {
          testOverrides: {
            allowInsecureCertificates: true,
            basicAuth: {username: 'test', password: 'test'},
            body: '{"fakeContent":true}',
            bodyType: 'application/json',
            cookies: 'name1=value1;name2=value2;',
            setCookies: 'name1=value1 \n name2=value2; Secure',
            defaultStepTimeout: 15,
            deviceIds: ['chrome.laptop_large'],
            executionRule: 'non_blocking',
            followRedirects: true,
            headers: {NEW_HEADER: 'NEW VALUE'},
            locations: ['aws:us-east-1'],
            mobileApplicationVersion: '01234567-8888-9999-abcd-efffffffffff',
            mobileApplicationVersionFilePath: 'path/to/application.apk',
            retry: {count: 2, interval: 300},
            testTimeout: 300,
            variables: {MY_VARIABLE: 'new title'},
            startUrl: 'fakeUrl',
          },
          id: 'abc-abc-abc',
          suite: 'Suite with duplicate IDs',
        },
        {
          testOverrides: {
            executionRule: 'skipped',
            startUrl: 'fakeUrl',
            locations: ['aws:us-east-1'],
          },
          id: 'abc-abc-abc',
          suite: 'Suite with duplicate IDs',
        },
      ])
    })

    test('should handle local test definitions', async () => {
      const localTestDefinition = getApiTest('bbb-bbb-bbb')
      const suite: Suite = {
        name: 'Suite with local test definitions',
        content: {
          tests: [
            {
              id: 'aaa-aaa-aaa',
              testOverrides: {
                startUrl: 'fakeUrl',
              },
            },
            {
              localTestDefinition,
              testOverrides: {
                startUrl: 'fakeUrl',
              },
            },
          ],
        },
      }
      vi.spyOn(utils, 'getSuites').mockResolvedValue([suite])

      await expect(runTests.getTriggerConfigs(fakeApi, ciConfig, mockReporter)).resolves.toEqual([
        {
          id: 'aaa-aaa-aaa',
          suite: 'Suite with local test definitions',
          testOverrides: {startUrl: 'fakeUrl'},
        },
        {
          localTestDefinition,
          suite: 'Suite with local test definitions',
          testOverrides: {startUrl: 'fakeUrl'},
        },
      ])
    })

    test('should handle local test definitions selected with publicIds', async () => {
      const localTestDefinition = getApiTest('bbb-bbb-bbb')
      const suite: Suite = {
        name: 'Suite with local test definitions',
        content: {
          tests: [
            {
              id: 'aaa-aaa-aaa',
              testOverrides: {
                startUrl: 'fakeUrl',
              },
            },
            {
              localTestDefinition,
              testOverrides: {
                startUrl: 'fakeUrl',
              },
            },
          ],
        },
      }
      vi.spyOn(utils, 'getSuites').mockResolvedValue([suite])

      await expect(
        runTests.getTriggerConfigs(fakeApi, {...ciConfig, files: ['glob'], publicIds: ['bbb-bbb-bbb']}, mockReporter)
      ).resolves.toEqual([
        {
          localTestDefinition,
          suite: 'Suite with local test definitions',
          testOverrides: {startUrl: 'fakeUrl'},
        },
      ])
    })
  })
})

describe('filterTestPlan', () => {
  const makeItem = (publicId: string, executionRule: ExecutionRule) => ({
    test: {public_id: publicId} as any,
    testOverrides: {} as any,
    executionRule,
  })

  const blocking = makeItem('aaa', ExecutionRule.BLOCKING)
  const nonBlocking = makeItem('bbb', ExecutionRule.NON_BLOCKING)
  const skipped = makeItem('ccc', ExecutionRule.SKIPPED)

  const makeSummary = (overrides = {}) => ({
    ...utils.createInitialSummary(),
    testsNotFound: new Set(['missing-test']),
    testsNotAuthorized: new Set(['forbidden-test']),
    skipped: 1,
    ...overrides,
  })

  test('filters items by predicate', () => {
    const {testPlan} = utils.filterTestPlan(
      [blocking, nonBlocking, skipped],
      makeSummary(),
      (item) => item.executionRule === ExecutionRule.BLOCKING
    )
    expect(testPlan).toEqual([blocking])
  })

  test('adjusts skipped count based on filtered plan', () => {
    const {initialSummary} = utils.filterTestPlan(
      [blocking, skipped],
      makeSummary({skipped: 1}),
      (item) => item.executionRule !== ExecutionRule.SKIPPED
    )
    expect(initialSummary.skipped).toBe(0)
  })

  test('preserves testsNotFound and testsNotAuthorized', () => {
    const original = makeSummary()
    const {initialSummary} = utils.filterTestPlan(
      [blocking, nonBlocking],
      original,
      (item) => item.executionRule === ExecutionRule.BLOCKING
    )
    expect(initialSummary.testsNotFound).toBe(original.testsNotFound)
    expect(initialSummary.testsNotAuthorized).toBe(original.testsNotAuthorized)
  })

  test('returns empty plan when no items match', () => {
    const {testPlan, initialSummary} = utils.filterTestPlan([blocking, nonBlocking], makeSummary(), () => false)
    expect(testPlan).toEqual([])
    expect(initialSummary.skipped).toBe(0)
  })
})
