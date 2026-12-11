import * as crypto from 'crypto'
import fs from 'fs'
import {Readable} from 'stream'

import type {MobileTestWithOverride, TriggerConfig} from '../interfaces'
import type {MockInstance} from 'vitest'

import upath from 'upath'

import * as apiModule from '../api'
import {EndpointError} from '../api'
import {CiError, CriticalError} from '../errors'
import * as mobile from '../mobile'
import {AppUploadReporter} from '../reporters/mobile/app-upload'

import {
  APP_UPLOAD_POLL_RESULTS,
  MOBILE_PRESIGNED_URLS_PAYLOAD,
  getApiHelper,
  getMobileTest,
  getTestPayload,
  APP_UPLOAD_PART_RESPONSES,
  getMobileTriggerConfig,
  getMobileTestWithOverride,
  uploadCommandConfig,
  getMockAppUploadReporter,
} from './fixtures'

vi.mock('../api', {spy: true})

const APP_FILE_CONTENTS = ['content1', 'content2']
const APP_UPLOAD_PARTS = APP_FILE_CONTENTS.map((content, index) => ({
  partNumber: index + 1,
  md5: crypto.createHash('md5').update(content).digest('base64'),
  blob: Buffer.from(content),
}))

const mockAppFileStream = () =>
  vi
    .spyOn(fs, 'createReadStream')
    .mockImplementation(
      () => Object.assign(Readable.from(APP_FILE_CONTENTS.map((c) => Buffer.from(c))), {bytesRead: 1000}) as any
    )

const mockUploadApi = (api: ReturnType<typeof getApiHelper>) => ({
  getMobileApplicationPresignedURLsSpy: vi
    .spyOn(api, 'getMobileApplicationPresignedURLs')
    .mockImplementation(async (appId: string) => ({
      ...MOBILE_PRESIGNED_URLS_PAYLOAD,
      file_name: `fileName-${appId}`,
    })),
  uploadMobileApplicationPartSpy: vi
    .spyOn(api, 'uploadMobileApplicationPart')
    .mockImplementation(async () => APP_UPLOAD_PART_RESPONSES),
  completeMultipartMobileApplicationUploadSpy: vi
    .spyOn(api, 'completeMultipartMobileApplicationUpload')
    .mockImplementation(async () => 'jobId'),
  pollMobileApplicationUploadResponseSpy: vi
    .spyOn(api, 'pollMobileApplicationUploadResponse')
    .mockImplementation(async () => APP_UPLOAD_POLL_RESULTS),
})

