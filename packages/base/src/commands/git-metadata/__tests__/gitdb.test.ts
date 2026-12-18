import childProcess from 'child_process'
import fs from 'fs'
import {mkdtemp} from 'fs/promises'
import os from 'os'

import type * as fsPromises from 'fs/promises'
import type * as simpleGit from 'simple-git'
import type {Mock} from 'vitest'

import upath from 'upath'

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>()

  return {...actual, mkdtemp: vi.fn(actual.mkdtemp)}
})

vi.mock('../../../helpers/request', async () => ({
  ...(await vi.importActual('../../../helpers/request')),
  httpRequest: vi.fn(),
}))

import {Logger, LogLevel} from '../../../helpers/logger'
import * as requestModule from '../../../helpers/request'
import {getRequestBuilder} from '../../../helpers/utils'
import {uploadPackfile, uploadToGitDB} from '../gitdb'

describe('gitdb', () => {
  const tmpdir = upath.join(os.tmpdir(), 'random')

  const temporaryPackFile = `${tmpdir}/1000-87ce64f636853fbebc05edfcefe9cccc28a7968b.pack`
  const secondTemporaryPackFile = `${tmpdir}/1000-cc424c261da5e261b76d982d5d361a023556e2aa.pack`

  beforeAll(() => {
    process.env.DD_API_KEY = 'api-key'
    vi.spyOn(global.Math, 'random').mockReturnValue(0.1)
  })

  beforeEach(() => {
    fs.mkdirSync(tmpdir, {
      recursive: true,
    })
    vi.mocked(mkdtemp).mockResolvedValue(tmpdir)
    fs.writeFileSync(temporaryPackFile, '')
    fs.writeFileSync(secondTemporaryPackFile, '')
  })

  afterEach(() => {
    vi.mocked(mkdtemp).mockReset()
  })

  afterAll(() => {
    delete process.env.DD_API_KEY
    vi.spyOn(global.Math, 'random').mockRestore()
  })

  const logger = new Logger((_) => {}, LogLevel.INFO)
  const request = getRequestBuilder({
    apiKey: 'api-key',
    baseUrl: 'https://api.datadoghq.com',
  })
  const testError = new Error('call failed')

  // This is a bit hacky but the documentation of simpleGit asks you to depend on
  // a behavior of VersionResult which is not defined in its typings: it has an
  // override on toString. Here I am replicating this toString behavior so that
  // the tests pass. See https://github.com/steveukx/git-js/blob/d184c13273abca4b6572c260f9625c19f944d4f7/simple-git/src/lib/tasks/version.ts#L15-L39
  const newGitVersion: simpleGit.VersionResult = Object.defineProperty(
    {
      major: 2,
      minor: 41,
      patch: 0,
      agent: '',
      installed: true,
    },
    'toString',
    {
      value() {
        return `${this.major}.${this.minor}.${this.patch}`
      },
      configurable: false,
      enumerable: false,
    }
  )
  const oldGitVersion: simpleGit.VersionResult = Object.defineProperty(
    {
      major: 2,
      minor: 20,
      patch: 3,
      agent: '',
      installed: true,
    },
    'toString',
    {
      value() {
        return `${this.major}.${this.minor}.${this.patch}`
      },
      configurable: false,
      enumerable: false,
    }
  )

  const defaultRemoteNameNotConfigured = {
    key: 'clone.defaultRemoteName',
    paths: [],
    scopes: new Map<string, string[]>(),
    // eslint-disable-next-line no-null/no-null
    value: null,
    values: [],
  }

  type MockParam<I, O> = {
    input: I | undefined
    output: O | Error
  }
  interface MockParams {
    getConfig: MockParam<string, simpleGit.ConfigGetResult>[]
    fetch: MockParam<string[], any>[]
    getRemotes: MockParam<void, any>[]
    log: MockParam<string[], any>[]
    raw: MockParam<string[], string>[]
    revparse: MockParam<string, any>[]
    version: MockParam<void, simpleGit.VersionResult>[]
    execSync: MockParam<string, Buffer>[]
    httpRequest: MockParam<
      {
        url: string
        data: any
      },
      any
    >[]
  }

  class MockAll {
    public simpleGit: {
      getConfig: Mock
      fetch: Mock
      getRemotes: Mock
      log: Mock
      raw: Mock
      revparse: Mock
      version: Mock
    }
    public execSync: Mock
    public httpRequest: Mock

    private getConfigMetExpectations: () => void
    private fetchMetExpectations: () => void
    private getRemotesMetExpectations: () => void
    private logMetExpectations: () => void
    private rawMetExpectations: () => void
    private revparseMetExpectations: () => void
    private versionMetExpectations: () => void
    private execSyncMetExpectations: () => void
    private httpRequestMetExpectations: () => void

    private httpRequestCalls: {
      url: string
      data: string | undefined
    }[]

    constructor(mockParams: MockParams) {
      this.simpleGit = {
        getConfig: vi.fn(),
        fetch: vi.fn(),
        getRemotes: vi.fn(),
        log: vi.fn(),
        raw: vi.fn(),
        revparse: vi.fn(),
        version: vi.fn(),
      }
      // call spyOn on these two mocks to make sure the underlying implementation is never called
      // as the default behavior of spyOn is to actually call the initial implem if not overridden
      this.execSync = vi.spyOn(childProcess, 'execSync').mockImplementation(() => '') as Mock
      this.httpRequest = vi.mocked(requestModule.httpRequest)
      this.httpRequest.mockResolvedValue({
        data: {},
        status: 200,
        statusText: '',
        headers: {},
        config: {},
      })

      const initMockWithParams = <I, O>(mock: Mock, params: MockParam<I, O>[], promise: boolean, name = '') => {
        params.forEach((param) => {
          if (param.output instanceof Error) {
            mock = mock.mockImplementationOnce((..._: any) => {
              // eslint-disable-next-line @typescript-eslint/only-throw-error
              throw param.output
            })
          } else {
            if (promise) {
              mock = mock.mockResolvedValueOnce(param.output)
            } else {
              mock = mock.mockReturnValueOnce(param.output)
            }
          }
        })

        return () => {
          try {
            expect(mock.mock.calls).toHaveLength(params.length)
            params.forEach((param, i) => {
              if (param.input !== undefined) {
                expect(mock.mock.calls[i][0]).toStrictEqual(param.input)
              }
            })
          } catch (e) {
            // To make it easier to debug the tests

            console.log('Error in', name, 'mock')
            throw e
          }
        }
      }

      this.getConfigMetExpectations = initMockWithParams(
        this.simpleGit.getConfig,
        mockParams.getConfig,
        true,
        'getConfig'
      )
      this.fetchMetExpectations = initMockWithParams(this.simpleGit.fetch, mockParams.fetch, true, 'fetch')
      this.getRemotesMetExpectations = initMockWithParams(
        this.simpleGit.getRemotes,
        mockParams.getRemotes,
        true,
        'getRemotes'
      )
      this.logMetExpectations = initMockWithParams(this.simpleGit.log, mockParams.log, true, 'log')
      this.rawMetExpectations = initMockWithParams(this.simpleGit.raw, mockParams.raw, true, 'raw')
      this.revparseMetExpectations = initMockWithParams(this.simpleGit.revparse, mockParams.revparse, true, 'revparse')
      this.versionMetExpectations = initMockWithParams(this.simpleGit.version, mockParams.version, true, 'version')
      this.execSyncMetExpectations = initMockWithParams(this.execSync, mockParams.execSync, false, 'execSync')

      this.httpRequestCalls = []

      // custom way of handling httpRequest
      mockParams.httpRequest.forEach((param) => {
        this.httpRequest = this.httpRequest.mockImplementationOnce(async (config: any) => {
          this.httpRequestCalls.push({url: config.url, data: config.data})
          if (param.output instanceof Error) {
            throw param.output
          }

          return param.output
        })
      })
      /* eslint-disable vitest/no-standalone-expect -- called from tests through expectCalls() */
      this.httpRequestMetExpectations = () => {
        expect(this.httpRequest.mock.calls).toHaveLength(mockParams.httpRequest.length)
        mockParams.httpRequest.forEach((param, i) => {
          if (param.input !== undefined) {
            expect(this.httpRequestCalls[i].url).toBe(param.input.url)
            if (param.input.data !== undefined) {
              const data = this.httpRequestCalls[i].data as string
              expect(JSON.parse(data)).toStrictEqual(param.input.data)
            }
          }
        })
      }
      /* eslint-enable vitest/no-standalone-expect */
    }

    public expectCalls() {
      this.getConfigMetExpectations()
      this.fetchMetExpectations()
      this.getRemotesMetExpectations()
      this.logMetExpectations()
      this.rawMetExpectations()
      this.revparseMetExpectations()
      this.versionMetExpectations()
      this.execSyncMetExpectations()
      this.httpRequestMetExpectations()
    }
  }

  test('should not work when remote is not present', async () => {
    const mocks = new MockAll({
      getConfig: [],
      fetch: [],
      getRemotes: [{input: undefined, output: testError}],
      log: [],
      raw: [],
      revparse: [],
      version: [],
      execSync: [],
      httpRequest: [],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow(testError)
    mocks.expectCalls()
  })

  test('should unshallow repository if git version is recent and backend does not have all commits already', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [
        {
          input: [
            '--shallow-since="1 month ago"',
            '--update-shallow',
            '--filter=blob:none',
            '--recurse-submodules=no',
            'origin',
            'COMMIT',
          ],
          output: '',
        },
      ],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
        // throw an exception after the update shallow to shortcut the rest of the test as we only
        // care about updating the shallow clone, not about the rest of the process for this test
        {input: undefined, output: testError},
      ],
      raw: [],
      revparse: [
        {input: '--is-shallow-repository', output: 'true'},
        {input: 'HEAD', output: 'COMMIT'},
      ],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {data: {data: []}},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow(testError)
    mocks.expectCalls()
  })

  test('should unshallow repository with custom origin value', async () => {
    // MockParam<string, simpleGit.ConfigGetResult>[]
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: {
            key: 'clone.defaultRemoteName',
            paths: [],
            scopes: new Map<string, string[]>(),
            value: 'myorigin',
            values: [],
          },
        },
        {
          input: 'clone.defaultRemoteName',
          output: {
            key: 'clone.defaultRemoteName',
            paths: [],
            scopes: new Map<string, string[]>(),
            value: 'myorigin',
            values: [],
          },
        },
      ],
      fetch: [
        {
          input: [
            '--shallow-since="1 month ago"',
            '--update-shallow',
            '--filter=blob:none',
            '--recurse-submodules=no',
            'myorigin',
            'COMMIT',
          ],
          output: '',
        },
      ],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
        // throw an exception after the update shallow to shortcut the rest of the test as we only
        // care about updating the shallow clone, not about the rest of the process for this test
        {input: undefined, output: testError},
      ],
      raw: [],
      revparse: [
        {input: '--is-shallow-repository', output: 'true'},
        {input: 'HEAD', output: 'COMMIT'},
      ],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {data: {data: []}},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow(testError)
    mocks.expectCalls()
  })

  test('should not unshallow repository if git version is old', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      // throw an exception after the failed unshallow to shortcut the rest of the test
      raw: [{input: undefined, output: testError}],
      revparse: [],
      version: [{input: undefined, output: oldGitVersion}],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {data: {data: []}},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow(testError)
    mocks.expectCalls()
  })

  test('should not unshallow repository if backend has all commits already', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [],
      revparse: [],
      version: [],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {
            data: {
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).resolves.toBe(undefined)
    mocks.expectCalls()
  })

  test('should unshallow repository if the local HEAD is a commit not pushed to the remote', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: {
            key: 'clone.defaultRemoteName',
            paths: [],
            scopes: new Map<string, string[]>(),
            value: 'origin',
            values: [],
          },
        },
        {
          input: 'clone.defaultRemoteName',
          output: {
            key: 'clone.defaultRemoteName',
            paths: [],
            scopes: new Map<string, string[]>(),
            value: 'origin',
            values: [],
          },
        },
      ],
      fetch: [
        {
          input: [
            '--shallow-since="1 month ago"',
            '--update-shallow',
            '--filter=blob:none',
            '--recurse-submodules=no',
            'origin',
            'commit',
          ],
          output: new Error('commit not found'),
        },
        {
          input: [
            '--shallow-since="1 month ago"',
            '--update-shallow',
            '--filter=blob:none',
            '--recurse-submodules=no',
            'origin',
            'origin/branch',
          ],
          output: '',
        },
      ],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
        // we short circuit the test after the unshallow
        {input: undefined, output: testError},
      ],
      raw: [],
      revparse: [
        {input: '--is-shallow-repository', output: 'true'},
        {input: 'HEAD', output: 'commit'},
        {input: '--abbrev-ref --symbolic-full-name @{upstream}', output: 'origin/branch'},
      ],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {data: {data: []}},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow(testError)
    mocks.expectCalls()
  })

  test("should unshallow repository if the CI is working on a detached HEAD or branch tracking hasn't been set up", async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: {
            key: 'clone.defaultRemoteName',
            paths: [],
            scopes: new Map<string, string[]>(),
            value: 'origin',
            values: [],
          },
        },
        {
          input: 'clone.defaultRemoteName',
          output: {
            key: 'clone.defaultRemoteName',
            paths: [],
            scopes: new Map<string, string[]>(),
            value: 'origin',
            values: [],
          },
        },
      ],
      fetch: [
        {
          input: [
            '--shallow-since="1 month ago"',
            '--update-shallow',
            '--filter=blob:none',
            '--recurse-submodules=no',
            'origin',
            'commit',
          ],
          output: new Error('commit not found'),
        },
        {
          input: [
            '--shallow-since="1 month ago"',
            '--update-shallow',
            '--filter=blob:none',
            '--recurse-submodules=no',
            'origin',
            'origin/branch',
          ],
          output: new Error('working in detached mode'),
        },
        {
          input: [
            '--shallow-since="1 month ago"',
            '--update-shallow',
            '--filter=blob:none',
            '--recurse-submodules=no',
            'origin',
          ],
          output: '',
        },
      ],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
        // we short circuit the test after the unshallow
        {input: undefined, output: testError},
      ],
      raw: [],
      revparse: [
        {input: '--is-shallow-repository', output: 'true'},
        {input: 'HEAD', output: 'commit'},
        {input: '--abbrev-ref --symbolic-full-name @{upstream}', output: 'origin/branch'},
      ],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {data: {data: []}},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow(testError)
    mocks.expectCalls()
  })

  test('should send packfiles', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [
        {
          input: [
            'rev-list',
            '--objects',
            '--no-object-names',
            '--filter=blob:none',
            '--since="1 month ago"',
            '87ce64f636853fbebc05edfcefe9cccc28a7968b',
            'cc424c261da5e261b76d982d5d361a023556e2aa',
          ],
          output: '87ce64f636853fbebc05edfcefe9cccc28a7968b\ncc424c261da5e261b76d982d5d361a023556e2aa\n',
        },
      ],
      revparse: [{input: '--is-shallow-repository', output: 'false'}],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [
        {
          input: `git pack-objects --compression=9 --max-pack-size=3m ${tmpdir}/1000`,
          output: Buffer.from('87ce64f636853fbebc05edfcefe9cccc28a7968b\ncc424c261da5e261b76d982d5d361a023556e2aa\n'),
        },
      ],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {data: {data: []}},
        },
        {
          input: {
            url: '/api/v2/git/repository/packfile',
            data: undefined,
          },
          output: {},
        },
        {
          input: {
            url: '/api/v2/git/repository/packfile',
            data: undefined,
          },
          output: {},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).resolves.toBe(undefined)
    mocks.expectCalls()
  })

  test('should override repository URL when specified', async () => {
    const mocks = new MockAll({
      getConfig: [],
      fetch: [],
      getRemotes: [],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [
        {
          input: [
            'rev-list',
            '--objects',
            '--no-object-names',
            '--filter=blob:none',
            '--since="1 month ago"',
            '87ce64f636853fbebc05edfcefe9cccc28a7968b',
            'cc424c261da5e261b76d982d5d361a023556e2aa',
          ],
          output: '87ce64f636853fbebc05edfcefe9cccc28a7968b\ncc424c261da5e261b76d982d5d361a023556e2aa\n',
        },
      ],
      revparse: [{input: '--is-shallow-repository', output: 'false'}],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [
        {
          input: `git pack-objects --compression=9 --max-pack-size=3m ${tmpdir}/1000`,
          output: Buffer.from('87ce64f636853fbebc05edfcefe9cccc28a7968b\ncc424c261da5e261b76d982d5d361a023556e2aa\n'),
        },
      ],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/mycustomrepo',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {data: {data: []}},
        },
        {
          input: {
            url: '/api/v2/git/repository/packfile',
            data: undefined,
          },
          output: {},
        },
        {
          input: {
            url: '/api/v2/git/repository/packfile',
            data: undefined,
          },
          output: {},
        },
      ],
    })
    const upload = uploadToGitDB(
      logger,
      request,
      mocks.simpleGit as any,
      false,
      'https://github.com/DataDog/mycustomrepo'
    )
    await expect(upload).resolves.toBe(undefined)
    mocks.expectCalls()
  })

  test('should omit known commits', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [
        {
          input: [
            'rev-list',
            '--objects',
            '--no-object-names',
            '--filter=blob:none',
            '--since="1 month ago"',
            '^87ce64f636853fbebc05edfcefe9cccc28a7968b',
            'cc424c261da5e261b76d982d5d361a023556e2aa',
          ],
          output: 'cc424c261da5e261b76d982d5d361a023556e2aa\n',
        },
      ],
      revparse: [{input: '--is-shallow-repository', output: 'false'}],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [
        {
          input: `git pack-objects --compression=9 --max-pack-size=3m ${tmpdir}/1000`,
          output: Buffer.from('cc424c261da5e261b76d982d5d361a023556e2aa\n'),
        },
      ],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {
            data: {
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
              ],
            },
          },
        },
        {
          input: {
            url: '/api/v2/git/repository/packfile',
            data: undefined,
          },
          output: {},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).resolves.toBe(undefined)
    mocks.expectCalls()
  })

  test('retries http requests', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [
        {
          input: [
            'rev-list',
            '--objects',
            '--no-object-names',
            '--filter=blob:none',
            '--since="1 month ago"',
            '^87ce64f636853fbebc05edfcefe9cccc28a7968b',
            'cc424c261da5e261b76d982d5d361a023556e2aa',
          ],
          output: 'cc424c261da5e261b76d982d5d361a023556e2aa\n',
        },
      ],
      revparse: [{input: '--is-shallow-repository', output: 'false'}],
      version: [{input: undefined, output: newGitVersion}],
      execSync: [
        {
          input: `git pack-objects --compression=9 --max-pack-size=3m ${tmpdir}/1000`,
          output: Buffer.from('cc424c261da5e261b76d982d5d361a023556e2aa\n'),
        },
      ],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: new Error('http error'),
        },
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {
            data: {
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
              ],
            },
          },
        },
        {
          input: {
            url: '/api/v2/git/repository/packfile',
            data: undefined,
          },
          output: {},
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).resolves.toBe(undefined)
    mocks.expectCalls()
  })

  test('includes the endpoint when the search commits request times out after retries', async () => {
    const searchCommitsError = new requestModule.RequestError('The operation was aborted due to timeout', {})
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [],
      revparse: [],
      version: [],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: searchCommitsError,
        },
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: searchCommitsError,
        },
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: searchCommitsError,
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow('search_commits request failed: The operation was aborted due to timeout')
    mocks.expectCalls()
  })

  test('includes response details when a packfile request fails', async () => {
    const httpRequest = vi.mocked(requestModule.httpRequest)
    httpRequest.mockRejectedValue(
      new requestModule.RequestError(
        'Request failed with status code 400',
        {},
        {
          data: {
            errors: [
              {
                status: '400',
                title: 'Bad Request',
              },
            ],
          },
          status: 400,
          statusText: 'Bad Request',
        }
      )
    )

    const upload = uploadPackfile(
      logger,
      request,
      'https://github.com/DataDog/datadog-ci',
      '87ce64f636853fbebc05edfcefe9cccc28a7968b',
      temporaryPackFile
    )
    await expect(upload).rejects.toThrow(
      'packfile request failed (status 400 Bad Request): ' + '{"errors":[{"status":"400","title":"Bad Request"}]}'
    )
    expect(httpRequest).toHaveBeenCalledTimes(1)
  })

  test('fail immediately if returned format is incorrect', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [],
      revparse: [],
      version: [],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {
            data: {
              data: [
                {
                  type: 'commit',
                },
                {
                  type: 'commit',
                },
              ],
            },
          },
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow('Invalid commit type response')
    mocks.expectCalls()
  })

  test('includes response details when the search commits response is invalid', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [],
      revparse: [],
      version: [],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {
            config: {},
            data: {
              errors: [
                {
                  title: 'Unexpected response',
                },
              ],
            },
            headers: {},
            status: 200,
            statusText: 'OK',
          },
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).rejects.toThrow(
      'Invalid API response from search_commits (status 200 OK): ' + '{"errors":[{"title":"Unexpected response"}]}'
    )
    mocks.expectCalls()
  })

  test('all commits are known, no packfile upload', async () => {
    const mocks = new MockAll({
      getConfig: [
        {
          input: 'clone.defaultRemoteName',
          output: defaultRemoteNameNotConfigured,
        },
      ],
      fetch: [],
      getRemotes: [
        {
          input: undefined,
          output: [{name: 'origin', refs: {push: 'https://github.com/DataDog/datadog-ci'}}],
        },
      ],
      log: [
        {
          input: ['-n 1000', '--since="1 month ago"'],
          output: {
            all: [
              {
                hash: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
              },
              {
                hash: 'cc424c261da5e261b76d982d5d361a023556e2aa',
              },
            ],
          },
        },
      ],
      raw: [],
      revparse: [],
      version: [],
      execSync: [],
      httpRequest: [
        {
          input: {
            url: '/api/v2/git/repository/search_commits',
            data: {
              meta: {
                repository_url: 'https://github.com/DataDog/datadog-ci',
              },
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
          output: {
            data: {
              data: [
                {
                  id: '87ce64f636853fbebc05edfcefe9cccc28a7968b',
                  type: 'commit',
                },
                {
                  id: 'cc424c261da5e261b76d982d5d361a023556e2aa',
                  type: 'commit',
                },
              ],
            },
          },
        },
      ],
    })
    const upload = uploadToGitDB(logger, request, mocks.simpleGit as any, false)
    await expect(upload).resolves.toBe(undefined)
    mocks.expectCalls()
  })
})
