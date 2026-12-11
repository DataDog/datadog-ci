import {stringify} from 'querystring'

import type {
  APIConfiguration,
  APIHelperConfig,
  Batch,
  LocalTestDefinition,
  MobileAppUploadResult,
  MobileApplicationNewVersionParams,
  MobileApplicationUploadPart,
  MobileApplicationUploadPartResponse,
  MultipartPresignedUrlsResponse,
  Payload,
  PollResult,
  RawPollResultTest,
  RawPollResult,
  ServerBatch,
  ServerSuiteResponse,
  ServerTest,
  SyntheticsOrgSettings,
  TestSearchResult,
  ServerTrigger,
} from './interfaces'
import type {RequestConfig, RequestResponse, RequestError} from '@datadog/datadog-ci-base/helpers/request'

import {resolveOrgCredentials} from '@datadog/datadog-ci-base/helpers/auth'
import {isRequestError} from '@datadog/datadog-ci-base/helpers/request'
import {datadogRoute} from '@datadog/datadog-ci-base/helpers/request/datadog-route'
import {thirdParty} from '@datadog/datadog-ci-base/helpers/request/third-party'
import {getRequestBuilder} from '@datadog/datadog-ci-base/helpers/utils'

import {CriticalError} from './errors'
import {MAX_TESTS_TO_TRIGGER} from './test'
import {ciTriggerApp, getDatadogHost, retry} from './utils/public'

const MAX_RETRIES = 3
const DELAY_BETWEEN_RETRIES = 500 // In ms
const LARGE_DELAY_BETWEEN_RETRIES = 1000 // In ms
// TODO SYNTH-13709: Use the `Retry-After` header.
const DELAY_BETWEEN_429_RETRIES = 5000 // In ms

export class EndpointError extends Error {
  constructor(
    public message: string,
    public status: number
  ) {
    super(message)
    Object.setPrototypeOf(this, EndpointError.prototype)
  }
}

const LOWER_UNAMBIGUOUS_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789'
const PUBLIC_ID_REGEX = `[${LOWER_UNAMBIGUOUS_CHARS}]{3}-[${LOWER_UNAMBIGUOUS_CHARS}]{3}-[${LOWER_UNAMBIGUOUS_CHARS}]{3}`

/**
 * Extracts the public IDs from an error message like `Cannot write tests or results (test ids: ['aaa-aaa-aaa', 'bbb-bbb-bbb'])`.
 */
export const extractUnauthorizedTestPublicIds = (requestError: RequestError): Set<string> | undefined => {
  const unauthorizedMessage = getBackendErrors(requestError)?.find(({message}) =>
    message.includes('Cannot write tests or results (test ids:')
  )?.message
  if (!unauthorizedMessage) {
    return
  }

  const matchResult = unauthorizedMessage.match(new RegExp(PUBLIC_ID_REGEX, 'g'))
  if (!matchResult) {
    return
  }

  return new Set(matchResult)
}

/** Returned with a 403 when an application key is used on a route that requires an access token (PAT, SAT or OAuth). */
const ACCESS_TOKEN_REQUIRED_ERROR_CODE = 'access_token_required'
const ACCESS_TOKEN_REQUIRED_HINT =
  'Use a personal or service access token (PAT/SAT) instead of an application key: ' +
  'set it in DD_ACCESS_TOKEN or --accessToken, or in place of the application key in DD_APP_KEY. ' +
  'See https://docs.datadoghq.com/account_management/personal-access-tokens/'

interface BackendError {
  code?: string
  message: string
}