describe('mobile', () => {
  describe('getSizeAndPartsFromFile', () => {
    test('correctly get size and parts of a file', async () => {
      const tmpdir = fs.mkdtempSync('getSizeAndPartsFromFile')
      try {
        // write test content to a file in the temporary directory
        const filename = upath.join(tmpdir, 'compute_md5_test')
        const fileContent = '7 bytes'
        fs.writeFileSync(filename, fileContent)

        expect(await mobile.getSizeAndPartsFromFile(filename)).toEqual({
          appSize: 7,
          parts: [
            {
              blob: Buffer.from(fileContent),
              md5: 'QCi9PCxLLuyHmU0aRshoeA==',
              partNumber: 1,
            },
          ],
        })
      } finally {
        // always clean up created tmpdir
        fs.rmSync(tmpdir, {recursive: true, force: true})
      }
    })
  })

  describe('uploadMobileApplication', () => {
    const api = getApiHelper()
    let createReadStreamSpy: MockInstance
    let getMobileApplicationPresignedURLsSpy: MockInstance
    let uploadMobileApplicationPartSpy: MockInstance
    let completeMultipartMobileApplicationUploadSpy: MockInstance
    let pollMobileApplicationUploadResponseSpy: MockInstance
    const jobId = 'jobId'

    beforeEach(() => {
      createReadStreamSpy = mockAppFileStream()
      ;({
        getMobileApplicationPresignedURLsSpy,
        uploadMobileApplicationPartSpy,
        completeMultipartMobileApplicationUploadSpy,
        pollMobileApplicationUploadResponseSpy,
      } = mockUploadApi(api))
      getMobileApplicationPresignedURLsSpy.mockImplementation(async () => MOBILE_PRESIGNED_URLS_PAYLOAD)
    })

    test('happy path', async () => {
      const result = await mobile.uploadMobileApplication(api, 'new-application-path.ipa', 'mobileAppUuid')

      expect(createReadStreamSpy).toHaveBeenCalledWith('new-application-path.ipa', expect.anything())
      expect(getMobileApplicationPresignedURLsSpy).toHaveBeenCalledWith('mobileAppUuid', 1000, APP_UPLOAD_PARTS)
      expect(uploadMobileApplicationPartSpy).toHaveBeenCalledWith(
        APP_UPLOAD_PARTS,
        MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params
      )
      expect(completeMultipartMobileApplicationUploadSpy).toHaveBeenCalledWith(
        'mobileAppUuid',
        MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.upload_id,
        MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.key,
        APP_UPLOAD_PART_RESPONSES,
        undefined
      )
      expect(pollMobileApplicationUploadResponseSpy).toHaveBeenCalledWith(jobId)
      expect(result).toEqual({
        appUploadResponse: APP_UPLOAD_POLL_RESULTS,
        fileName: MOBILE_PRESIGNED_URLS_PAYLOAD.file_name,
      })
    })

    test('happy path with new version params', async () => {
      const newVersionParams = {
        originalFileName: 'originalFileName',
        versionName: 'versionName',
        isLatest: true,
      }
      const result = await mobile.uploadMobileApplication(
        api,
        'new-application-path.ipa',
        'mobileAppUuid',
        newVersionParams
      )

      expect(createReadStreamSpy).toHaveBeenCalledWith('new-application-path.ipa', expect.anything())
      expect(getMobileApplicationPresignedURLsSpy).toHaveBeenCalledWith('mobileAppUuid', 1000, APP_UPLOAD_PARTS)
      expect(uploadMobileApplicationPartSpy).toHaveBeenCalledWith(
        APP_UPLOAD_PARTS,
        MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params
      )
      expect(completeMultipartMobileApplicationUploadSpy).toHaveBeenCalledWith(
        'mobileAppUuid',
        MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.upload_id,
        MOBILE_PRESIGNED_URLS_PAYLOAD.multipart_presigned_urls_params.key,
        APP_UPLOAD_PART_RESPONSES,
        newVersionParams
      )
      expect(pollMobileApplicationUploadResponseSpy).toHaveBeenCalledWith(jobId)
      expect(result).toEqual({
        appUploadResponse: APP_UPLOAD_POLL_RESULTS,
        fileName: MOBILE_PRESIGNED_URLS_PAYLOAD.file_name,
      })
    })

    test('invalid app throws', async () => {
      const appUploadResponse = {
        status: 'complete',
        is_valid: false,
        invalid_app_result: {
          invalid_message: 'invalid message',
          invalid_reason: 'invalid reason',
        },
      }
      pollMobileApplicationUploadResponseSpy.mockImplementation(async () => appUploadResponse)
      const expectedError = new CriticalError(
        'INVALID_MOBILE_APP',
        `Mobile application failed validation for reason: ${appUploadResponse.invalid_app_result.invalid_message}`
      )

      await expect(
        mobile.uploadMobileApplication(api, 'invalid-application-path.ipa', 'mobileAppUuid')
      ).rejects.toThrow(expectedError)
    })

    test('user error upload throws', async () => {
      const appUploadResponse = {
        status: 'user_error',
        user_error_result: {
          user_error_reason: 'user error reason',
          user_error_message: 'user error message',
        },
      }
      pollMobileApplicationUploadResponseSpy.mockImplementation(async () => appUploadResponse)
      const expectedError = new CriticalError(
        'INVALID_MOBILE_APP_UPLOAD_PARAMETERS',
        `Mobile application failed validation for reason: ${appUploadResponse.user_error_result.user_error_message}`
      )

      await expect(
        mobile.uploadMobileApplication(api, 'user-error-application-path.ipa', 'mobileAppUuid')
      ).rejects.toThrow(expectedError)
    })

    test('user 500 validation error throws', async () => {
      const appUploadResponse = {
        status: 'error',
      }
      pollMobileApplicationUploadResponseSpy.mockImplementation(async () => appUploadResponse)
      const expectedError = new CriticalError(
        'UNKNOWN_MOBILE_APP_UPLOAD_FAILURE',
        'Unknown mobile application upload error.'
      )

      await expect(mobile.uploadMobileApplication(api, 'error-application-path.ipa', 'mobileAppUuid')).rejects.toThrow(
        expectedError
      )
    })
  })

  describe('AppUploadCache', () => {
    let triggerConfigs: TriggerConfig[]
    let testsAndConfigsOverride: MobileTestWithOverride[]

    beforeEach(() => {
      triggerConfigs = [
        getMobileTriggerConfig('appPath1'),
        getMobileTriggerConfig('appPath2'),
        getMobileTriggerConfig('appPath1'),
        getMobileTriggerConfig('appPath3'),
      ]
      testsAndConfigsOverride = [
        getMobileTestWithOverride('appId1'),
        getMobileTestWithOverride('appId2'),
        getMobileTestWithOverride('appId1'),
        getMobileTestWithOverride('appId3'),
      ]
    })

    test('setAppCacheKeys', () => {
      const cache = new mobile.AppUploadCache()
      cache.setAppCacheKeys(triggerConfigs, testsAndConfigsOverride)

      expect(cache.getAppsToUpload()).toEqual([
        {appId: 'appId1', appPath: 'appPath1'},
        {appId: 'appId2', appPath: 'appPath2'},
        {appId: 'appId3', appPath: 'appPath3'},
      ])
    })

    test('setUploadedAppFileNameAndExtractedMetadata', () => {
      const cache = new mobile.AppUploadCache()
      cache.setAppCacheKeys(triggerConfigs, testsAndConfigsOverride)
      cache.setUploadedAppFileName('appPath1', 'appId1', 'fileName', {key: 'value'})

      expect(cache.getUploadedAppFileName('appPath1', 'appId1')).toEqual({
        fileName: 'fileName',
        extractedMetadata: {key: 'value'},
      })
    })
  })

  describe('overrideMobileConfig', () => {
    test('mobileApplicationVersionFilePath', () => {
      const test = getMobileTest()
      const overriddenConfig = getTestPayload({public_id: test.public_id})
      const extractedMetadata = {key: 'value'}
      mobile.overrideMobileConfig(
        overriddenConfig,
        test.options.mobileApplication.applicationId,
        'fileName',
        undefined,
        extractedMetadata
      )

      expect(overriddenConfig.mobileApplication).toEqual({
        applicationId: test.options.mobileApplication.applicationId,
        referenceId: 'fileName',
        referenceType: 'temporary',
      })
      expect(overriddenConfig.appExtractedMetadata).toEqual(extractedMetadata)
    })

    test('mobileApplicationVersion', () => {
      const test = getMobileTest()
      const overriddenConfig = getTestPayload({public_id: test.public_id})
      mobile.overrideMobileConfig(
        overriddenConfig,
        test.options.mobileApplication.applicationId,
        undefined,
        'newAndroidVersionId'
      )

      expect(overriddenConfig.mobileApplication).toEqual({
        applicationId: test.options.mobileApplication.applicationId,
        referenceId: 'newAndroidVersionId',
        referenceType: 'version',
      })
    })

    test('Temporary takes precedence over version', () => {
      const test = getMobileTest()
      const overriddenConfig = getTestPayload({public_id: test.public_id})
      const extractedMetadata = {key: 'value'}
      mobile.overrideMobileConfig(
        overriddenConfig,
        test.options.mobileApplication.applicationId,
        'fileName',
        'androidVersionId',
        extractedMetadata
      )

      expect(overriddenConfig.mobileApplication).toEqual({
        applicationId: test.options.mobileApplication.applicationId,
        referenceId: 'fileName',
        referenceType: 'temporary',
      })
      expect(overriddenConfig.appExtractedMetadata).toEqual(extractedMetadata)
    })
  })

  describe('uploadMobileApplicationsAndOverrideConfigs', () => {
    const api = getApiHelper()
    let triggerConfigs: TriggerConfig[]
    let testsAndConfigsOverride: MobileTestWithOverride[]

    const appUploadReporterStartSpy = vi.spyOn(AppUploadReporter.prototype, 'start').mockImplementation(() => {})
    const appUploadReporterRenderProgressSpy = vi
      .spyOn(AppUploadReporter.prototype, 'renderProgress')
      .mockImplementation(() => {})
    const appUploadReporterReportSuccessSpy = vi
      .spyOn(AppUploadReporter.prototype, 'reportSuccess')
      .mockImplementation(() => {})
    const appUploadReporterReportFailureSpy = vi
      .spyOn(AppUploadReporter.prototype, 'reportFailure')
      .mockImplementation(() => {})

    beforeEach(() => {
      triggerConfigs = [
        getMobileTriggerConfig('appPath1'),
        getMobileTriggerConfig('appPath2'),
        getMobileTriggerConfig('appPath1'),
        getMobileTriggerConfig('appPath3'),
        getMobileTriggerConfig(undefined, 'appVersion1'),
      ]
      testsAndConfigsOverride = [
        getMobileTestWithOverride('appId1'),
        getMobileTestWithOverride('appId2'),
        getMobileTestWithOverride('appId1'),
        getMobileTestWithOverride('appId3'),
        getMobileTestWithOverride('appId4'),
      ]
      mockAppFileStream()
      mockUploadApi(api)
    })

    test('happy path', async () => {
      await mobile.uploadMobileApplicationsAndUpdateOverrideConfigs(api, triggerConfigs, testsAndConfigsOverride)

      expect(appUploadReporterStartSpy).toHaveBeenCalledWith(
        [
          {appId: 'appId1', appPath: 'appPath1'},
          {appId: 'appId2', appPath: 'appPath2'},
          {appId: 'appId3', appPath: 'appPath3'},
        ],
        true
      )
      expect(appUploadReporterRenderProgressSpy).toHaveBeenCalledTimes(3)
      expect(appUploadReporterReportSuccessSpy).toHaveBeenCalledTimes(1)

      const uploaded = (appId: string) => ({
        mobileApplication: {applicationId: appId, referenceId: `fileName-${appId}`, referenceType: 'temporary'},
        appExtractedMetadata: {metadataKey: 'metadataValue'},
      })
      expect(testsAndConfigsOverride.map((t) => t.overriddenConfig)).toEqual([
        expect.objectContaining(uploaded('appId1')),
        expect.objectContaining(uploaded('appId2')),
        expect.objectContaining(uploaded('appId1')),
        expect.objectContaining(uploaded('appId3')),
        expect.objectContaining({
          mobileApplication: {
            applicationId: 'appId4',
            referenceId: triggerConfigs[4].testOverrides?.mobileApplicationVersion,
            referenceType: 'version',
          },
        }),
      ])
    })

    test('upload failure', async () => {
      vi.spyOn(api, 'getMobileApplicationPresignedURLs').mockRejectedValue(new Error('mock failure'))

      await expect(
        mobile.uploadMobileApplicationsAndUpdateOverrideConfigs(api, triggerConfigs, testsAndConfigsOverride)
      ).rejects.toThrow(Error)

      expect(appUploadReporterReportFailureSpy).toHaveBeenCalledTimes(1)
      expect(appUploadReporterReportSuccessSpy).toHaveBeenCalledTimes(0)
      expect(testsAndConfigsOverride.every((t) => !t.overriddenConfig.mobileApplication)).toBe(true)
    })
  })

  describe('uploadMobileApplicationVersion', () => {
    const api = getApiHelper()
    const config = uploadCommandConfig
    let createReadStreamSpy: MockInstance
    let getMobileApplicationPresignedURLsSpy: MockInstance

    beforeEach(() => {
      vi.mocked(apiModule.getApiHelper).mockReturnValue(api)
      createReadStreamSpy = mockAppFileStream()
      ;({getMobileApplicationPresignedURLsSpy} = mockUploadApi(api))
    })

    test('upload new application file', async () => {
      const mockAppUploadReporter = getMockAppUploadReporter()
      await mobile.uploadMobileApplicationVersion(config, mockAppUploadReporter)

      expect(createReadStreamSpy).toHaveBeenCalledWith(
        uploadCommandConfig.mobileApplicationVersionFilePath,
        expect.anything()
      )
      expect(api.completeMultipartMobileApplicationUpload).toHaveBeenCalledWith(
        uploadCommandConfig.mobileApplicationId,
        expect.anything(),
        expect.anything(),
        expect.anything(),
        {
          originalFileName: uploadCommandConfig.mobileApplicationVersionFilePath,
          versionName: uploadCommandConfig.versionName,
          isLatest: uploadCommandConfig.latest,
        }
      )
      expect(mockAppUploadReporter.start).toHaveBeenCalledWith([
        {
          appId: uploadCommandConfig.mobileApplicationId,
          appPath: uploadCommandConfig.mobileApplicationVersionFilePath,
          versionName: uploadCommandConfig.versionName,
        },
      ])
      expect(mockAppUploadReporter.renderProgress).toHaveBeenCalledWith(1)
      expect(mockAppUploadReporter.reportSuccess).toHaveBeenCalledTimes(1)
    })

    test('get pre-signed URL fails', async () => {
      getMobileApplicationPresignedURLsSpy.mockRejectedValue(new Error('mock fail'))

      const mockAppUploadReporter = getMockAppUploadReporter()
      await expect(mobile.uploadMobileApplicationVersion(config, mockAppUploadReporter)).rejects.toThrow(EndpointError)
      expect(mockAppUploadReporter.reportFailure).toHaveBeenCalledTimes(1)
    })

    test('missing mobile application ID', async () => {
      config.mobileApplicationId = ''
      await expect(mobile.uploadMobileApplicationVersion(config, getMockAppUploadReporter())).rejects.toThrow(CiError)

      expect(getMobileApplicationPresignedURLsSpy).not.toHaveBeenCalled()
    })

    test('missing mobile application file', async () => {
      delete config.mobileApplicationVersionFilePath
      await expect(mobile.uploadMobileApplicationVersion(config, getMockAppUploadReporter())).rejects.toThrow(CiError)

      expect(getMobileApplicationPresignedURLsSpy).not.toHaveBeenCalled()
    })

    test('missing version name', async () => {
      delete config.versionName
      await expect(mobile.uploadMobileApplicationVersion(config, getMockAppUploadReporter())).rejects.toThrow(CiError)

      expect(getMobileApplicationPresignedURLsSpy).not.toHaveBeenCalled()
    })
  })
})
