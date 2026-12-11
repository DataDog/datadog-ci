const {getToken, updateTags, deleteAzureResource, moveAside, deleteTemporaryTrees, webAppsOperations} = vi.hoisted(
  () => ({
    getToken: vi.fn(),
    updateTags: vi.fn().mockResolvedValue({}),
    deleteAzureResource: vi.fn().mockResolvedValue({}),
    moveAside: vi.fn(),
    deleteTemporaryTrees: vi.fn(),
    webAppsOperations: {
      get: vi.fn(),
      getConfiguration: vi.fn(),
      deleteSiteContainer: vi.fn(),
      listApplicationSettings: vi.fn(),
      updateApplicationSettings: vi.fn(),
      listSiteExtensions: vi.fn(),
      getSlot: vi.fn(),
      getConfigurationSlot: vi.fn(),
      deleteSiteContainerSlot: vi.fn(),
      listApplicationSettingsSlot: vi.fn(),
      updateApplicationSettingsSlot: vi.fn(),
      listSiteExtensionsSlot: vi.fn(),
      listSlotConfigurationNames: vi.fn(),
      updateSlotConfigurationNames: vi.fn(),
    },
  })
)

vi.mock('fs', async () => ({
  ...(await vi.importActual('fs')),
  readFile: vi.fn().mockImplementation((a, b, callback) => callback({code: 'ENOENT'})),
}))

vi.mock('@datadog/datadog-ci-base/version', () => ({cliVersion: 'XXXX'}))

vi.mock('@azure/identity', () => ({
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  DefaultAzureCredential: vi.fn().mockImplementation(function () {
    return {
      getToken,
    }
  }),
}))

vi.mock('../kudu', () => ({
  getKuduClient: vi.fn().mockImplementation(async () => ({moveAside, deleteTemporaryTrees})),
}))

vi.mock('@azure/arm-resources', () => ({
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  ResourceManagementClient: vi.fn().mockImplementation(function () {
    return {
      tagsOperations: {beginCreateOrUpdateAtScopeAndWait: updateTags},
      resources: {beginDeleteByIdAndWait: deleteAzureResource},
    }
  }),
}))

import {makeRunCLI} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'

import {PluginCommand as UninstrumentCommand} from '../commands/uninstrument'

import {
  CONTAINER_WEB_APP,
  LINUX_CODE_WEB_APP,
  WINDOWS_DOTNET_WEB_APP,
  WINDOWS_DOTNET_FUNCTION_APP,
  WINDOWS_NODE_WEB_APP,
  WINDOWS_JAVA_WEB_APP,
  DEFAULT_ARGS,
  NULL_SUBSCRIPTION_ID,
  WEB_APP_ID,
  WEB_APP_SLOT_ID,
  SLOT_ARGS,
} from './common'

vi.mock('@azure/arm-appservice', () => ({
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  WebSiteManagementClient: vi.fn().mockImplementation(function () {
    return {
      subscriptionId: NULL_SUBSCRIPTION_ID,
      webApps: webAppsOperations,
    }
  }),
}))

async function* asyncIterable<T>(...items: T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item
  }
}

