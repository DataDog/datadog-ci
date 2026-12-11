const {
  validateApiKey,
  handleSourceCodeIntegration,
  getToken,
  updateTags,
  createAzureResource,
  publishTracer,
  resolveAasTracerStaging,
  moveAside,
  webAppsOperations,
} = vi.hoisted(() => ({
  validateApiKey: vi.fn(),
  handleSourceCodeIntegration: vi.fn(),
  getToken: vi.fn(),
  updateTags: vi.fn().mockResolvedValue({}),
  createAzureResource: vi.fn().mockResolvedValue({}),
  publishTracer: vi.fn(),
  resolveAasTracerStaging: vi.fn(),
  moveAside: vi.fn(),
  webAppsOperations: {
    get: vi.fn(),
    getConfiguration: vi.fn(),
    getConfigurationSlot: vi.fn(),
    listSiteContainers: vi.fn(),
    createOrUpdateSiteContainer: vi.fn(),
    listApplicationSettings: vi.fn(),
    updateApplicationSettings: vi.fn(),
    listSiteExtensions: vi.fn(),
    stop: vi.fn(),
    start: vi.fn(),
    restart: vi.fn(),
    getSlot: vi.fn(),
    listSiteContainersSlot: vi.fn(),
    createOrUpdateSiteContainerSlot: vi.fn(),
    listApplicationSettingsSlot: vi.fn(),
    updateApplicationSettingsSlot: vi.fn(),
    listSiteExtensionsSlot: vi.fn(),
    stopSlot: vi.fn(),
    startSlot: vi.fn(),
    restartSlot: vi.fn(),
    listSlotConfigurationNames: vi.fn(),
    updateSlotConfigurationNames: vi.fn(),
  },
}))

vi.mock('fs', async () => ({
  ...(await vi.importActual('fs')),
  readFile: vi.fn().mockImplementation((a, b, callback) => callback({code: 'ENOENT'})),
}))

vi.mock('@datadog/datadog-ci-base/version', () => ({cliVersion: 'XXXX'}))

vi.mock('@datadog/datadog-ci-base/helpers/apikey', () => ({
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  newApiKeyValidator: vi.fn().mockImplementation(function () {
    return {
      validateApiKey,
    }
  }),
}))

vi.mock('@datadog/datadog-ci-base/helpers/serverless/source-code-integration', () => ({
  handleSourceCodeIntegration,
}))

vi.mock('@azure/identity', () => ({
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  DefaultAzureCredential: vi.fn().mockImplementation(function () {
    return {
      getToken,
    }
  }),
}))

const STAGED_ROOT = `/home/data/datadog-tracer/nodejs/6.0.0-${'a'.repeat(64)}`
vi.mock('../ssi-stage', () => ({
  resolveAasTracerStaging: (...args: unknown[]) => resolveAasTracerStaging(...args),
}))

vi.mock('../kudu', () => ({
  getKuduClient: vi.fn().mockImplementation(async () => ({moveAside})),
}))

vi.mock('@azure/arm-resources', () => ({
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  ResourceManagementClient: vi.fn().mockImplementation(function () {
    return {
      tagsOperations: {beginCreateOrUpdateAtScopeAndWait: updateTags},
      resources: {beginCreateOrUpdateByIdAndWait: createAzureResource},
    }
  }),
}))

import {WebSiteManagementClient} from '@azure/arm-appservice'
import {DefaultAzureCredential} from '@azure/identity'
import {makeRunCLI} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'

import {PluginCommand as InstrumentCommand} from '../commands/instrument'

