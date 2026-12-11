vi.mock('@datadog/datadog-ci-base/helpers/request', async () => ({
  ...(await vi.importActual('@datadog/datadog-ci-base/helpers/request')),
  httpRequest: vi.fn(),
}))

import {createServer} from 'http'

import type {PollResult, RawPollResult, ServerResult, ServerTrigger, Test, TestPayload} from '../interfaces'
import type {RecursivePartial} from '../utils/internal'
import type {AddressInfo} from 'net'

import {getRequestError, MOCK_BASE_URL} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import * as requestModule from '@datadog/datadog-ci-base/helpers/request'
import {RequestError} from '@datadog/datadog-ci-base/helpers/request'
import {thirdParty} from '@datadog/datadog-ci-base/helpers/request/third-party'

import {apiConstructor, extractUnauthorizedTestPublicIds, formatBackendErrors, getApiHelper} from '../api'
import {ExecutionRule} from '../interfaces'
import {MAX_TESTS_TO_TRIGGER} from '../test'
import * as internalUtils from '../utils/internal'

import {
  ciConfig,
  getApiTest,
  getSyntheticsProxy,
  MOBILE_PRESIGNED_URLS_PAYLOAD,
  MOBILE_PRESIGNED_UPLOAD_PARTS,
  mockSearchResponse,
  mockServerTriggerResponse,
  APP_UPLOAD_POLL_RESULTS,
  getMockApiConfiguration,
} from './fixtures'