describe('aas instrument', () => {
  const runCLI = makeRunCLI(UninstrumentCommand, ['aas', 'uninstrument'])

  describe('execute', () => {
    beforeEach(() => {
      vi.resetModules()
      getToken.mockClear().mockResolvedValue({token: 'token'})
      webAppsOperations.get.mockReset().mockResolvedValue({
        ...CONTAINER_WEB_APP,
        tags: {service: CONTAINER_WEB_APP.name},
      })
      webAppsOperations.getConfiguration.mockReset().mockResolvedValue(CONTAINER_WEB_APP.siteConfig)
      webAppsOperations.deleteSiteContainer.mockReset().mockResolvedValue(undefined)
      webAppsOperations.listApplicationSettings.mockReset().mockResolvedValue({properties: {}})
      webAppsOperations.updateApplicationSettings.mockReset().mockResolvedValue(undefined)
      webAppsOperations.listSiteExtensions.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.getSlot.mockReset().mockResolvedValue({
        ...CONTAINER_WEB_APP,
        tags: {service: CONTAINER_WEB_APP.name},
      })
      webAppsOperations.getConfigurationSlot.mockReset().mockResolvedValue(CONTAINER_WEB_APP.siteConfig)
      webAppsOperations.deleteSiteContainerSlot.mockReset().mockResolvedValue(undefined)
      webAppsOperations.listApplicationSettingsSlot.mockReset().mockResolvedValue({properties: {}})
      webAppsOperations.updateApplicationSettingsSlot.mockReset().mockResolvedValue(undefined)
      webAppsOperations.listSiteExtensionsSlot.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.listSlotConfigurationNames.mockReset().mockResolvedValue({appSettingNames: []})
      webAppsOperations.updateSlotConfigurationNames.mockReset().mockResolvedValue({})
      updateTags.mockClear().mockResolvedValue({})
      deleteAzureResource.mockClear().mockResolvedValue({})
      moveAside.mockReset().mockResolvedValue(true)
      deleteTemporaryTrees.mockReset().mockResolvedValue(undefined)
    })

    test('Fails if not authenticated with Azure', async () => {
      getToken.mockClear().mockRejectedValue(new Error())

      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.deleteSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.listApplicationSettings).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
    })

    test('Dry run uninstrumenting doesnt change settings', async () => {
      updateTags.mockResolvedValue({service: 'my-web-app'})
      webAppsOperations.listApplicationSettings.mockReset().mockResolvedValue({
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          hello: 'world', // existing setting to ensure we don't remove it
        },
      })
      const {code, context} = await runCLI([...DEFAULT_ARGS, '--dry-run'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.deleteSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
    })

    test('Uninstrument sidecar and updates app settings', async () => {
      webAppsOperations.get.mockResolvedValue({
        ...CONTAINER_WEB_APP,
        tags: {service: 'my-service', env: 'staging', version: '1.0', ava: 'true'},
      })
      webAppsOperations.listApplicationSettings.mockReset().mockResolvedValue({
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          hello: 'world', // existing setting to ensure we don't remove it
        },
      })
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.deleteSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {hello: 'world'}, // ensure existing settings are preserved
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {properties: {tags: {ava: 'true'}}})
    })

    test('Removes staged tracer files from code-based Linux apps without requiring env markers', async () => {
      webAppsOperations.get.mockResolvedValue({...LINUX_CODE_WEB_APP, tags: {}})
      webAppsOperations.getConfiguration.mockResolvedValue(LINUX_CODE_WEB_APP.siteConfig)

      const {code} = await runCLI(DEFAULT_ARGS)

      expect(code).toEqual(0)
      expect(moveAside).toHaveBeenCalledWith('/home/data/datadog-tracer', expect.any(String))
    })

    test('Does not require SCM access for containerized Linux apps', async () => {
      const {code} = await runCLI(DEFAULT_ARGS)

      expect(code).toEqual(0)
      expect(moveAside).not.toHaveBeenCalled()
    })

    test('Logs and continues when the SCM site is inaccessible', async () => {
      webAppsOperations.get.mockResolvedValue({...LINUX_CODE_WEB_APP, tags: {}})
      webAppsOperations.getConfiguration.mockResolvedValue(LINUX_CODE_WEB_APP.siteConfig)
      moveAside.mockRejectedValue(new Error('scm down'))

      const {code, context} = await runCLI(DEFAULT_ARGS)

      expect(code).toEqual(0)
      expect(context.stdout.toString()).toContain('Could not remove staged tracer files')
      expect(context.stdout.toString()).toContain('There may be inactive tracer files left behind')
      expect(context.stdout.toString()).toContain('Uninstrumentation completed successfully')
    })

    test('Unregisters sticky injection settings on code-based Linux slots', async () => {
      webAppsOperations.getSlot.mockResolvedValue({...LINUX_CODE_WEB_APP, tags: {}})
      webAppsOperations.getConfigurationSlot.mockResolvedValue(LINUX_CODE_WEB_APP.siteConfig)
      webAppsOperations.listSlotConfigurationNames.mockResolvedValue({appSettingNames: ['NODE_OPTIONS', 'DD_ENV']})

      const {code} = await runCLI(SLOT_ARGS)

      expect(code).toEqual(0)
      expect(moveAside).toHaveBeenCalledWith('/home/data/datadog-tracer', expect.any(String))
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({appSettingNames: ['DD_ENV']})
      )
    })

    test('Treats the SSI telemetry tag as a tag, not SSI state', async () => {
      webAppsOperations.get.mockResolvedValue({
        ...CONTAINER_WEB_APP,
        tags: {service: 'my-service', dd_sls_injection_mode: 'single_language'},
      })
      webAppsOperations.listApplicationSettings.mockResolvedValue({
        properties: {DD_API_KEY: process.env.DD_API_KEY, DD_SITE: 'datadoghq.com', hello: 'world'},
      })
      updateTags.mockRejectedValue(new Error('tag update failed'))

      const {code} = await runCLI(DEFAULT_ARGS)

      expect(code).toEqual(0)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {hello: 'world'},
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {properties: {tags: {}}})
    })

    test('Uninstrument sidecar and updates app settings with .NET settings', async () => {
      updateTags.mockResolvedValue({service: 'my-web-app'})
      webAppsOperations.listApplicationSettings.mockReset().mockResolvedValue({
        properties: {
          hello: 'world',
          foo: 'bar',
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          CORECLR_ENABLE_PROFILING: '1',
          CORECLR_PROFILER: '{846F5F1C-F9AE-4B07-969E-05C26BC060D8}',
          CORECLR_PROFILER_PATH: '/home/site/wwwroot/datadog/linux-x64/Datadog.Trace.ClrProfiler.Native.so',
          DD_DOTNET_TRACER_HOME: '/home/site/wwwroot/datadog',
          DD_TRACE_LOG_DIRECTORY: '/home/LogFiles/dotnet',
        },
      })
      const {code, context} = await runCLI([...DEFAULT_ARGS])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.deleteSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {hello: 'world', foo: 'bar'},
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {properties: {tags: {}}})
    })

    test('Uninstrument sidecar and updates custom app settings from config', async () => {
      updateTags.mockResolvedValue({service: 'my-web-app'})
      webAppsOperations.listApplicationSettings.mockReset().mockResolvedValue({
        properties: {
          hello: 'world',
          foo: 'bar',
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_SOME_FEATURE: 'true',
        },
      })
      const {code, context} = await runCLI([...DEFAULT_ARGS, '-e', 'DD_SOME_FEATURE=true'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.deleteSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {hello: 'world', foo: 'bar'},
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {properties: {tags: {}}})
    })

    test('Removes .NET extension from Windows app', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_WEB_APP,
        tags: {service: WINDOWS_DOTNET_WEB_APP.name},
      })
      webAppsOperations.getConfiguration.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensions
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))
      webAppsOperations.listApplicationSettings.mockClear().mockResolvedValue({
        properties: {
          DD_API_KEY: 'test-key',
          DD_SITE: 'datadoghq.com',
          hello: 'world',
        },
      })
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()

      // Verify API calls with correct arguments
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.getConfiguration).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.getConfiguration).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(deleteAzureResource).toHaveBeenCalledTimes(1)
      expect(deleteAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.DotNet`,
        '2024-11-01'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {hello: 'world'},
      })
      expect(updateTags).toHaveBeenCalledTimes(1)
      expect(updateTags).toHaveBeenCalledWith(
        WEB_APP_ID,
        expect.objectContaining({
          properties: expect.objectContaining({
            tags: {},
          }),
        })
      )
    })

    test('Removes Node.js extension from Windows app', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue({
        ...WINDOWS_NODE_WEB_APP,
        tags: {service: WINDOWS_NODE_WEB_APP.name},
      })
      webAppsOperations.getConfiguration.mockClear().mockResolvedValue(WINDOWS_NODE_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensions
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.Node.Apm'}))
      webAppsOperations.listApplicationSettings.mockClear().mockResolvedValue({
        properties: {
          DD_SERVICE: 'my-web-app',
          hello: 'world',
        },
      })
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()

      // Verify API calls
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.getConfiguration).toHaveBeenCalledTimes(1)
      expect(deleteAzureResource).toHaveBeenCalledTimes(1)
      expect(deleteAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.Node.Apm`,
        '2024-11-01'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {hello: 'world'},
      })
      expect(updateTags).toHaveBeenCalledTimes(1)
    })

    test('Removes Java extension from Windows app', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue({
        ...WINDOWS_JAVA_WEB_APP,
        tags: {service: WINDOWS_JAVA_WEB_APP.name},
      })
      webAppsOperations.getConfiguration.mockClear().mockResolvedValue(WINDOWS_JAVA_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensions
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.Java.Apm'}))
      webAppsOperations.listApplicationSettings.mockClear().mockResolvedValue({
        properties: {
          DD_ENV: 'production',
          hello: 'world',
        },
      })
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()

      // Verify API calls
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.getConfiguration).toHaveBeenCalledTimes(1)
      expect(deleteAzureResource).toHaveBeenCalledTimes(1)
      expect(deleteAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.Java.Apm`,
        '2024-11-01'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {hello: 'world'},
      })
      expect(updateTags).toHaveBeenCalledTimes(1)
    })

    test('Handles extension not found gracefully', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_WEB_APP,
        tags: {service: WINDOWS_DOTNET_WEB_APP.name},
      })
      webAppsOperations.getConfiguration.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensions
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))
      webAppsOperations.listApplicationSettings.mockClear().mockResolvedValue({
        properties: {
          DD_API_KEY: 'test-key',
          hello: 'world',
        },
      })
      deleteAzureResource.mockClear().mockRejectedValue(new Error('Extension is not installed locally'))
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()

      // Verify extension deletion was attempted but error handled gracefully
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.getConfiguration).toHaveBeenCalledTimes(1)
      expect(deleteAzureResource).toHaveBeenCalledTimes(1)

      // Verify cleanup still proceeds after error
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(updateTags).toHaveBeenCalledTimes(1)
    })

    test('Removes all Datadog extensions from Windows app', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_WEB_APP,
        tags: {service: WINDOWS_DOTNET_WEB_APP.name},
      })
      webAppsOperations.getConfiguration.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensions
        .mockClear()
        .mockReturnValue(
          asyncIterable(
            {name: 'my-web-app/Datadog.AzureAppServices.DotNet'},
            {name: 'my-web-app/Datadog.AzureAppServices.Node.Apm'},
            {name: 'my-web-app/SomeOtherExtension'}
          )
        )
      webAppsOperations.listApplicationSettings.mockClear().mockResolvedValue({
        properties: {
          DD_API_KEY: 'test-key',
          hello: 'world',
        },
      })
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toContain('Removing 2 Datadog extension(s)')
      expect(context.stdout.toString()).toContain('Datadog.AzureAppServices.DotNet')
      expect(context.stdout.toString()).toContain('Datadog.AzureAppServices.Node.Apm')

      // Verify both Datadog extensions were removed
      expect(deleteAzureResource).toHaveBeenCalledTimes(2)
      expect(deleteAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.DotNet`,
        '2024-11-01'
      )
      expect(deleteAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.Node.Apm`,
        '2024-11-01'
      )
    })

    test('Dry run mode for Windows extension removal', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_WEB_APP,
        tags: {service: WINDOWS_DOTNET_WEB_APP.name},
      })
      webAppsOperations.getConfiguration.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensions
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))
      webAppsOperations.listApplicationSettings.mockClear().mockResolvedValue({
        properties: {
          DD_API_KEY: 'test-key',
          hello: 'world',
        },
      })
      const {code, context} = await runCLI([...DEFAULT_ARGS, '--dry-run'])
      expect(context.stdout.toString()).toContain(
        '[Dry Run] Removing 1 Datadog extension(s) from my-web-app: Datadog.AzureAppServices.DotNet'
      )
      expect(context.stdout.toString()).toContain('[Dry Run] Updating Application Settings')
      expect(code).toEqual(0)

      // Verify read-only operations still happen
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.getConfiguration).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(1)

      // Verify no write operations occurred
      expect(deleteAzureResource).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
    })

    test('Exits properly if the Web App does not exist', async () => {
      webAppsOperations.get
        .mockClear()
        .mockRejectedValue({code: 'ResourceNotFound', details: {message: 'Could not find my-web-app'}})
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      // the last operations never get called due to the above failure
      expect(webAppsOperations.deleteSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.listApplicationSettings).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
    })

    test('Handles errors during sidecar uninstrumentation', async () => {
      webAppsOperations.listApplicationSettings
        .mockClear()
        .mockRejectedValue({code: 'SettingsError', details: {message: 'unable to list settings'}})
      const {code, context} = await runCLI(DEFAULT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.deleteSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      // the last operations never get called due to the above failure
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
    })

    test('Errors if no Web App is specified', async () => {
      const {code, context} = await runCLI([])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
    })

    test('Errors if the resource ID is invalid', async () => {
      const {code, context} = await runCLI(['-r', 'not-a-valid-resource-id'])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
    })

    test('Errors include all resource IDs that are invalid', async () => {
      const {code, context} = await runCLI([
        '-r',
        'not-a-valid-resource-id',
        '-r',
        'another-invalid-id',
        '-r',
        '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/my-resource-group/providers/Microsoft.Web/sites/my-web-app',
      ])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
    })

    test('Uninstruments multiple Web Apps in a single subscription', async () => {
      const {code, context} = await runCLI([
        '-r',
        '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/my-resource-group/providers/Microsoft.Web/sites/my-web-app',
        '-r',
        '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/my-resource-group/providers/Microsoft.Web/sites/my-web-app2',
      ])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.get).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app2')
      expect(webAppsOperations.deleteSiteContainer).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.deleteSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar'
      )
      expect(webAppsOperations.deleteSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app2',
        'datadog-sidecar'
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app2')
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {properties: {tags: {}}})
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID + '2', {properties: {tags: {}}})
    })

    test('Uninstrument sidecar from a slot', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue({
        ...CONTAINER_WEB_APP,
        tags: {service: 'my-service', env: 'staging', version: '1.0', ava: 'true'},
      })
      webAppsOperations.listApplicationSettingsSlot.mockReset().mockResolvedValue({
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          hello: 'world',
        },
      })
      const {code, context} = await runCLI(SLOT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.getSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(webAppsOperations.deleteSiteContainerSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging',
        'datadog-sidecar'
      )
      expect(webAppsOperations.listApplicationSettingsSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging'
      )
      expect(webAppsOperations.updateApplicationSettingsSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging',
        {
          properties: {hello: 'world'},
        }
      )
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_SLOT_ID, {properties: {tags: {ava: 'true'}}})
    })

    test('Removes Windows extension from a slot', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_WEB_APP,
        tags: {service: WINDOWS_DOTNET_WEB_APP.name},
      })
      webAppsOperations.getConfigurationSlot.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensionsSlot
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))
      webAppsOperations.listApplicationSettingsSlot.mockClear().mockResolvedValue({
        properties: {
          DD_API_KEY: 'test-key',
          DD_SITE: 'datadoghq.com',
          hello: 'world',
        },
      })
      const {code, context} = await runCLI(SLOT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()

      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.getSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(webAppsOperations.getConfiguration).not.toHaveBeenCalled()
      expect(webAppsOperations.getConfigurationSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(deleteAzureResource).toHaveBeenCalledTimes(1)
      expect(deleteAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_SLOT_ID}/siteextensions/Datadog.AzureAppServices.DotNet`,
        '2024-11-01'
      )
      expect(webAppsOperations.listApplicationSettingsSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging'
      )
      expect(webAppsOperations.updateApplicationSettingsSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging',
        {
          properties: {hello: 'world'},
        }
      )
      expect(updateTags).toHaveBeenCalledWith(
        WEB_APP_SLOT_ID,
        expect.objectContaining({
          properties: expect.objectContaining({
            tags: {},
          }),
        })
      )
    })

    test('Removes WEBSITE_PRIVATE_EXTENSIONS setting and sticky entry from a Function App slot', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_FUNCTION_APP,
        tags: {service: WINDOWS_DOTNET_FUNCTION_APP.name},
      })
      webAppsOperations.getConfigurationSlot.mockClear().mockResolvedValue(WINDOWS_DOTNET_FUNCTION_APP.siteConfig)
      webAppsOperations.listSiteExtensionsSlot
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))
      webAppsOperations.listApplicationSettingsSlot.mockClear().mockResolvedValue({
        properties: {WEBSITE_PRIVATE_EXTENSIONS: '0', DD_API_KEY: 'test-key', hello: 'world'},
      })
      // DD_ENV is left sticky on purpose; only WEBSITE_PRIVATE_EXTENSIONS is our teardown concern
      webAppsOperations.listSlotConfigurationNames
        .mockClear()
        .mockResolvedValue({appSettingNames: ['WEBSITE_PRIVATE_EXTENSIONS', 'DD_ENV']})

      const {code} = await runCLI(SLOT_ARGS)
      expect(code).toEqual(0)

      // WEBSITE_PRIVATE_EXTENSIONS (and DD settings) removed from app settings, user settings kept
      expect(webAppsOperations.updateApplicationSettingsSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging',
        {properties: {hello: 'world'}}
      )
      // sticky entry removed for WEBSITE_PRIVATE_EXTENSIONS, DD_ENV left in place
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        appSettingNames: ['DD_ENV'],
      })
    })

    test('Does not touch slot config names when uninstrumenting a non-Function-App slot', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_WEB_APP,
        tags: {service: WINDOWS_DOTNET_WEB_APP.name},
      })
      webAppsOperations.getConfigurationSlot.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP.siteConfig)
      webAppsOperations.listSiteExtensionsSlot
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))

      const {code} = await runCLI(SLOT_ARGS)
      expect(code).toEqual(0)
      expect(webAppsOperations.listSlotConfigurationNames).not.toHaveBeenCalled()
      expect(webAppsOperations.updateSlotConfigurationNames).not.toHaveBeenCalled()
    })

    test('Removes WEBSITE_PRIVATE_EXTENSIONS sticky once across multiple Function App slots', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue({
        ...WINDOWS_DOTNET_FUNCTION_APP,
        tags: {service: WINDOWS_DOTNET_FUNCTION_APP.name},
      })
      webAppsOperations.getConfigurationSlot.mockClear().mockResolvedValue(WINDOWS_DOTNET_FUNCTION_APP.siteConfig)
      webAppsOperations.listSiteExtensionsSlot
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))
      webAppsOperations.listSlotConfigurationNames
        .mockClear()
        .mockResolvedValue({appSettingNames: ['WEBSITE_PRIVATE_EXTENSIONS']})

      const {code} = await runCLI(['-r', WEB_APP_SLOT_ID, '-r', WEB_APP_ID + '/slots/staging2'])
      expect(code).toEqual(0)
      // site-level resource touched once, not once per slot
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        appSettingNames: [],
      })
    })
  })
})
