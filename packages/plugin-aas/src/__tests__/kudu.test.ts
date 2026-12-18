import type {WebSiteManagementClient} from '@azure/arm-appservice'

import {getRequestError} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import {httpRequest} from '@datadog/datadog-ci-base/helpers/request'

import {getKuduClient} from '../kudu'

vi.mock('@azure/identity', async () => ({
  // eslint-disable-next-line prefer-arrow/prefer-arrow-functions
  DefaultAzureCredential: vi.fn().mockImplementation(function () {
    return {getToken: async () => ({token: 'token'})}
  }),
}))

vi.mock('@datadog/datadog-ci-base/helpers/request', async () => ({
  ...(await vi.importActual('@datadog/datadog-ci-base/helpers/request')),
  httpRequest: vi.fn(),
}))

const client = {
  webApps: {beginListPublishingCredentialsAndWait: async () => ({scmUri: 'https://my-web-app.scm.azurewebsites.net'})},
} as unknown as WebSiteManagementClient

describe('getKuduClient publish', () => {
  test('does not replay an upload whose response the gateway lost', async () => {
    vi.mocked(httpRequest).mockRejectedValue(getRequestError(504, {}))
    const kudu = await getKuduClient(client, 'my-resource-group', {name: 'my-web-app'})

    await expect(kudu.publish('/home/data/tracer.tmp-1', Buffer.from('zip'))).rejects.toThrow('Request failed')
    expect(httpRequest).toHaveBeenCalledTimes(1)
  })
})