describe('dd-api', () => {
  afterEach(() => vi.clearAllMocks())

  const apiConfiguration = getMockApiConfiguration()
  const LOCATION = {
    display_name: 'fake location',
    id: 42,
    is_active: true,
    name: 'fake-loc',
    region: 'fake-region',
  }
  const RESULT_ID = '123'
  const BATCH_ID = 'bid'
  const API_TEST = getApiTest('abc-def-ghi')
  const POLL_RESULTS: PollResult[] = [
    {
      test_type: 'api',
      test: API_TEST as RecursivePartial<Test>,
      result: {
        id: RESULT_ID,
        finished_at: 0,
      } as unknown as ServerResult,
      resultID: RESULT_ID,
    },
  ]
  const RAW_POLL_RESULTS: RawPollResult = {
    data: [
      {
        type: 'result',
        attributes: POLL_RESULTS[0],
        id: RESULT_ID,
        relationships: {
          test: {
            data: {id: 'abc-def-ghi', type: 'test'},
          },
        },
      },
    ],
    included: [
      {
        id: 'abc-def-ghi',
        type: 'test',
        attributes: {
          ...API_TEST,
          config: {
            ...API_TEST.config,
            request: {
              ...API_TEST.config.request,
              dns_server: API_TEST.config.request?.dnsServer,
            },
          },
        },
      },
    ],
  }
  const MOBILE_RAW_POLL_RESULTS: RawPollResult = {
    data: [
      {
        ...RAW_POLL_RESULTS.data[0],
        attributes: {
          ...POLL_RESULTS[0],
          test_type: 'mobile',
        },
      },
    ],
    included: [
      {
        ...RAW_POLL_RESULTS.included[0],
        attributes: {
          ...RAW_POLL_RESULTS.included[0].attributes,
          config: {}, // Mobile tests do not have a `request` object.
        },
      },
    ],
  }
  const TRIGGERED_TEST_ID = 'fakeId'
  const TRIGGER_RESULTS: ServerTrigger = {
    batch_id: BATCH_ID,
    locations: [LOCATION],
  }
  const PRESIGNED_URL_PAYLOAD = {
    url: 'wss://presigned.url',
  }

  test('should get results from api', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: RAW_POLL_RESULTS,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const results = await api.pollResults([RESULT_ID])
    expect(results[0].resultID).toBe(RESULT_ID)
  })

  test('should get mobile results from api', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: MOBILE_RAW_POLL_RESULTS,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const results = await api.pollResults([RESULT_ID])
    expect(results[0].resultID).toBe(RESULT_ID)
  })

  test('should trigger tests using api', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: TRIGGER_RESULTS,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const {triggerTests} = api
    const tests: TestPayload[] = [{public_id: TRIGGERED_TEST_ID, executionRule: ExecutionRule.BLOCKING}]
    const {batch_id: batchId} = await triggerTests({tests})
    expect(batchId).toBe(BATCH_ID)
  })

  describe('Retry policy', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.restoreAllMocks()
      vi.clearAllMocks()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    const MIN_ATTEMPTS = 1
    const MAX_ATTEMPTS = 4 // `MAX_RETRIES` + 1

    const fastForwardRetries = async () => {
      for (let i = 1; i <= MAX_ATTEMPTS - 1; i++) {
        // Skip the `setTimeout` in `await wait(waiter)`.
        vi.runOnlyPendingTimers()
        // Wait for the retry to happen, and for the next `setTimeout`.
        // This is used to flush promises, and requires `nextTick` not to be faked.
        await new Promise(process.nextTick)
      }
    }

    const api = apiConstructor(apiConfiguration)

    const cases = [
      {
        makeApiRequest: () => api.getBatch('batch-id'),
        name: 'get batch' as const,
        shouldBeRetriedOn404: true,
        shouldBeRetriedOn429: true,
        shouldBeRetriedOn5xx: true,
      },
      {
        makeApiRequest: () =>
          api.getMobileApplicationPresignedURLs('applicationId', 1025, MOBILE_PRESIGNED_UPLOAD_PARTS),
        name: 'get presigned url' as const,
        shouldBeRetriedOn404: false,
        shouldBeRetriedOn429: false,
        shouldBeRetriedOn5xx: true,
      },
      {
        makeApiRequest: () => api.getTunnelPresignedURL(['test-id']),
        name: 'get presigned url' as const,
        shouldBeRetriedOn404: false,
        shouldBeRetriedOn429: false,
        shouldBeRetriedOn5xx: true,
      },
      {
        makeApiRequest: () => api.getTest('public-id'),
        name: 'get test' as const,
        shouldBeRetriedOn404: false,
        shouldBeRetriedOn429: true,
        shouldBeRetriedOn5xx: true,
      },
      {
        makeApiRequest: () => api.pollResults(['result-id']),
        name: 'poll results' as const,
        shouldBeRetriedOn404: true,
        shouldBeRetriedOn429: true,
        shouldBeRetriedOn5xx: true,
      },
      {
        makeApiRequest: () => api.searchTests('search query'),
        name: 'search tests' as const,
        shouldBeRetriedOn404: false,
        shouldBeRetriedOn429: false,
        shouldBeRetriedOn5xx: true,
      },
      {
        makeApiRequest: () =>
          api.triggerTests({tests: [{public_id: '123-456-789', executionRule: ExecutionRule.NON_BLOCKING}]}),
        name: 'trigger tests' as const,
        shouldBeRetriedOn404: false,
        shouldBeRetriedOn429: true,
        shouldBeRetriedOn5xx: true,
      },
      {
        makeApiRequest: () => api.getSyntheticsOrgSettings(),
        name: 'get settings' as const,
        shouldBeRetriedOn404: false,
        shouldBeRetriedOn429: false,
        shouldBeRetriedOn5xx: true,
      },
    ]

    test.each(cases)(
      'should retry "$name" request (HTTP 404: $shouldBeRetriedOn404, HTTP 429: $shouldBeRetriedOn429, HTTP 5xx: $shouldBeRetriedOn5xx)',
      async ({makeApiRequest, shouldBeRetriedOn404, shouldBeRetriedOn429, shouldBeRetriedOn5xx}) => {
        const serverError = new RequestError('Server Error', {})

        const requestMock = vi.mocked(requestModule.httpRequest)
        requestMock.mockImplementation(() => {
          throw serverError
        })

        {
          serverError.response = {status: 404, statusText: '', data: undefined}

          const requestPromise = makeApiRequest()
          await fastForwardRetries()
          await expect(requestPromise).rejects.toThrow('Server Error')

          expect(requestMock).toHaveBeenCalledTimes(shouldBeRetriedOn404 ? MAX_ATTEMPTS : MIN_ATTEMPTS)
        }

        requestMock.mockClear()

        {
          serverError.response = {status: 429, statusText: '', data: undefined}

          const requestPromise = makeApiRequest()
          await fastForwardRetries()
          await expect(requestPromise).rejects.toThrow('Server Error')

          expect(requestMock).toHaveBeenCalledTimes(shouldBeRetriedOn429 ? MAX_ATTEMPTS : MIN_ATTEMPTS)
        }

        requestMock.mockClear()

        {
          serverError.response = {status: 502, statusText: '', data: undefined}

          const requestPromise = makeApiRequest()
          await fastForwardRetries()
          await expect(requestPromise).rejects.toThrow('Server Error')

          expect(requestMock).toHaveBeenCalledTimes(shouldBeRetriedOn5xx ? MAX_ATTEMPTS : MIN_ATTEMPTS)
        }
      }
    )

    test('should retry when socket hangs up', async () => {
      // undici's fetch needs real I/O, fake timers cause it to hang
      vi.useRealTimers()
      vi.mocked(requestModule.httpRequest).mockImplementation(
        (await vi.importActual<typeof requestModule>('@datadog/datadog-ci-base/helpers/request')).httpRequest
      )
      vi.spyOn(internalUtils, 'wait').mockResolvedValue(undefined)

      const requestSpy = vi.fn()

      const server = createServer((_, res) => {
        // ECONNRESET: socket hang up
        res.socket?.destroy()
        requestSpy()
      })

      server.listen()

      const {port} = server.address() as AddressInfo

      const localApi = apiConstructor({
        ...apiConfiguration,
        baseV1Url: `http://127.0.0.1:${port}`,
        baseV2Url: `http://127.0.0.1:${port}`,
      })

      await expect(localApi.getSyntheticsOrgSettings).rejects.toThrow('other side closed')

      expect(requestSpy).toHaveBeenCalledTimes(MAX_ATTEMPTS)

      server.close()
    })
  })

  test('should get a mobile application presigned URL from api', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: MOBILE_PRESIGNED_URLS_PAYLOAD,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const {getMobileApplicationPresignedURLs} = api
    const result = await getMobileApplicationPresignedURLs('applicationId', 1025, MOBILE_PRESIGNED_UPLOAD_PARTS)
    expect(result).toEqual(MOBILE_PRESIGNED_URLS_PAYLOAD)
  })

  test('should get a tunnel presigned URL from api', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: PRESIGNED_URL_PAYLOAD,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const {getTunnelPresignedURL} = api
    const {url} = await getTunnelPresignedURL([TRIGGERED_TEST_ID])
    expect(url).toEqual(PRESIGNED_URL_PAYLOAD.url)
  })

  test('should upload a mobile application with a presigned URL', async () => {
    const httpRequestMock = vi.mocked(requestModule.httpRequest)
    httpRequestMock.mockResolvedValue({
      data: {},
      status: 200,
      headers: {etag: '"123"'},
      statusText: 'OK',
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const {uploadMobileApplicationPart} = api
    const result = await uploadMobileApplicationPart(
      MOBILE_PRESIGNED_UPLOAD_PARTS,
      MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params
    )

    expect(result).toEqual([
      {ETag: '123', PartNumber: 1},
      {ETag: '123', PartNumber: 2},
    ])

    const callArg = httpRequestMock.mock.calls[0][0]
    expect(callArg.url).toBe(MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.urls[1])
    expect(httpRequestMock).toHaveBeenCalledTimes(MOBILE_PRESIGNED_UPLOAD_PARTS.length)
  })

  test.each<[string, {accessToken?: string; apiKey: string; appKey: string}]>([
    ['an access token only', {apiKey: '', appKey: '', accessToken: 'access-token'}],
    ['an API key and an application key', {apiKey: 'api-key', appKey: 'app-key'}],
  ])('should not send Datadog credentials to presigned upload URLs with %s', async (_, credentials) => {
    const httpRequestMock = vi.mocked(requestModule.httpRequest)
    httpRequestMock.mockResolvedValue({
      data: {},
      status: 200,
      headers: {etag: '"123"'},
      statusText: 'OK',
      config: {},
    })
    const proxyOpts = {protocol: 'http', host: '127.0.0.1', port: 8126} as const
    const api = apiConstructor({...apiConfiguration, ...credentials, proxyOpts})

    await api.uploadMobileApplicationPart(
      MOBILE_PRESIGNED_UPLOAD_PARTS,
      MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params
    )
    await api.getTest('abc-def-ghi')

    const uploadCalls = httpRequestMock.mock.calls
      .slice(0, MOBILE_PRESIGNED_UPLOAD_PARTS.length)
      .map(([config]) => config)
    const datadogCall = httpRequestMock.mock.calls[MOBILE_PRESIGNED_UPLOAD_PARTS.length][0]
    for (const config of uploadCalls) {
      expect(config.headers).not.toHaveProperty('Authorization')
      expect(config.headers).not.toHaveProperty('DD-API-KEY')
      expect(config.headers).not.toHaveProperty('DD-APPLICATION-KEY')
      expect(config.headers).toHaveProperty('Content-MD5')
      // Same proxy settings as the Datadog API requests.
      expect(config.dispatcher).toBeDefined()
      expect(config.dispatcher).toBe(datadogCall.dispatcher)
    }
    // The Datadog API requests still authenticate.
    expect(Object.keys(datadogCall.headers ?? {})).toEqual(
      expect.arrayContaining(credentials.accessToken ? ['Authorization'] : ['DD-API-KEY', 'DD-APPLICATION-KEY'])
    )
  })

  test('should return empty ETag when doing azure part upload', async () => {
    const httpRequestMock = vi.mocked(requestModule.httpRequest)
    httpRequestMock.mockResolvedValue({data: {}, status: 200, headers: {}, statusText: 'OK', config: {}})
    const api = apiConstructor(apiConfiguration)
    const {uploadMobileApplicationPart} = api

    const urls = {
      1: 'https://myaccount.blob.core.windows.net/mycontainer/myblob1',
      2: 'https://myaccount.blob.core.windows.net/mycontainer/myblob2',
    }

    const result = await uploadMobileApplicationPart(MOBILE_PRESIGNED_UPLOAD_PARTS, {
      ...MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params,
      // override fixture with azure urls
      urls,
    })

    expect(result).toEqual([
      {ETag: '', PartNumber: 1},
      {ETag: '', PartNumber: 2},
    ])

    const callArg = httpRequestMock.mock.calls[0][0]
    expect(callArg.url).toBe(urls[1])
    expect(httpRequestMock).toHaveBeenCalledTimes(MOBILE_PRESIGNED_UPLOAD_PARTS.length)
  })

  test('should complete presigned mobile application upload', async () => {
    const jobId = 'fake_job_id'
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: {job_id: jobId},
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const {completeMultipartMobileApplicationUpload} = api

    const appId = 'appId123'
    const partUploadResponses = Object.keys(MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.urls).map(
      (partNumber) => ({
        PartNumber: Number(partNumber),
        ETag: 'etag',
      })
    )

    const result = await completeMultipartMobileApplicationUpload(
      appId,
      MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.upload_id,
      MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.key,
      partUploadResponses
    )

    expect(result).toBe(jobId)
  })

  test('should poll for app upload validation', async () => {
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: APP_UPLOAD_POLL_RESULTS,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })
    const api = apiConstructor(apiConfiguration)
    const {pollMobileApplicationUploadResponse} = api

    const jobId = 'jobId'

    const appUploadResult = await pollMobileApplicationUploadResponse(jobId)

    expect(appUploadResult).toEqual(APP_UPLOAD_POLL_RESULTS)
  })

  test('should perform search with expected parameters', async () => {
    const httpRequestMock = vi.mocked(requestModule.httpRequest)
    httpRequestMock.mockResolvedValue({
      data: {tests: []},
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const {searchTests} = apiConstructor(apiConfiguration)

    await expect(searchTests('tag:("test") creator:("Me") ???')).resolves.toEqual({tests: []})
    expect(httpRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        params: {
          count: MAX_TESTS_TO_TRIGGER + 1,
          text: 'tag:("test") creator:("Me") ???',
        },
      })
    )
  })

  test('should receive settings', async () => {
    const settings = {onDemandConcurrencyCap: 10}
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      data: settings,
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    })

    const {getSyntheticsOrgSettings: getSettings} = apiConstructor(apiConfiguration)

    await expect(getSettings()).resolves.toEqual(settings)
  })

  describe('proxy configuration', () => {
    const tests = [{public_id: '123-456-789', executionRule: ExecutionRule.NON_BLOCKING}]
    let initialHttpProxyEnv: string | undefined

    beforeAll(() => {
      initialHttpProxyEnv = process.env.HTTP_PROXY
    })

    afterAll(() => {
      if (initialHttpProxyEnv !== undefined) {
        process.env.HTTP_PROXY = initialHttpProxyEnv
      } else {
        delete process.env.HTTP_PROXY
      }
    })

    beforeEach(async () => {
      delete process.env.HTTP_PROXY
      const actual = await vi.importActual<typeof requestModule>('@datadog/datadog-ci-base/helpers/request')
      vi.mocked(requestModule.httpRequest).mockImplementation(actual.httpRequest)
    })

    test('use proxy defined in configuration', async () => {
      const {close: proxyClose, config: proxyOpts, calls} = getSyntheticsProxy()

      try {
        const proxyApiConfiguration = {
          ...apiConfiguration,
          proxyOpts,
        }

        const api = apiConstructor(proxyApiConfiguration)

        const searchOutput = await api.searchTests('tag:test')
        expect(searchOutput).toEqual(mockSearchResponse)
        expect(calls.search).toHaveBeenCalled()

        const tunnelOutput = await api.getTunnelPresignedURL(['123-456-789'])
        expect(tunnelOutput).toEqual({url: expect.stringContaining('ws://127.0.0.1:')})
        expect(calls.presignedUrl).toHaveBeenCalled()

        const testOutput = await api.getTest('123-456-789')
        expect(testOutput).toEqual(getApiTest('123-456-789'))
        expect(calls.get).toHaveBeenCalled()

        const triggerOutput = await api.triggerTests({tests})
        expect(triggerOutput).toEqual(mockServerTriggerResponse)
        expect(calls.trigger).toHaveBeenCalledWith({tests})
      } finally {
        await proxyClose()
      }
    })

    test('use proxy defined in environment variable', async () => {
      const {close: proxyClose, config: proxyOpts, calls} = getSyntheticsProxy()
      process.env.HTTP_PROXY = `http://localhost:${proxyOpts.port}`

      try {
        const api = apiConstructor(apiConfiguration)

        const searchOutput = await api.searchTests('tag:test')
        expect(searchOutput).toEqual(mockSearchResponse)
        expect(calls.search).toHaveBeenCalled()

        const triggerOutput = await api.triggerTests({tests})
        expect(triggerOutput).toEqual(mockServerTriggerResponse)
        expect(calls.trigger).toHaveBeenCalledWith({tests})
      } finally {
        await proxyClose()
      }
    })

    test('use configuration proxy over environment variable', async () => {
      const {close: proxyClose, config: proxyOpts, calls} = getSyntheticsProxy()
      process.env.HTTP_PROXY = 'http://inexistanthost/'

      try {
        const proxyApiConfiguration = {
          ...apiConfiguration,
          proxyOpts,
        }
        const api = apiConstructor(proxyApiConfiguration)

        const triggerOutput = await api.triggerTests({tests})
        expect(triggerOutput).toEqual(mockServerTriggerResponse)
        expect(calls.trigger).toHaveBeenCalledWith({tests})
      } finally {
        await proxyClose()
      }
    })
  })
})