import {
  CONTAINER_WEB_APP,
  LINUX_CODE_WEB_APP,
  LINUX_FUNCTION_APP,
  WINDOWS_DOTNET_WEB_APP,
  WINDOWS_DOTNET_FUNCTION_APP,
  WINDOWS_DOTNET_FUNCTION_APP_CONSUMPTION,
  WINDOWS_NODE_WEB_APP,
  WINDOWS_NODE_FUNCTION_APP,
  WINDOWS_JAVA_WEB_APP,
  WINDOWS_JAVA_FUNCTION_APP,
  DEFAULT_INSTRUMENT_ARGS,
  DEFAULT_CONFIG,
  WEB_APP_ID,
  WEB_APP_SLOT_ID,
  NULL_SUBSCRIPTION_ID,
  SLOT_INSTRUMENT_ARGS,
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

const DEFAULT_CONFIG_WITH_DEFAULT_SERVICE = {
  ...DEFAULT_CONFIG,
  service: DEFAULT_CONFIG.aasName,
}

const NODE_22_SITE_CONFIG = {...LINUX_CODE_WEB_APP.siteConfig, linuxFxVersion: 'NODE|22-lts'}

describe('aas instrument', () => {
  const runCLI = makeRunCLI(InstrumentCommand, ['aas', 'instrument'])

  describe('execute', () => {
    beforeEach(() => {
      vi.resetModules()
      getToken.mockClear().mockResolvedValue({token: 'token'})
      webAppsOperations.get.mockReset().mockResolvedValue(CONTAINER_WEB_APP)
      webAppsOperations.getConfiguration.mockReset().mockResolvedValue(CONTAINER_WEB_APP.siteConfig)
      webAppsOperations.getConfigurationSlot.mockReset().mockResolvedValue(CONTAINER_WEB_APP.siteConfig)
      webAppsOperations.listSiteContainers.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.createOrUpdateSiteContainer.mockReset().mockResolvedValue({})
      webAppsOperations.listApplicationSettings.mockReset().mockResolvedValue({properties: {}})
      webAppsOperations.updateApplicationSettings.mockReset().mockResolvedValue({})
      webAppsOperations.listSiteExtensions.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.stop.mockReset().mockResolvedValue({})
      webAppsOperations.start.mockReset().mockResolvedValue({})
      webAppsOperations.restart.mockReset().mockResolvedValue({})
      webAppsOperations.getSlot.mockReset().mockResolvedValue(CONTAINER_WEB_APP)
      webAppsOperations.listSiteContainersSlot.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.createOrUpdateSiteContainerSlot.mockReset().mockResolvedValue({})
      webAppsOperations.listApplicationSettingsSlot.mockReset().mockResolvedValue({properties: {}})
      webAppsOperations.updateApplicationSettingsSlot.mockReset().mockResolvedValue({})
      webAppsOperations.listSiteExtensionsSlot.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.stopSlot.mockReset().mockResolvedValue({})
      webAppsOperations.startSlot.mockReset().mockResolvedValue({})
      webAppsOperations.restartSlot.mockReset().mockResolvedValue({})
      webAppsOperations.listSlotConfigurationNames.mockReset().mockResolvedValue({appSettingNames: []})
      webAppsOperations.updateSlotConfigurationNames.mockReset().mockResolvedValue({})
      updateTags.mockClear().mockResolvedValue({})
      createAzureResource.mockClear().mockResolvedValue({})
      validateApiKey.mockClear().mockResolvedValue(true)
      handleSourceCodeIntegration
        .mockClear()
        .mockResolvedValue('git.commit.sha:test-sha,git.repository_url:test-remote')
      resolveAasTracerStaging.mockReset().mockResolvedValue({root: STAGED_ROOT, publish: publishTracer})
      publishTracer.mockReset().mockResolvedValue(undefined)
      moveAside.mockReset().mockResolvedValue(true)
    })

    test('Adds a sidecar and updates the application settings and tags', async () => {
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_SERVICE: 'my-web-app',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SITE: 'datadoghq.com',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {
        properties: {tags: {service: 'my-web-app', dd_sls_ci: 'vXXXX'}},
      })
      expect(webAppsOperations.restart).toHaveBeenCalled()
    })

    test('Does not treat the SSI telemetry tag as existing SSI', async () => {
      const siteConfig = {...LINUX_CODE_WEB_APP.siteConfig, linuxFxVersion: 'DOTNET|8.0'}
      webAppsOperations.get.mockResolvedValue({
        ...LINUX_CODE_WEB_APP,
        tags: {dd_sls_injection_mode: 'single_language'},
        siteConfig,
      })
      webAppsOperations.getConfiguration.mockResolvedValue(siteConfig)

      const {code} = await runCLI(DEFAULT_INSTRUMENT_ARGS)

      expect(code).toEqual(0)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          properties: expect.objectContaining({
            CORECLR_ENABLE_PROFILING: '1',
            CORECLR_PROFILER: '{846F5F1C-F9AE-4B07-969E-05C26BC060D8}',
          }),
        })
      )
    })

    test('Previews tracer injection in dry run mode without publishing', async () => {
      webAppsOperations.get.mockResolvedValue(LINUX_CODE_WEB_APP)
      webAppsOperations.getConfiguration.mockResolvedValue(NODE_22_SITE_CONFIG)

      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--apm-enabled', '--dry-run'])

      expect(code).toEqual(0)
      expect(resolveAasTracerStaging).toHaveBeenCalled()
      expect(publishTracer).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(context.stdout.toString()).toContain('Staging the nodejs tracer')
      expect(context.stdout.toString()).toContain(`NODE_OPTIONS=--require ${STAGED_ROOT}/node_modules/dd-trace/init.js`)
      expect(context.stdout.toString()).toContain('DD_TRACE_ENABLED=true')
    })

    test('Publishes the staged tracer with --apm-enabled', async () => {
      webAppsOperations.get.mockResolvedValue(LINUX_CODE_WEB_APP)
      webAppsOperations.getConfiguration.mockResolvedValue(NODE_22_SITE_CONFIG)
      publishTracer.mockResolvedValue(true)

      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--apm-enabled'])

      expect(code).toEqual(0)
      expect(publishTracer).toHaveBeenCalled()
      expect(context.stdout.toString()).toContain('Staging the nodejs tracer for my-web-app')
      expect(context.stdout.toString()).toContain('Staged the nodejs tracer for my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          properties: expect.objectContaining({
            NODE_OPTIONS: `--require ${STAGED_ROOT}/node_modules/dd-trace/init.js`,
            DD_TRACE_ENABLED: 'true',
          }),
        })
      )
      expect(moveAside).not.toHaveBeenCalled()
      expect(webAppsOperations.updateSlotConfigurationNames).not.toHaveBeenCalled()
    })

    test('Reports when the tracer is already staged with --apm-enabled', async () => {
      webAppsOperations.get.mockResolvedValue(LINUX_CODE_WEB_APP)
      webAppsOperations.getConfiguration.mockResolvedValue(NODE_22_SITE_CONFIG)
      publishTracer.mockResolvedValue(false)

      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--apm-enabled'])

      expect(code).toEqual(0)
      expect(context.stdout.toString()).toContain('The nodejs tracer is already staged for my-web-app')
    })

    test('Pins injection settings sticky when instrumenting a slot with --apm-enabled', async () => {
      webAppsOperations.getSlot.mockResolvedValue(LINUX_CODE_WEB_APP)
      webAppsOperations.getConfigurationSlot.mockResolvedValue(NODE_22_SITE_CONFIG)

      const {code} = await runCLI([...SLOT_INSTRUMENT_ARGS, '--apm-enabled'])

      expect(code).toEqual(0)
      expect(publishTracer).toHaveBeenCalled()
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          appSettingNames: expect.arrayContaining(['NODE_OPTIONS', 'LD_PRELOAD', 'JAVA_TOOL_OPTIONS']),
        })
      )
    })

    test('Removing injection without --apm-enabled warns and keeps the staged tracer', async () => {
      webAppsOperations.get.mockResolvedValue(LINUX_CODE_WEB_APP)
      webAppsOperations.getConfiguration.mockResolvedValue(NODE_22_SITE_CONFIG)
      webAppsOperations.listApplicationSettings.mockResolvedValue({
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          NODE_OPTIONS: `--require ${STAGED_ROOT}/node_modules/dd-trace/init.js`,
          DD_TRACE_ENABLED: 'true',
          DD_TAGS: '_dd.injection.mode:serverless-single-lang',
        },
      })

      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)

      expect(code).toEqual(0)
      expect(resolveAasTracerStaging).not.toHaveBeenCalled()
      expect(context.stdout.toString()).toContain('Removing automatic tracer injection')
      expect(moveAside).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          properties: expect.not.objectContaining({
            NODE_OPTIONS: expect.anything(),
            DD_TRACE_ENABLED: expect.anything(),
          }),
        })
      )
    })

    test('Honors an explicit --dotnet request when removing injection without --apm-enabled', async () => {
      webAppsOperations.get.mockResolvedValue(LINUX_CODE_WEB_APP)
      webAppsOperations.getConfiguration.mockResolvedValue(NODE_22_SITE_CONFIG)
      webAppsOperations.listApplicationSettings.mockResolvedValue({
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          NODE_OPTIONS: `--require ${STAGED_ROOT}/node_modules/dd-trace/init.js`,
          DD_TRACE_ENABLED: 'true',
          DD_TAGS: '_dd.injection.mode:serverless-single-lang',
        },
      })

      const {code} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--dotnet'])

      expect(code).toEqual(0)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          properties: expect.objectContaining({
            DD_DOTNET_TRACER_HOME: '/home/site/wwwroot/datadog',
            CORECLR_ENABLE_PROFILING: '1',
          }),
        })
      )
    })

    test('Performs no actions in dry run mode', async () => {
      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--dry-run'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
      expect(webAppsOperations.restart).not.toHaveBeenCalled()
    })

    test('Does not restart when specified', async () => {
      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--no-restart'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_SERVICE: 'my-web-app',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SITE: 'datadoghq.com',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {
        properties: {tags: {service: 'my-web-app', dd_sls_ci: 'vXXXX'}},
      })
      expect(webAppsOperations.restart).not.toHaveBeenCalled()
    })

    test('Uses a custom sidecar image when --sidecar-image is passed (containerized Linux)', async () => {
      const customImage = 'custom.io/my-image:tag'
      const {code} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--sidecar-image', customImage])
      expect(code).toEqual(0)
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        expect.objectContaining({image: customImage})
      )
    })

    test('Uses a custom sidecar image when --sidecar-image is passed (code-based Linux)', async () => {
      webAppsOperations.get.mockResolvedValue(LINUX_CODE_WEB_APP)
      const customImage = 'custom.io/my-image:tag'
      const {code} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--sidecar-image', customImage])
      expect(code).toEqual(0)
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        expect.objectContaining({image: customImage})
      )
    })

    test('Fails if not authenticated with Azure', async () => {
      getToken.mockClear().mockRejectedValue(new Error())

      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.listSiteContainers).not.toHaveBeenCalled()
      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.listApplicationSettings).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(webAppsOperations.restart).not.toHaveBeenCalled()
    })

    test('Fails if datadog API key is invalid', async () => {
      validateApiKey.mockClear().mockResolvedValue(false)

      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).not.toHaveBeenCalled()
      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.listSiteContainers).not.toHaveBeenCalled()
      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.listApplicationSettings).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
      expect(webAppsOperations.restart).not.toHaveBeenCalled()
    })

    test('Fails with network error message when API key validation throws (e.g. proxy/ECONNRESET)', async () => {
      const networkError = Object.assign(new Error('read ECONNRESET'), {code: 'ECONNRESET'})
      validateApiKey.mockClear().mockRejectedValue(networkError)

      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      const output = context.stdout.toString()
      expect(output).toContain('network error')
      expect(output).toContain('HTTP_PROXY')
      expect(output).not.toContain('Ensure you copied the value and not the Key ID')
      expect(getToken).not.toHaveBeenCalled()
      expect(webAppsOperations.get).not.toHaveBeenCalled()
    })

    test('Warns and exits if Web App is Windows but runtime cannot be detected', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue({...CONTAINER_WEB_APP, kind: 'app,windows'})
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).not.toHaveBeenCalled()
      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
      expect(webAppsOperations.restart).not.toHaveBeenCalled()
    })

    test('Installs .NET extension on Windows app', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP)
      const {code} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)

      // Verify API calls in correct order and with correct arguments
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.stop).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.stop).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(createAzureResource).toHaveBeenCalledTimes(1)
      expect(createAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.DotNet`,
        '2024-11-01',
        expect.any(Object)
      )
      expect(webAppsOperations.start).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.start).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          properties: expect.objectContaining({
            DD_API_KEY: process.env.DD_API_KEY,
            DD_SITE: 'datadoghq.com',
            DD_SERVICE: 'my-web-app',
            DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          }),
        })
      )
      expect(updateTags).toHaveBeenCalledTimes(1)
      expect(updateTags).toHaveBeenCalledWith(
        WEB_APP_ID,
        expect.objectContaining({
          properties: expect.objectContaining({
            tags: expect.objectContaining({service: 'my-web-app'}),
          }),
        })
      )
    })

    test('Installs Node.js extension on Windows app', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_NODE_WEB_APP)
      const {code} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)

      // Verify API calls
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.stop).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.stop).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(createAzureResource).toHaveBeenCalledTimes(1)
      expect(createAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.Node.Apm`,
        '2024-11-01',
        expect.any(Object)
      )
      expect(webAppsOperations.start).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.start).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(updateTags).toHaveBeenCalledTimes(1)
    })

    test('Installs Java extension on Windows app', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_JAVA_WEB_APP)
      const {code} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)

      // Verify API calls
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.stop).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.stop).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(createAzureResource).toHaveBeenCalledTimes(1)
      expect(createAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.Java.Apm`,
        '2024-11-01',
        expect.any(Object)
      )
      expect(webAppsOperations.start).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.start).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(updateTags).toHaveBeenCalledTimes(1)
    })

    test('Uses manual Windows runtime override', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP)
      const {code} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--windows-runtime', 'node'])
      expect(code).toEqual(0)

      // Verify Node extension is installed despite .NET runtime detected
      expect(createAzureResource).toHaveBeenCalledTimes(1)
      expect(createAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.Node.Apm`,
        '2024-11-01',
        expect.any(Object)
      )
    })

    test('Skips extension installation if already present', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP)
      webAppsOperations.listSiteExtensions
        .mockClear()
        .mockReturnValue(asyncIterable({name: 'my-web-app/Datadog.AzureAppServices.DotNet'}))
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(code).toEqual(0)

      // Verify extension installation was skipped
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.stop).not.toHaveBeenCalled()
      expect(createAzureResource).not.toHaveBeenCalled()
      expect(webAppsOperations.start).not.toHaveBeenCalled()

      // But env vars and tags still updated
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(1)
      expect(updateTags).toHaveBeenCalledTimes(1)
    })

    test('Dry run mode for Windows extension installation', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP)
      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--dry-run'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()

      // Verify read-only operations still happen
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(1)

      // Verify no write operations occurred
      expect(webAppsOperations.stop).not.toHaveBeenCalled()
      expect(createAzureResource).not.toHaveBeenCalled()
      expect(webAppsOperations.start).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
    })

    test('Handles error during Windows extension installation', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP)
      createAzureResource.mockClear().mockRejectedValue(new Error('extension installation failed'))
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()

      // Verify operations up to the error occurred
      expect(webAppsOperations.get).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSiteExtensions).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.stop).toHaveBeenCalledTimes(1)
      expect(createAzureResource).toHaveBeenCalledTimes(1)

      // Start should not be called if extension installation fails
      expect(webAppsOperations.start).not.toHaveBeenCalled()
    })

    test('Handles errors during sidecar instrumentation', async () => {
      webAppsOperations.createOrUpdateSiteContainer.mockClear().mockRejectedValue(new Error('sidecar error'))
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      // listApplicationSettings is now called in execute's Promise.all before instrumentSidecar
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
      expect(webAppsOperations.restart).not.toHaveBeenCalled()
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
        WEB_APP_ID,
      ])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
    })

    test('Errors if --slot is specified without -s/-g/-n', async () => {
      const {code, context} = await runCLI(['--slot', 'staging', '--no-source-code-integration'])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toContain(
        '--slot can only specified if --subscription-id, --resource-group, and --name are specified'
      )
    })

    test('Errors if resource ID has invalid sub-resource type', async () => {
      const {code, context} = await runCLI([
        '-r',
        '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/my-resource-group/providers/Microsoft.Web/sites/my-web-app/invalid/foo',
      ])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toContain('Invalid Web App (or Slot) resource ID')
    })

    test('Instruments multiple Web Apps in a single subscription', async () => {
      const {code, context} = await runCLI([
        '-r',
        WEB_APP_ID,
        '-r',
        '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/my-resource-group/providers/Microsoft.Web/sites/my-web-app2',
        '--no-source-code-integration',
      ])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app2')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app2')
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app2',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app2')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_SERVICE: 'my-web-app',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SITE: 'datadoghq.com',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app2', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_SERVICE: 'my-web-app2',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SITE: 'datadoghq.com',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID + '2', {
        properties: {tags: {service: 'my-web-app2', dd_sls_ci: 'vXXXX'}},
      })
      expect(webAppsOperations.restart).toHaveBeenCalledTimes(2)
      expect(webAppsOperations.restart).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.restart).toHaveBeenCalledWith('my-resource-group', 'my-web-app2')
    })

    test('Adds core tags to the Web App', async () => {
      const {code, context} = await runCLI([
        ...DEFAULT_INSTRUMENT_ARGS,
        '--service',
        'my-service',
        '--environment',
        'my-env',
        '--version',
        '1.0.0',
      ])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
            {name: 'DD_ENV', value: 'DD_ENV'},
            {name: 'DD_VERSION', value: 'DD_VERSION'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-service',
          DD_ENV: 'my-env',
          DD_VERSION: '1.0.0',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {
        properties: {
          tags: {
            service: 'my-service',
            env: 'my-env',
            version: '1.0.0',
            dd_sls_ci: 'vXXXX',
          },
        },
      })
      expect(webAppsOperations.restart).toHaveBeenCalled()
    })

    test('Sets additional environment variables from config', async () => {
      const {code, context} = await runCLI([
        ...DEFAULT_INSTRUMENT_ARGS,
        '--env-vars',
        'CUSTOM_VAR1=value1',
        '--env-vars',
        'CUSTOM_VAR2=value2',
      ])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
            {name: 'CUSTOM_VAR1', value: 'CUSTOM_VAR1'},
            {name: 'CUSTOM_VAR2', value: 'CUSTOM_VAR2'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SERVICE: 'my-web-app',
          DD_SITE: 'datadoghq.com',
          CUSTOM_VAR1: 'value1',
          CUSTOM_VAR2: 'value2',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {
        properties: {tags: {service: 'my-web-app', dd_sls_ci: 'vXXXX'}},
      })
      expect(webAppsOperations.restart).toHaveBeenCalled()
    })

    test('Overrides default env vars with additional env vars', async () => {
      const {code} = await runCLI([
        ...DEFAULT_INSTRUMENT_ARGS,
        '--env-vars',
        'CUSTOM_VAR1=value1',
        '--env-vars',
        'DD_AAS_INSTANCE_LOGGING_ENABLED=true',
      ])
      expect(code).toEqual(0)
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.listSiteContainers).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
            {name: 'CUSTOM_VAR1', value: 'CUSTOM_VAR1'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
      )
      expect(webAppsOperations.listApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'true',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SERVICE: 'my-web-app',
          DD_SITE: 'datadoghq.com',
          CUSTOM_VAR1: 'value1',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_ID, {
        properties: {tags: {service: 'my-web-app', dd_sls_ci: 'vXXXX'}},
      })
      expect(webAppsOperations.restart).toHaveBeenCalled()
    })

    test('Adds git metadata tags when source code integration is enabled', async () => {
      const {code} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--source-code-integration', '--upload-git-metadata'])
      expect(code).toEqual(0)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_SERVICE: 'my-web-app',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SITE: 'datadoghq.com',
          DD_TAGS: 'git.commit.sha:test-sha,git.repository_url:test-remote',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
    })

    test('Adds extra tags when provided', async () => {
      const {code} = await runCLI([
        ...DEFAULT_INSTRUMENT_ARGS,
        '--extra-tags',
        'custom:tag,another:value',
        '--no-source-code-integration',
      ])
      expect(code).toEqual(0)
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        properties: {
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          DD_API_KEY: 'PLACEHOLDER',
          DD_SERVICE: 'my-web-app',
          DD_SITE: 'datadoghq.com',
          DD_TAGS: 'custom:tag,another:value',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
    })

    test('Validates extra tags format', async () => {
      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--extra-tags', 'invalid-tag-format'])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
    })

    test('Installs .NET extension on Windows Function App (no slot)', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_DOTNET_FUNCTION_APP)
      const {code} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)

      expect(webAppsOperations.get).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.stop).toHaveBeenCalledTimes(1)
      expect(createAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_ID}/siteextensions/Datadog.AzureAppServices.DotNet`,
        '2024-11-01',
        expect.any(Object)
      )
      expect(webAppsOperations.start).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSlotConfigurationNames).not.toHaveBeenCalled()
      expect(webAppsOperations.updateSlotConfigurationNames).not.toHaveBeenCalled()
    })

    test('Installs .NET extension on Windows Function App with slot (sticky prereqs applied)', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue(WINDOWS_DOTNET_FUNCTION_APP)
      const {code} = await runCLI(SLOT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)

      expect(webAppsOperations.getSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          appSettingNames: expect.arrayContaining(['WEBSITE_PRIVATE_EXTENSIONS']),
        })
      )
      expect(webAppsOperations.updateApplicationSettingsSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging',
        expect.objectContaining({
          properties: expect.objectContaining({WEBSITE_PRIVATE_EXTENSIONS: '0'}),
        })
      )
      expect(webAppsOperations.stopSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(createAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_SLOT_ID}/siteextensions/Datadog.AzureAppServices.DotNet`,
        '2024-11-01',
        expect.any(Object)
      )
      expect(webAppsOperations.startSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')

      // WEBSITE_PRIVATE_EXTENSIONS=0 must be written to the slot before the extension install so the
      // Functions runtime releases its SiteExtensions locks beforehand (see datadog-aas-extension#457)
      expect(webAppsOperations.updateApplicationSettingsSlot.mock.invocationCallOrder[0]).toBeLessThan(
        createAzureResource.mock.invocationCallOrder[0]
      )
    })

    test('Registers DD_ENV and WEBSITE_PRIVATE_EXTENSIONS sticky together on a Function App slot with --env', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue(WINDOWS_DOTNET_FUNCTION_APP)
      const {code} = await runCLI([...SLOT_INSTRUMENT_ARGS, '--env', 'staging'])
      expect(code).toEqual(0)

      // Both names must be registered in a single read-modify-write to avoid one clobbering the other
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        expect.objectContaining({
          appSettingNames: expect.arrayContaining(['WEBSITE_PRIVATE_EXTENSIONS', 'DD_ENV']),
        })
      )
    })

    test('Rejects Windows Node.js Function App with error', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_NODE_FUNCTION_APP)
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toContain('https://docs.datadoghq.com/serverless/azure_functions')
      expect(createAzureResource).not.toHaveBeenCalled()
      expect(webAppsOperations.stop).not.toHaveBeenCalled()
    })

    test('Rejects Windows Java Function App with error', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_JAVA_FUNCTION_APP)
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toContain('https://docs.datadoghq.com/serverless/azure_functions')
      expect(createAzureResource).not.toHaveBeenCalled()
      expect(webAppsOperations.stop).not.toHaveBeenCalled()
    })

    test('Rejects Linux Function App with error', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(LINUX_FUNCTION_APP)
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toContain('https://docs.datadoghq.com/serverless/azure_functions')
      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.stop).not.toHaveBeenCalled()
    })

    test('Rejects Windows .NET Function App on a Consumption plan with error', async () => {
      webAppsOperations.get.mockClear().mockResolvedValue(WINDOWS_DOTNET_FUNCTION_APP_CONSUMPTION)
      const {code, context} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toContain('Dedicated (App Service) or Premium plan')
      expect(context.stdout.toString()).toContain('https://docs.datadoghq.com/serverless/azure_functions')
      expect(createAzureResource).not.toHaveBeenCalled()
      expect(webAppsOperations.stop).not.toHaveBeenCalled()
    })

    test('Validates windows runtime parameter', async () => {
      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--windows-runtime', 'invalid'])
      expect(code).toEqual(1)
      expect(context.stdout.toString()).toMatchSnapshot()
    })

    test('Ignores --musl flag and warns on non-containerized dotnet apps', async () => {
      const siteConfig = {linuxFxVersion: 'DOTNETCORE|9.0'}
      webAppsOperations.get.mockClear().mockResolvedValue({...CONTAINER_WEB_APP, siteConfig})
      webAppsOperations.getConfiguration.mockResolvedValue(siteConfig)
      const {code, context} = await runCLI([...DEFAULT_INSTRUMENT_ARGS, '--musl', '--dotnet'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(webAppsOperations.getConfiguration).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
    })

    test('Instruments a sidecar on a slot', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue(CONTAINER_WEB_APP)
      const {code, context} = await runCLI([...SLOT_INSTRUMENT_ARGS, '--env', 'staging'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(getToken).toHaveBeenCalled()
      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.getSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(webAppsOperations.listSiteContainersSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging'
      )
      expect(webAppsOperations.createOrUpdateSiteContainerSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging',
        'datadog-sidecar',
        {
          environmentVariables: expect.arrayContaining([
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
          ]),
          image: 'index.docker.io/datadog/serverless-init:latest',
          isMain: false,
          targetPort: '8126',
        }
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
          properties: {
            DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
            DD_ENV: 'staging',
            DD_SERVICE: 'my-web-app',
            DD_API_KEY: 'PLACEHOLDER',
            DD_SITE: 'datadoghq.com',
            WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
          },
        }
      )
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_SLOT_ID, {
        properties: {tags: {service: 'my-web-app', env: 'staging', dd_sls_ci: 'vXXXX'}},
      })
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        appSettingNames: ['DD_ENV'],
      })
      expect(webAppsOperations.restartSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
    })

    test('Does not update slot config names if DD_ENV is already sticky', async () => {
      webAppsOperations.listSlotConfigurationNames.mockReset().mockResolvedValue({appSettingNames: ['DD_ENV']})
      const {code} = await runCLI([...SLOT_INSTRUMENT_ARGS, '--env', 'staging'])
      expect(code).toEqual(0)
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateSlotConfigurationNames).not.toHaveBeenCalled()
    })

    test('Does not mark DD_ENV sticky for non-slot instrumentation', async () => {
      const {code} = await runCLI(DEFAULT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)
      expect(webAppsOperations.listSlotConfigurationNames).not.toHaveBeenCalled()
    })

    test('Does not mark DD_ENV sticky when --env is not set', async () => {
      const {code} = await runCLI(SLOT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)
      expect(webAppsOperations.listSlotConfigurationNames).not.toHaveBeenCalled()
    })

    test('Does not update slot config names in dry run', async () => {
      const {code} = await runCLI([...SLOT_INSTRUMENT_ARGS, '--env', 'staging', '--dry-run'])
      expect(code).toEqual(0)
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateSlotConfigurationNames).not.toHaveBeenCalled()
    })

    test('Registers DD_ENV sticky once when instrumenting multiple slots of the same site', async () => {
      const {code} = await runCLI([
        '-r',
        WEB_APP_ID,
        '-r',
        WEB_APP_SLOT_ID,
        '-r',
        WEB_APP_ID + '/slots/staging2',
        '--env',
        'staging',
        '--no-source-code-integration',
      ])
      expect(code).toEqual(0)
      // slotConfigNames is site-level, so we read and write it once for the whole
      // site even though two slots were instrumented -- no concurrent 409 race.
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.listSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app')
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledTimes(1)
      expect(webAppsOperations.updateSlotConfigurationNames).toHaveBeenCalledWith('my-resource-group', 'my-web-app', {
        appSettingNames: ['DD_ENV'],
      })
    })

    test('Installs Windows extension on a slot', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue(WINDOWS_DOTNET_WEB_APP)
      const {code} = await runCLI(SLOT_INSTRUMENT_ARGS)
      expect(code).toEqual(0)

      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.getSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(webAppsOperations.listSiteExtensionsSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging'
      )
      expect(webAppsOperations.stopSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(createAzureResource).toHaveBeenCalledWith(
        `${WEB_APP_SLOT_ID}/siteextensions/Datadog.AzureAppServices.DotNet`,
        '2024-11-01',
        expect.any(Object)
      )
      expect(webAppsOperations.startSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(webAppsOperations.updateApplicationSettingsSlot).toHaveBeenCalledTimes(1)
      expect(updateTags).toHaveBeenCalledWith(
        WEB_APP_SLOT_ID,
        expect.objectContaining({
          properties: expect.objectContaining({
            tags: expect.objectContaining({service: 'my-web-app'}),
          }),
        })
      )
    })

    test('Instruments a slot via resource ID', async () => {
      webAppsOperations.getSlot.mockClear().mockResolvedValue(CONTAINER_WEB_APP)
      const {code, context} = await runCLI(['-r', WEB_APP_SLOT_ID, '--no-source-code-integration'])
      expect(code).toEqual(0)
      expect(context.stdout.toString()).toMatchSnapshot()
      expect(webAppsOperations.get).not.toHaveBeenCalled()
      expect(webAppsOperations.getSlot).toHaveBeenCalledWith('my-resource-group', 'my-web-app', 'staging')
      expect(webAppsOperations.listSiteContainersSlot).toHaveBeenCalledWith(
        'my-resource-group',
        'my-web-app',
        'staging'
      )
      expect(updateTags).toHaveBeenCalledWith(WEB_APP_SLOT_ID, expect.any(Object))
    })
  })

  describe('addTags', () => {
    test('keeps SSI tag updates best effort', async () => {
      const command = new InstrumentCommand()
      command.context = {stdout: {write: vi.fn()}} as any
      command.dryRun = false
      Reflect.set(command, 'resourceClient', {
        tagsOperations: {beginCreateOrUpdateAtScopeAndWait: updateTags},
      })
      updateTags.mockRejectedValue(new Error('tag update failed'))

      await expect(
        command.addTags(DEFAULT_CONFIG_WITH_DEFAULT_SERVICE, NULL_SUBSCRIPTION_ID, 'rg', {name: 'app'}, {}, true)
      ).resolves.toBeUndefined()
    })
  })

  describe('instrumentSidecar', () => {
    let command: InstrumentCommand
    let client: WebSiteManagementClient

    beforeEach(() => {
      command = new InstrumentCommand()
      // no-dd-sa:typescript-best-practices/no-unsafe-assignment
      command.context = {stdout: {write: vi.fn()}} as any
      command.dryRun = false

      client = new WebSiteManagementClient(new DefaultAzureCredential(), NULL_SUBSCRIPTION_ID)

      vi.resetModules()
      getToken.mockClear().mockResolvedValue({token: 'token'})
      webAppsOperations.get.mockReset().mockResolvedValue(CONTAINER_WEB_APP)
      webAppsOperations.listSiteContainers.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.createOrUpdateSiteContainer.mockReset().mockResolvedValue({})
      webAppsOperations.listApplicationSettings.mockReset().mockResolvedValue({properties: {}})
      webAppsOperations.updateApplicationSettings.mockReset().mockResolvedValue({})
      webAppsOperations.restart.mockReset().mockResolvedValue({})
      webAppsOperations.getSlot.mockReset().mockResolvedValue(CONTAINER_WEB_APP)
      webAppsOperations.listSiteContainersSlot.mockReset().mockReturnValue(asyncIterable())
      webAppsOperations.createOrUpdateSiteContainerSlot.mockReset().mockResolvedValue({})
      webAppsOperations.listApplicationSettingsSlot.mockReset().mockResolvedValue({properties: {}})
      webAppsOperations.updateApplicationSettingsSlot.mockReset().mockResolvedValue({})
      webAppsOperations.restartSlot.mockReset().mockResolvedValue({})
      updateTags.mockClear().mockResolvedValue({})
    })

    test('creates sidecar if not present and updates app settings', async () => {
      await command.instrumentSidecar(
        client,
        DEFAULT_CONFIG_WITH_DEFAULT_SERVICE,
        'rg',
        {name: 'app'},
        {},
        LINUX_CODE_WEB_APP
      )

      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith('rg', 'app', 'datadog-sidecar', {
        image: 'index.docker.io/datadog/serverless-init:latest',
        targetPort: '8126',
        isMain: false,
        environmentVariables: expect.arrayContaining([
          {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
          {name: 'DD_API_KEY', value: 'DD_API_KEY'},
          {name: 'DD_SITE', value: 'DD_SITE'},
          {name: 'DD_SERVICE', value: 'DD_SERVICE'},
        ]),
      })
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('rg', 'app', {
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
    })

    test('adds .NET settings when the config option is specified', async () => {
      await command.instrumentSidecar(
        client,
        {...DEFAULT_CONFIG_WITH_DEFAULT_SERVICE, isDotnet: true},
        'rg',
        {name: 'app'},
        {},
        LINUX_CODE_WEB_APP
      )

      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith('rg', 'app', 'datadog-sidecar', {
        image: 'index.docker.io/datadog/serverless-init:latest',
        targetPort: '8126',
        isMain: false,
        environmentVariables: expect.arrayContaining([
          {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
          {name: 'DD_API_KEY', value: 'DD_API_KEY'},
          {name: 'DD_SITE', value: 'DD_SITE'},
          {name: 'DD_SERVICE', value: 'DD_SERVICE'},
          {name: 'DD_DOTNET_TRACER_HOME', value: 'DD_DOTNET_TRACER_HOME'},
          {name: 'DD_TRACE_LOG_DIRECTORY', value: 'DD_TRACE_LOG_DIRECTORY'},
          {name: 'CORECLR_ENABLE_PROFILING', value: 'CORECLR_ENABLE_PROFILING'},
          {name: 'CORECLR_PROFILER', value: 'CORECLR_PROFILER'},
          {name: 'CORECLR_PROFILER_PATH', value: 'CORECLR_PROFILER_PATH'},
        ]),
      })
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('rg', 'app', {
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          CORECLR_ENABLE_PROFILING: '1',
          CORECLR_PROFILER: '{846F5F1C-F9AE-4B07-969E-05C26BC060D8}',
          CORECLR_PROFILER_PATH: '/home/site/wwwroot/datadog/linux-x64/Datadog.Trace.ClrProfiler.Native.so',
          DD_DOTNET_TRACER_HOME: '/home/site/wwwroot/datadog',
          DD_TRACE_LOG_DIRECTORY: '/home/LogFiles/dotnet',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
    })

    test('adds musl .NET settings when the config options are specified', async () => {
      await command.instrumentSidecar(
        client,
        {...DEFAULT_CONFIG_WITH_DEFAULT_SERVICE, isDotnet: true, isMusl: true},
        'rg',
        {name: 'app'},
        {},
        LINUX_CODE_WEB_APP
      )

      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalledWith('rg', 'app', 'datadog-sidecar', {
        image: 'index.docker.io/datadog/serverless-init:latest',
        targetPort: '8126',
        isMain: false,
        environmentVariables: expect.arrayContaining([
          {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
          {name: 'DD_API_KEY', value: 'DD_API_KEY'},
          {name: 'DD_SITE', value: 'DD_SITE'},
          {name: 'DD_SERVICE', value: 'DD_SERVICE'},
          {name: 'DD_DOTNET_TRACER_HOME', value: 'DD_DOTNET_TRACER_HOME'},
          {name: 'DD_TRACE_LOG_DIRECTORY', value: 'DD_TRACE_LOG_DIRECTORY'},
          {name: 'CORECLR_ENABLE_PROFILING', value: 'CORECLR_ENABLE_PROFILING'},
          {name: 'CORECLR_PROFILER', value: 'CORECLR_PROFILER'},
          {name: 'CORECLR_PROFILER_PATH', value: 'CORECLR_PROFILER_PATH'},
        ]),
      })
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalledWith('rg', 'app', {
        properties: {
          DD_API_KEY: process.env.DD_API_KEY,
          DD_SITE: 'datadoghq.com',
          DD_SERVICE: 'my-web-app',
          DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
          CORECLR_ENABLE_PROFILING: '1',
          CORECLR_PROFILER: '{846F5F1C-F9AE-4B07-969E-05C26BC060D8}',
          CORECLR_PROFILER_PATH: '/home/site/wwwroot/datadog/linux-musl-x64/Datadog.Trace.ClrProfiler.Native.so',
          DD_DOTNET_TRACER_HOME: '/home/site/wwwroot/datadog',
          DD_TRACE_LOG_DIRECTORY: '/home/LogFiles/dotnet',
          WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
        },
      })
    })

    test('updates sidecar if present but config is incorrect', async () => {
      webAppsOperations.listSiteContainers.mockReturnValue(
        asyncIterable({
          name: 'datadog-sidecar',
          image: 'wrong-image',
          targetPort: '8126',
          environmentVariables: [
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
          ],
        })
      )
      webAppsOperations.listApplicationSettings.mockResolvedValue({properties: {}})
      webAppsOperations.createOrUpdateSiteContainer.mockResolvedValue({})
      webAppsOperations.updateApplicationSettings.mockResolvedValue({})

      await command.instrumentSidecar(
        client,
        DEFAULT_CONFIG_WITH_DEFAULT_SERVICE,
        'rg',
        {name: 'app'},
        {},
        LINUX_CODE_WEB_APP
      )

      expect(webAppsOperations.createOrUpdateSiteContainer).toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).toHaveBeenCalled()
    })

    test('does not update sidecar if config is correct', async () => {
      webAppsOperations.get.mockResolvedValue({...CONTAINER_WEB_APP, tags: {service: 'my-web-app'}})
      webAppsOperations.listSiteContainers.mockReturnValue(
        asyncIterable({
          name: 'datadog-sidecar',
          image: 'index.docker.io/datadog/serverless-init:latest',
          targetPort: '8126',
          environmentVariables: [
            {name: 'DD_AAS_INSTANCE_LOGGING_ENABLED', value: 'DD_AAS_INSTANCE_LOGGING_ENABLED'},
            {name: 'DD_API_KEY', value: 'DD_API_KEY'},
            {name: 'DD_SITE', value: 'DD_SITE'},
            {name: 'DD_SERVICE', value: 'DD_SERVICE'},
            {name: 'WEBSITES_ENABLE_APP_SERVICE_STORAGE', value: 'WEBSITES_ENABLE_APP_SERVICE_STORAGE'},
          ],
        })
      )
      const existingEnvVars = {
        DD_API_KEY: process.env.DD_API_KEY!,
        DD_SITE: 'datadoghq.com',
        DD_SERVICE: 'my-web-app',
        DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
        WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
      }

      await command.instrumentSidecar(
        client,
        DEFAULT_CONFIG_WITH_DEFAULT_SERVICE,
        'rg',
        {name: 'app'},
        existingEnvVars,
        LINUX_CODE_WEB_APP
      )
      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
      expect(updateTags).not.toHaveBeenCalled()
    })

    test('does not call Azure APIs in dry run mode', async () => {
      command.dryRun = true
      webAppsOperations.listSiteContainers.mockReturnValue(asyncIterable())

      await command.instrumentSidecar(
        client,
        DEFAULT_CONFIG_WITH_DEFAULT_SERVICE,
        'rg',
        {name: 'app'},
        {},
        LINUX_CODE_WEB_APP
      )

      expect(webAppsOperations.createOrUpdateSiteContainer).not.toHaveBeenCalled()
      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
    })

    test('does not update app settings if no changes needed', async () => {
      webAppsOperations.listSiteContainers.mockReturnValue(asyncIterable())
      const existingEnvVars = {
        DD_API_KEY: process.env.DD_API_KEY!,
        DD_SITE: 'datadoghq.com',
        DD_SERVICE: 'my-web-app',
        DD_AAS_INSTANCE_LOGGING_ENABLED: 'false',
        WEBSITES_ENABLE_APP_SERVICE_STORAGE: 'true',
      }

      await command.instrumentSidecar(
        client,
        DEFAULT_CONFIG_WITH_DEFAULT_SERVICE,
        'rg',
        {name: 'app'},
        existingEnvVars,
        LINUX_CODE_WEB_APP
      )

      expect(webAppsOperations.updateApplicationSettings).not.toHaveBeenCalled()
    })
  })
})
