import type {MockInstance} from 'vitest'

import {makeRunCLI} from '../../../helpers/__tests__/testing-tools'
import * as gitdbModule from '../gitdb'
import {GitMetadataUploadCommand} from '../upload'

describe('execute', () => {
  const runCLI = makeRunCLI(GitMetadataUploadCommand, ['git-metadata', 'upload', '--dry-run'])
  let mockUploadToGitDB: MockInstance

  beforeEach(() => {
    mockUploadToGitDB = vi.spyOn(gitdbModule, 'uploadToGitDB').mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('runCLI', async () => {
    const {code, context} = await runCLI([], {DATADOG_API_KEY: 'PLACEHOLDER'})
    const output = context.stdout.toString().split('\n')
    output.reverse()
    expect(output[1]).toContain('[DRYRUN] Handled')
    expect(code).toBe(0)

    expect(mockUploadToGitDB).toHaveBeenCalledTimes(1)

    const [logger, requestBuilder, simpleGit, dryRun, repositoryURL] = mockUploadToGitDB.mock.calls[0]
    expect(logger).toBeDefined()
    expect(requestBuilder).toBeDefined()
    expect(simpleGit).toBeDefined()
    expect(dryRun).toBe(true)
    expect(repositoryURL).toBeUndefined()
  })

  test('runCLI returns 1 when the GitDB upload fails', async () => {
    mockUploadToGitDB.mockRejectedValue(new Error('boom'))

    const {code, context} = await runCLI([], {DATADOG_API_KEY: 'PLACEHOLDER'})
    expect(context.stdout.toString()).toContain('Could not write to GitDB: Error: boom')
    expect(code).toBe(1)
  })

  test('runCLI without api key', async () => {
    const {code, context} = await runCLI([], {DATADOG_API_KEY: ''})
    const output = context.stdout.toString().split('\n')
    output.reverse()
    expect(output[1]).toContain('Missing DD_API_KEY in your environment')
    expect(code).toBe(1)

    expect(mockUploadToGitDB).not.toHaveBeenCalled()
  })
})