describe('getApiHelper', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  test('should throw an error if API or Application key are undefined', async () => {
    process.env = {}

    expect(() => getApiHelper(ciConfig)).toThrow(
      expect.objectContaining({code: 'MISSING_APP_KEY', message: expect.stringContaining('App key is required.')})
    )
    expect(() => getApiHelper(ciConfig)).toThrow('or an API key and an application key')

    expect(() => getApiHelper({...ciConfig, appKey: 'fakeappkey'})).toThrow(
      expect.objectContaining({code: 'MISSING_API_KEY', message: expect.stringContaining('API key is required.')})
    )
  })

  test('should only send a bearer token when an access token is set', async () => {
    process.env = {}
    vi.mocked(requestModule.httpRequest).mockResolvedValue({
      config: {},
      data: getApiTest('123-456-789'),
      headers: {},
      status: 200,
      statusText: 'OK',
    })

    const apiHelper = getApiHelper({...ciConfig, accessToken: 'access-token', apiKey: '', appKey: 'ignored-app-key'})
    await apiHelper.getTest('123-456-789')

    expect(vi.mocked(requestModule.httpRequest).mock.calls[0][0].headers).toStrictEqual({
      Authorization: 'Bearer access-token',
    })
  })
})

describe('formatBackendErrors', () => {
  test('backend error - no error', () => {
    const backendError = getRequestError(500, {errors: []})
    expect(formatBackendErrors(backendError)).toBe('error querying https://app.datadoghq.com/example')
  })

  test('backend error - single error', () => {
    const backendError = getRequestError(500, {errors: ['single error']})
    expect(formatBackendErrors(backendError)).toBe(
      'query on https://app.datadoghq.com/example returned 500: "single error"'
    )
  })

  test('backend error - multiple errors', () => {
    const backendError = getRequestError(500, {errors: ['error 1', 'error 2']})
    expect(formatBackendErrors(backendError)).toBe(
      'query on https://app.datadoghq.com/example returned 500:\n  - error 1\n  - error 2'
    )
  })

  test('not a backend error', () => {
    const requestError = getRequestError(403, {message: 'Forbidden'})
    expect(formatBackendErrors(requestError)).toBe('could not query https://app.datadoghq.com/example\nForbidden')
  })

  test('missing scope error', () => {
    const requestError = getRequestError(403, {errors: ['Forbidden', 'Failed permission authorization checks']})
    expect(formatBackendErrors(requestError, 'synthetics_default_settings_read')).toBe(
      'query on https://app.datadoghq.com/example returned 403:\n  - Forbidden\n  - Failed permission authorization checks\nIs the App key granted the synthetics_default_settings_read scope?'
    )
  })

  describe('JSON:API errors', () => {
    const accessTokenRequiredError = {
      status: '403',
      code: 'access_token_required',
      title: 'Forbidden',
      detail: "Application keys can't make this request. Use a personal or service access token, or OAuth, instead.",
    }
    const accessTokenRequiredHint =
      'Use a personal or service access token (PAT/SAT) instead of an application key: ' +
      'set it in DD_ACCESS_TOKEN or --accessToken, or in place of the application key in DD_APP_KEY. ' +
      'See https://docs.datadoghq.com/account_management/personal-access-tokens/'

    const getJsonApiRequestError = (status: number, data: unknown) =>
      new RequestError(
        `Request failed with status code ${status}`,
        {baseURL: MOCK_BASE_URL, url: thirdParty('example')},
        {data, status, statusText: ''}
      )

    test('single error object', () => {
      const requestError = getJsonApiRequestError(403, accessTokenRequiredError)
      expect(formatBackendErrors(requestError)).toBe(
        'query on https://app.datadoghq.com/example returned 403: "Forbidden: Application keys can\'t make this request. Use a personal or service access token, or OAuth, instead."\n' +
          accessTokenRequiredHint
      )
    })

    test('errors array of objects', () => {
      const requestError = getJsonApiRequestError(403, {errors: [accessTokenRequiredError]})
      expect(formatBackendErrors(requestError, 'synthetics_default_settings_read')).toBe(
        'query on https://app.datadoghq.com/example returned 403: "Forbidden: Application keys can\'t make this request. Use a personal or service access token, or OAuth, instead."\n' +
          accessTokenRequiredHint
      )
    })

    test('error object with only some fields', () => {
      const requestError = getJsonApiRequestError(400, {errors: [{title: 'Bad Request'}, {code: 'some_code'}]})
      expect(formatBackendErrors(requestError)).toBe(
        'query on https://app.datadoghq.com/example returned 400:\n  - Bad Request\n  - some_code'
      )
    })

    test('no hint for other 403 errors', () => {
      const requestError = getJsonApiRequestError(403, {
        errors: [
          {status: '403', code: 'forbidden', title: 'Forbidden', detail: 'Failed permission authorization checks'},
        ],
      })
      expect(formatBackendErrors(requestError)).toBe(
        'query on https://app.datadoghq.com/example returned 403: "Forbidden: Failed permission authorization checks"'
      )
    })

    test('body without errors', () => {
      const requestError = getJsonApiRequestError(403, '<html>Forbidden</html>')
      expect(formatBackendErrors(requestError)).toBe(
        'could not query https://app.datadoghq.com/example\nRequest failed with status code 403'
      )
    })
  })
})

describe('extractUnauthorizedTestPublicIds', () => {
  const message = "Cannot write tests or results (test ids: ['aaa-aaa-aaa', 'bbb-bbb-bbb'])"

  test('errors array of strings', () => {
    const requestError = getRequestError(403, {errors: [message]})
    expect(extractUnauthorizedTestPublicIds(requestError)).toStrictEqual(new Set(['aaa-aaa-aaa', 'bbb-bbb-bbb']))
  })

  test('errors array of JSON:API objects', () => {
    const requestError = new RequestError(
      'Request failed with status code 403',
      {baseURL: MOCK_BASE_URL, url: thirdParty('example')},
      {
        data: {errors: [{code: 'access_token_required', title: 'Forbidden'}, {detail: message}]},
        status: 403,
        statusText: '',
      }
    )
    expect(extractUnauthorizedTestPublicIds(requestError)).toStrictEqual(new Set(['aaa-aaa-aaa', 'bbb-bbb-bbb']))
  })

  test('no unauthorized tests', () => {
    const requestError = getRequestError(403, {errors: ['Forbidden']})
    expect(extractUnauthorizedTestPublicIds(requestError)).toBeUndefined()
  })
})