interface JsonApiError {
  code?: unknown
  detail?: unknown
  title?: unknown
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'

const isJsonApiError = (value: unknown): value is JsonApiError =>
  isObject(value) && ['code', 'detail', 'title'].some((key) => typeof value[key] === 'string')

const toBackendError = (error: unknown): BackendError => {
  if (typeof error === 'string') {
    return {message: error}
  }

  if (isJsonApiError(error)) {
    const code = typeof error.code === 'string' ? error.code : undefined
    const title = typeof error.title === 'string' ? error.title : undefined
    const detail = typeof error.detail === 'string' ? error.detail : undefined
    const message = title && detail ? `${title}: ${detail}` : (detail ?? title ?? code ?? '')

    return {code, message}
  }

  return {message: JSON.stringify(error)}
}

/**
 * Returns the errors in a backend response body, which comes in one of these shapes:
 * - `{"errors": ["message", ...]}`
 * - `{"errors": [{"status": "403", "code": "...", "title": "...", "detail": "..."}, ...]}` (JSON:API)
 * - `{"status": "403", "code": "...", "title": "...", "detail": "..."}` (a single JSON:API error object)
 */
const getBackendErrors = (requestError: RequestError): BackendError[] | undefined => {
  const data: unknown = requestError.response?.data
  if (isObject(data) && Array.isArray(data.errors)) {
    return data.errors.map(toBackendError)
  }

  if (isJsonApiError(data)) {
    return [toBackendError(data)]
  }
}

export const formatBackendErrors = (requestError: RequestError, scopeName?: string) => {
  const url = `${requestError.config?.baseURL}${requestError.config?.url}`
  const errors = getBackendErrors(requestError)
  if (!errors) {
    return `could not query ${url}\n${requestError.message}`
  }

  const status = requestError.response?.status
  const serverHead = `query on ${url} returned${status ? ` ${status}` : ''}:`
  const reportMessage = []
  if (errors.length > 1) {
    reportMessage.push(serverHead)
    reportMessage.push(...errors.map(({message}) => `  - ${message}`))
  } else if (errors.length) {
    reportMessage.push(`${serverHead} "${errors[0].message}"`)
  } else {
    reportMessage.push(`error querying ${url}`)
  }

  if (status === 403) {
    if (errors.some(({code}) => code === ACCESS_TOKEN_REQUIRED_ERROR_CODE)) {
      reportMessage.push(ACCESS_TOKEN_REQUIRED_HINT)
    } else if (scopeName) {
      reportMessage.push(`Is the App key granted the ${scopeName} scope?`)
    }
  }

  return reportMessage.join('\n')
}

const triggerTests =
  (request: (args: RequestConfig) => Promise<RequestResponse<ServerTrigger>>) => async (data: Payload) => {
    const resp = await retryRequest(
      {
        data,
        headers: {'X-Trigger-App': ciTriggerApp},
        method: 'POST',
        url: datadogRoute('/synthetics/tests/trigger/ci'),
      },
      request,
      {retryOn429: true}
    )

    return resp.data
  }

const getTest =
  (request: (args: RequestConfig) => Promise<RequestResponse<ServerTest>>) =>
  async (testId: string, testType?: string) => {
    const resp = await retryRequest(
      {
        url: testType
          ? datadogRoute('/synthetics/tests/:testType/:testId', {testId, testType})
          : datadogRoute('/synthetics/tests/:testId', {testId}),
      },
      request,
      {retryOn429: true}
    )

    return resp.data
  }

const getSyntheticsSuite =
  (request: (args: RequestConfig) => Promise<RequestResponse<ServerSuiteResponse>>) => async (suiteId: string) => {
    const resp = await retryRequest(
      {
        url: datadogRoute('/synthetics/suites/:suiteId', {suiteId}),
      },
      request,
      {retryOn429: true}
    )

    return resp.data
  }

const getTestVersion =
  (request: (args: RequestConfig) => Promise<RequestResponse<void>>) => async (testId: string, version: number) => {
    await retryRequest(
      {
        url: datadogRoute('/synthetics/tests/:testId/version_history/:version?only_check_existence=true', {
          testId,
          version,
        }),
      },
      request,
      {retryOn429: true}
    )
  }

const getLocalTestDefinition =
  (request: (args: RequestConfig) => Promise<RequestResponse<LocalTestDefinition>>) =>
  async (testId: string, testType?: string) => {
    const resp = await retryRequest(
      {
        params: {
          format: 'ltd',
        },
        url: testType
          ? datadogRoute('/synthetics/tests/:testType/:testId', {testId, testType})
          : datadogRoute('/synthetics/tests/:testId', {testId}),
      },
      request,
      {retryOn429: true}
    )

    return resp.data
  }

const editTest =
  (request: (args: RequestConfig) => Promise<RequestResponse<void>>) => async (testId: string, data: ServerTest) => {
    await retryRequest(
      {
        data,
        method: 'PUT',
        url: datadogRoute('/synthetics/tests/:testId', {testId}),
      },
      request,
      {retryOn429: true}
    )
  }

const searchTests =
  (request: (args: RequestConfig) => Promise<RequestResponse<TestSearchResult>>) => async (query: string) => {
    const resp = await retryRequest(
      {
        params: {
          // Search for one more test than limit to detect if too many tests are returned
          count: MAX_TESTS_TO_TRIGGER + 1,
          text: query,
        },
        url: datadogRoute('/synthetics/tests/search'),
      },
      request
    )

    return resp.data
  }

const getSyntheticsOrgSettings =
  (request: (args: RequestConfig) => Promise<RequestResponse<SyntheticsOrgSettings>>) => async () => {
    const resp = await retryRequest(
      {
        url: datadogRoute('/synthetics/settings'),
      },
      request
    )

    return resp.data
  }

const getBatch =
  (request: (args: RequestConfig) => Promise<RequestResponse<{data: ServerBatch}>>) =>
  async (batchId: string): Promise<Batch> => {
    const resp = await retryRequest({url: datadogRoute('/synthetics/ci/batch/:batchId', {batchId})}, request, {
      retryOn404: true,
      retryOn429: true,
    })

    const serverBatch = resp.data.data

    return {
      results: serverBatch.results.filter((r) => r.status !== 'skipped' || r.selective_rerun) as Batch['results'],
      status: serverBatch.status,
    }
  }

const pollResults =
  (request: (args: RequestConfig) => Promise<RequestResponse<RawPollResult>>) => async (resultIds: string[]) => {
    const resp = await retryRequest(
      {
        params: {
          result_ids: JSON.stringify(resultIds),
        },
        url: datadogRoute('/synthetics/tests/poll_results'),
      },
      request,
      {retryOn404: true, retryOn429: true}
    )

    const includedTestsByID = new Map<string, RawPollResultTest>()
    resp.data.included?.forEach((r) => {
      if (r.type === 'test') {
        const test = {
          id: r.id,
          ...r.attributes,
        }
        includedTestsByID.set(r.id, test)
      }
    })

    const rawPollResults = resp.data.data
    const parsedPollResults = []
    for (const r of rawPollResults) {
      const test = includedTestsByID.get(r.relationships.test.data.id)
      if (!test) {
        continue
      }
      const pollResult: PollResult = {
        ...r.attributes,
        test: parseIncludedTest(test),
        resultID: r.id,
      }

      parsedPollResults.push(pollResult)
    }

    return parsedPollResults
  }

const parseIncludedTest = (test: RawPollResultTest): PollResult['test'] => {
  return {
    public_id: test.id,
    type: test.type,
    subtype: test.subtype,
    config: {
      ...test.config,
      request: {
        ...test.config.request,
        dnsServer: test.config.request?.dns_server,
      },
    },
  }
}

const getTunnelPresignedURL =
  (request: (args: RequestConfig) => Promise<RequestResponse<{url: string}>>) => async (testIds: string[]) => {
    const resp = await retryRequest(
      {
        params: {
          test_id: testIds,
        },
        paramsSerializer: (params: any) => stringify(params),
        url: datadogRoute('/synthetics/ci/tunnel'),
      },
      request
    )

    return resp.data
  }

const getMobileApplicationPresignedURLs =
  (request: (args: RequestConfig) => Promise<RequestResponse<MultipartPresignedUrlsResponse>>) =>
  async (
    applicationId: string,
    appSize: number,
    parts: MobileApplicationUploadPart[]
  ): Promise<MultipartPresignedUrlsResponse> => {
    const partForRequest = (part: MobileApplicationUploadPart) => ({
      md5: part.md5,
      partNumber: part.partNumber,
    })

    const resp = await retryRequest(
      {
        data: {
          appSize,
          parts: parts.map(partForRequest),
        },
        method: 'POST',
        url: datadogRoute('/synthetics/mobile/applications/:applicationId/multipart-presigned-urls', {
          applicationId,
        }),
      },
      request
    )

    return resp.data
  }

const uploadMobileApplicationPart =
  (request: (args: RequestConfig) => Promise<RequestResponse<void>>) =>
  async (
    parts: MobileApplicationUploadPart[],
    multipartPresignedUrlsParams: MultipartPresignedUrlsResponse['multipart_presigned_urls_params']
  ): Promise<MobileApplicationUploadPartResponse[]> => {
    const promises = Object.entries(multipartPresignedUrlsParams.urls).map(async ([partNumber, presignedUrl]) => {
      const resp = await retryRequest(
        {
          data: parts[Number(partNumber) - 1].blob,
          headers: {
            'Content-MD5': parts[Number(partNumber) - 1].md5,
            // Presigned URL *requires* unset content-type since it's used for signature
            // Pass null to strip the header (handled in httpRequest)
            // eslint-disable-next-line no-null/no-null
            'Content-Type': null,
          },
          method: 'PUT',
          url: thirdParty(presignedUrl),
        },
        request
      )

      // Azure part-upload does not return ETag headers, so our backend ignores it for Azure
      const quotedEtag = isAzureUrl(presignedUrl) ? '' : resp.headers.etag

      return {
        ETag: quotedEtag.replace(/"/g, ''),
        PartNumber: Number(partNumber),
      }
    })

    return Promise.all(promises)
  }

export const completeMultipartMobileApplicationUpload =
  (request: (args: RequestConfig) => Promise<RequestResponse<{job_id: string}>>) =>
  async (
    applicationId: string,
    uploadId: string,
    key: string,
    uploadPartResponses: MobileApplicationUploadPartResponse[],
    newVersionParams?: MobileApplicationNewVersionParams
  ): Promise<string> => {
    const resp = await retryRequest(
      {
        data: {
          key,
          newVersionParams,
          parts: uploadPartResponses,
          uploadId,
          validateMode: newVersionParams ? 'validate-and-persist' : 'validate-only',
        },
        method: 'POST',
        url: datadogRoute('/synthetics/mobile/applications/:applicationId/multipart-upload-complete', {
          applicationId,
        }),
      },
      request
    )

    return resp.data.job_id
  }

export const pollMobileApplicationUploadResponse =
  (request: (args: RequestConfig) => Promise<RequestResponse<MobileAppUploadResult>>) =>
  async (jobId: string): Promise<MobileAppUploadResult> => {
    const response = await retryRequest(
      {
        method: 'GET',
        url: datadogRoute('/synthetics/mobile/applications/validation-job-status/:jobId', {jobId}),
      },
      request
    )

    return response.data
  }

const retryWithJitter = (delay: number = DELAY_BETWEEN_429_RETRIES) => delay + Math.floor(Math.random() * delay)

export type RetryPolicy = {
  retryOn404?: boolean | undefined
  retryOn429?: boolean | undefined
}

export const determineRetryDelay = (
  retries: number,
  error: Error,
  retryPolicy: RetryPolicy = {retryOn404: false, retryOn429: false}
) => {
  // Always retry on Node.js errors
  if (retries < MAX_RETRIES && isNodeError(error)) {
    return LARGE_DELAY_BETWEEN_RETRIES
  }

  // Always retry on 5xx
  if (retries < MAX_RETRIES && is5xxError(error)) {
    return DELAY_BETWEEN_RETRIES
  }

  // Retry on 404
  if (retryPolicy.retryOn404 && retries < MAX_RETRIES && isNotFoundError(error)) {
    return DELAY_BETWEEN_RETRIES
  }

  // Retry on 429
  if (retryPolicy.retryOn429 && retries < MAX_RETRIES && isTooManyRequestsError(error)) {
    return retryWithJitter(DELAY_BETWEEN_429_RETRIES)
  }
}

const isEndpointError = (error: Error): error is EndpointError => error instanceof EndpointError

export const getErrorHttpStatus = (error: Error): number | undefined =>
  isEndpointError(error) ? error.status : isRequestError(error) ? error.response?.status : undefined

export const isForbiddenError = (error: Error): boolean => getErrorHttpStatus(error) === 403

export const isNotFoundError = (error: Error): boolean => getErrorHttpStatus(error) === 404

export const isTooManyRequestsError = (error: Error): boolean => getErrorHttpStatus(error) === 429

export const isNodeError = (error: unknown): error is NodeJS.ErrnoException => !!error && 'code' in (error as Error)

export const is5xxError = (error: Error): boolean => {
  const statusCode = getErrorHttpStatus(error)

  return statusCode && statusCode >= 500 && statusCode <= 599 ? true : false
}

const retryRequest = <T>(
  args: RequestConfig,
  request: (args: RequestConfig) => Promise<RequestResponse<T>>,
  statusCodesToRetryOn?: RetryPolicy
) =>
  retry(
    () => request(args),
    (retries, e) => determineRetryDelay(retries, e, statusCodesToRetryOn)
  )

export const apiConstructor = (configuration: APIConfiguration) => {
  const {baseV1Url, baseV2Url, baseIntakeUrl, baseUnstableUrl, accessToken, apiKey, appKey, proxyOpts} = configuration
  const baseOptions = {...resolveOrgCredentials({accessToken, apiKey, appKey}), proxyOpts}
  const requestV1 = getRequestBuilder({...baseOptions, baseUrl: baseV1Url})
  const requestV2 = getRequestBuilder({...baseOptions, baseUrl: baseV2Url})
  const requestUnstable = getRequestBuilder({...baseOptions, baseUrl: baseUnstableUrl})
  const requestIntake = getRequestBuilder({...baseOptions, baseUrl: baseIntakeUrl})
  // Presigned storage URLs (S3, Azure) must not receive Datadog credentials: no API key, application key or access token.
  const requestPresignedStorage = getRequestBuilder({baseUrl: baseV1Url, proxyOpts})

  return {
    getBatch: getBatch(requestV1),
    getMobileApplicationPresignedURLs: getMobileApplicationPresignedURLs(requestUnstable),
    getSyntheticsSuite: getSyntheticsSuite(requestV2),
    getTest: getTest(requestV1),
    getTestVersion: getTestVersion(requestV2),
    getLocalTestDefinition: getLocalTestDefinition(requestV1),
    editTest: editTest(requestV1),
    getSyntheticsOrgSettings: getSyntheticsOrgSettings(requestV1),
    getTunnelPresignedURL: getTunnelPresignedURL(requestIntake),
    pollResults: pollResults(requestV2),
    searchTests: searchTests(requestV1),
    triggerTests: triggerTests(requestIntake),
    uploadMobileApplicationPart: uploadMobileApplicationPart(requestPresignedStorage),
    completeMultipartMobileApplicationUpload: completeMultipartMobileApplicationUpload(requestUnstable),
    pollMobileApplicationUploadResponse: pollMobileApplicationUploadResponse(requestUnstable),
  }
}

export type APIHelper = ReturnType<typeof apiConstructor>

const MISSING_CREDENTIALS_HINT =
  'Set an access token (DD_ACCESS_TOKEN, `accessToken` or --accessToken) from a Workload Identity Federation identity mapping, ' +
  'or an API key and an application key. An intake mapping only provides an API key.'

export const getApiHelper = (config: APIHelperConfig): APIHelper => {
  // An access token replaces the API key and the application key.
  if (!config.accessToken) {
    if (!config.appKey) {
      throw new CriticalError('MISSING_APP_KEY', `App key is required. ${MISSING_CREDENTIALS_HINT}`)
    }
    if (!config.apiKey) {
      throw new CriticalError('MISSING_API_KEY', `API key is required. ${MISSING_CREDENTIALS_HINT}`)
    }
  }

  return apiConstructor({
    accessToken: config.accessToken,
    apiKey: config.apiKey,
    appKey: config.appKey,
    baseIntakeUrl: getDatadogHost({useIntake: true, apiVersion: 'v1', config}),
    baseUnstableUrl: getDatadogHost({useIntake: false, apiVersion: 'unstable', config}),
    baseV1Url: getDatadogHost({useIntake: false, apiVersion: 'v1', config}),
    baseV2Url: getDatadogHost({useIntake: false, apiVersion: 'v2', config}),
    proxyOpts: config.proxy,
  })
}

const isAzureUrl = (presignedUrl: string) => {
  // https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob-from-url?tabs=microsoft-entra-id#request
  return presignedUrl.includes('.blob.core.windows.net')
}
