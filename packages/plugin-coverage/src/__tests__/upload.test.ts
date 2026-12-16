import childProcess from 'child_process'
import fs from 'fs'
import os from 'os'

import type {SpanTags} from '@datadog/datadog-ci-base/helpers/interfaces'

import {createCommand, createMockContext, makeRunCLI} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import {
  CI_GIT_MERGE_COMMIT_SHA,
  CI_PROVIDER_NAME,
  GIT_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_SHA,
} from '@datadog/datadog-ci-base/helpers/tags'
import {simpleGit} from 'simple-git'
import upath from 'upath'

import {PluginCommand as CoverageUploadCommand} from '../commands/upload'
import {jacocoFormat} from '../utils'

vi.mock('@datadog/datadog-ci-base/helpers/id', () => ({default: vi.fn()}))

// Always posix, even on Windows.
const CWD = upath.normalize(process.cwd())

describe('upload', () => {
  describe('getApiHelper', () => {
    test('should throw an error if API key is undefined', () => {
      process.env = {}
      const write = vi.fn()
      const command = createCommand(CoverageUploadCommand, {stdout: {write}})

      expect(command['getApiHelper'].bind(command)).toThrow('API key is missing')
      expect(write.mock.calls[0][0]).toContain('DD_API_KEY')
    })
  })

  describe('getMatchingCoverageReportFilesByFormat', () => {
    test('should read all coverage report files and reject invalid ones', () => {
      const command = createCommand(CoverageUploadCommand)
      command['reportPaths'] = ['src/__tests__/fixtures']

      const result = command['getMatchingCoverageReportFilesByFormat']()
      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(12)
      expect(fileNames).toContain('src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/subfolder.xml/nested-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/kover/report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/lcov.info')
      expect(fileNames).toContain('src/__tests__/fixtures/coverage.json')
      expect(fileNames).toContain('src/__tests__/fixtures/.resultset.json')
      expect(fileNames).toContain('src/__tests__/fixtures/clover.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/clover-php.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/subfolder.xml/opencover-coverage.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/subfolder.xml/cobertura.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/coverage.out')
    })

    test('should filter by format', () => {
      const command = createCommand(CoverageUploadCommand)
      command['format'] = jacocoFormat
      command['reportPaths'] = ['src/__tests__/fixtures']

      const result = command['getMatchingCoverageReportFilesByFormat']()
      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(4)
      expect(fileNames).toContain('src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/subfolder.xml/nested-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/kover/report.xml')
    })

    test('should read all coverage report files excluding ignored paths', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredPaths'] = 'src/__tests__/fixtures/subfolder.xml'
      command['reportPaths'] = ['src/__tests__/fixtures']

      const result = command['getMatchingCoverageReportFilesByFormat']()
      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(9)
      expect(fileNames).toContain('src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/kover/report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/lcov.info')
      expect(fileNames).toContain('src/__tests__/fixtures/coverage.json')
      expect(fileNames).toContain('src/__tests__/fixtures/.resultset.json')
      expect(fileNames).toContain('src/__tests__/fixtures/clover.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/clover-php.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/coverage.out')
    })

    test('should read all coverage report files excluding ignored paths specified partially', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredPaths'] = 'subfolder.xml'
      command['reportPaths'] = ['src/__tests__/fixtures']

      const result = command['getMatchingCoverageReportFilesByFormat']()
      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(9)
      expect(fileNames).toContain('src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/kover/report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/lcov.info')
      expect(fileNames).toContain('src/__tests__/fixtures/coverage.json')
      expect(fileNames).toContain('src/__tests__/fixtures/.resultset.json')
      expect(fileNames).toContain('src/__tests__/fixtures/clover.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/clover-php.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/coverage.out')
    })

    test('should allow specifying files directly', () => {
      const command = createCommand(CoverageUploadCommand)
      command['reportPaths'] = ['src/__tests__/fixtures/jacoco-report.xml', 'src/__tests__/fixtures/lcov.info']

      const result = command['getMatchingCoverageReportFilesByFormat']()
      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(2)

      expect(fileNames).toContain('src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/lcov.info')
    })

    test('should filter files by format if format is provided', () => {
      const command = createCommand(CoverageUploadCommand)
      command['format'] = 'lcov'
      command['reportPaths'] = ['src/__tests__/fixtures/jacoco-report.xml', 'src/__tests__/fixtures/lcov.info']

      const result = command['getMatchingCoverageReportFilesByFormat']()
      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(1)

      expect(fileNames).toContain('src/__tests__/fixtures/lcov.info')
    })

    test('should not fail for invalid single files', () => {
      const command = createCommand(CoverageUploadCommand)
      command['reportPaths'] = ['src/__tests__/fixtures/does-not-exist.xml']

      const result = command['getMatchingCoverageReportFilesByFormat']()

      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(0)
    })

    test('should allow folder and single unit paths', () => {
      const command = createCommand(CoverageUploadCommand)
      command['format'] = jacocoFormat
      command['reportPaths'] = [
        'src/__tests__/fixtures',
        'src/__tests__/fixtures/subfolder.xml/nested-Jacoco-report.xml',
      ]

      const result = command['getMatchingCoverageReportFilesByFormat']()

      const fileNames = Object.values(result).flatMap((paths) => paths)
      expect(fileNames.length).toEqual(4)
      expect(fileNames).toContain('src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/subfolder.xml/nested-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/kover/report.xml')
    })

    test('should not have repeated files', () => {
      const command = createCommand(CoverageUploadCommand)
      command['format'] = jacocoFormat
      command['reportPaths'] = ['src/__tests__/fixtures', 'src/__tests__/fixtures/jacoco-report.xml']

      const result = command['getMatchingCoverageReportFilesByFormat']()

      const fileNames = Object.values(result).flatMap((paths) => paths)

      expect(fileNames.length).toEqual(4)
      expect(fileNames).toContain('src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/subfolder.xml/nested-Jacoco-report.xml')
      expect(fileNames).toContain('src/__tests__/fixtures/kover/report.xml')
    })

    test('should fetch nested folders when using glob patterns', () => {
      const command = createCommand(CoverageUploadCommand)
      command['reportPaths'] = ['**/*.xml']

      const result = command['getMatchingCoverageReportFilesByFormat']()

      const fileNames = Object.values(result).flatMap((paths) => paths)
      expect(fileNames.length).toEqual(8)
      expect(fileNames).toContain('./src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/clover.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/clover-php.xml')
      // glob matches "subfolder.xml"
      expect(fileNames).toContain('./src/__tests__/fixtures/subfolder.xml/nested-Jacoco-report.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/subfolder.xml/opencover-coverage.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/subfolder.xml/cobertura.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/kover/report.xml')
    })

    test('should filter by format when using glob patterns', () => {
      const command = createCommand(CoverageUploadCommand)
      command['format'] = 'lcov'
      command['reportPaths'] = ['**']

      const result = command['getMatchingCoverageReportFilesByFormat']()

      const fileNames = Object.values(result).flatMap((paths) => paths)
      expect(fileNames.length).toEqual(2)
      expect(fileNames).toContain('./src/__tests__/fixtures/lcov.info')
      expect(fileNames).toContain('./src/__tests__/fixtures/lcov-bazel.info')
    })

    test('should fetch nested folders and ignore files that are not coverage reports', () => {
      const command = createCommand(CoverageUploadCommand)
      command['format'] = jacocoFormat
      command['reportPaths'] = ['**']

      const result = command['getMatchingCoverageReportFilesByFormat']()

      const fileNames = Object.values(result).flatMap((paths) => paths)
      expect(fileNames.length).toEqual(4)
      expect(fileNames).toContain('./src/__tests__/fixtures/other-Jacoco-report.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/jacoco-report.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/subfolder.xml/nested-Jacoco-report.xml')
      expect(fileNames).toContain('./src/__tests__/fixtures/kover/report.xml')
    })
  })

  describe('getSpanTags', () => {
    const originalEnv = process.env

    beforeEach(() => {
      process.env = {...originalEnv}
    })

    afterEach(() => {
      process.env = originalEnv
    })

    test('should parse DD_ENV environment variable', async () => {
      process.env.DD_ENV = 'ci'
      const context = createMockContext()
      const command = createCommand(CoverageUploadCommand)
      const spanTags: SpanTags = await command['getSpanTags'].call({
        config: {
          env: process.env.DD_ENV,
        },
        context,
      })
      expect(spanTags).toMatchObject({
        env: 'ci',
      })
    })

    test('should preserve explicit DD_GIT_COMMIT_SHA on Azure Repos PR builds without PR number', async () => {
      const azureSourceSha = '1111111111111111111111111111111111111111'
      const azureMergeSha = '2222222222222222222222222222222222222222'
      const explicitSha = '3333333333333333333333333333333333333333'

      process.env = {
        TF_BUILD: 'True',
        BUILD_REPOSITORY_URI: 'https://dev.azure.com/org/project/_git/repo',
        BUILD_SOURCEVERSION: azureMergeSha,
        SYSTEM_PULLREQUEST_SOURCECOMMITID: azureSourceSha,
        DD_GIT_COMMIT_SHA: explicitSha,
      }

      const command = createCommand(CoverageUploadCommand)
      const spanTags: SpanTags = await command['getSpanTags']()

      expect(spanTags[GIT_SHA]).toBe(explicitSha)
      expect(spanTags[GIT_HEAD_SHA]).toBeUndefined()

      const parentSha = '5555555555555555555555555555555555555555'
      const revparse = vi.fn().mockImplementation(async (arg: string | string[]) => {
        if (Array.isArray(arg)) {
          if (arg[0] === `${explicitSha}:code-coverage.datadog.yml`) {
            return 'config-blob-sha'
          }
          if (arg[0] === `${explicitSha}:.github/CODEOWNERS`) {
            return 'codeowners-blob-sha'
          }
          throw new Error('not found')
        }
        if (arg === `${explicitSha}^`) {
          return parentSha
        }
        if (arg === explicitSha) {
          return explicitSha
        }
        throw new Error(`unexpected revparse arg: ${arg}`)
      })
      const diff = vi.fn().mockResolvedValue('')
      command['git'] = {revparse, diff} as any
      command['disableFileFixes'] = true
      command['reportPaths'] = ['src/__tests__/fixtures/jacoco-report.xml']

      const payloads = await command['generatePayloads'](spanTags)
      expect(payloads).toHaveLength(1)
      expect(payloads[0].spanTags[GIT_SHA]).toBe(explicitSha)
      expect(payloads[0].spanTags[GIT_HEAD_SHA]).toBeUndefined()
      expect(payloads[0].coverageConfig).toEqual({path: 'code-coverage.datadog.yml', sha: 'config-blob-sha'})
      expect(payloads[0].codeowners).toEqual({path: '.github/CODEOWNERS', sha: 'codeowners-blob-sha'})
      expect(payloads[0].commitDiff).toEqual({head_sha: explicitSha, base_sha: parentSha, files: {}})
      expect(diff).toHaveBeenCalledWith(expect.arrayContaining([`${parentSha}..${explicitSha}`]))
    })

    test('should keep Azure source commit as git.commit.head.sha when DD_GIT_COMMIT_SHA is not overridden', async () => {
      const azureSourceSha = '1111111111111111111111111111111111111111'
      const azureMergeSha = '2222222222222222222222222222222222222222'

      process.env = {
        TF_BUILD: 'True',
        BUILD_REPOSITORY_URI: 'https://dev.azure.com/org/project/_git/repo',
        BUILD_SOURCEVERSION: azureMergeSha,
        SYSTEM_PULLREQUEST_SOURCECOMMITID: azureSourceSha,
      }

      const command = createCommand(CoverageUploadCommand)
      const spanTags: SpanTags = await command['getSpanTags']()

      expect(spanTags[GIT_SHA]).toBe(azureSourceSha)
      expect(spanTags[GIT_HEAD_SHA]).toBe(azureSourceSha)
    })

    test('should preserve explicit DD_GIT_COMMIT_HEAD_SHA alongside DD_GIT_COMMIT_SHA', async () => {
      const azureSourceSha = '1111111111111111111111111111111111111111'
      const explicitSha = '3333333333333333333333333333333333333333'
      const explicitHeadSha = '4444444444444444444444444444444444444444'

      process.env = {
        TF_BUILD: 'True',
        BUILD_REPOSITORY_URI: 'https://dev.azure.com/org/project/_git/repo',
        SYSTEM_PULLREQUEST_SOURCECOMMITID: azureSourceSha,
        DD_GIT_COMMIT_SHA: explicitSha,
        DD_GIT_COMMIT_HEAD_SHA: explicitHeadSha,
      }

      const command = createCommand(CoverageUploadCommand)
      const spanTags: SpanTags = await command['getSpanTags']()

      expect(spanTags[GIT_SHA]).toBe(explicitSha)
      expect(spanTags[GIT_HEAD_SHA]).toBe(explicitHeadSha)
    })

    test('should forward exported DD_CI_GIT_MERGE_COMMIT_SHA from ci-env read', async () => {
      const mergeSha = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01'
      const headSha = '724faca55efebf66fc15bfccc34577c64c5480bd'

      process.env = {
        DD_CI_PROVIDER_NAME: 'github',
        DD_CI_GIT_MERGE_COMMIT_SHA: mergeSha,
        DD_GIT_REPOSITORY_URL: 'https://github.com/DataDog/datadog-ci.git',
        DD_GIT_COMMIT_SHA: mergeSha,
        DD_GIT_COMMIT_HEAD_SHA: headSha,
      }

      const command = createCommand(CoverageUploadCommand)
      const spanTags: SpanTags = await command['getSpanTags']()

      expect(spanTags[CI_PROVIDER_NAME]).toBe('github')
      expect(spanTags[CI_GIT_MERGE_COMMIT_SHA]).toBe(mergeSha.toLowerCase())
      expect(spanTags[GIT_SHA]).toBe(mergeSha.toLowerCase())
      expect(spanTags[GIT_HEAD_SHA]).toBe(headSha)
    })
  })

  describe('disableFileFixes', () => {
    test('should default to false', () => {
      const command = createCommand(CoverageUploadCommand)
      expect(command['disableFileFixes']).toBe(false)
    })
  })

  describe('getRepoFile', () => {
    test('returns undefined when no git is available', async () => {
      const command = createCommand(CoverageUploadCommand)
      command['git'] = undefined

      const result = await command['getRepoFile'].call(command, ['code-coverage.datadog.yml'], 'deadbeef')

      expect(result).toBeUndefined()
    })

    test('returns undefined when no commit ref is available', async () => {
      // Without a commit ref, the (commit, path, file_sha) triple sent to the
      // splitter cannot be made consistent, so we must not ship a blob sha.
      const revparse = vi.fn()
      const command = createCommand(CoverageUploadCommand)
      command['git'] = {revparse} as any

      const result = await command['getRepoFile'].call(command, ['code-coverage.datadog.yml'], undefined)

      expect(result).toBeUndefined()
      expect(revparse).not.toHaveBeenCalled()
    })

    test('resolves the blob sha against the provided ref', async () => {
      const revparse = vi.fn().mockResolvedValue('blob-sha')
      const command = createCommand(CoverageUploadCommand)
      command['git'] = {revparse} as any

      const result = await command['getRepoFile'].call(command, ['code-coverage.datadog.yml'], 'deadbeef')

      expect(result).toEqual({path: 'code-coverage.datadog.yml', sha: 'blob-sha'})
      expect(revparse).toHaveBeenCalledWith(['deadbeef:code-coverage.datadog.yml'])
    })

    test('falls through to the next path when the first does not exist at ref', async () => {
      const revparse = vi.fn().mockRejectedValueOnce(new Error('does not exist')).mockResolvedValueOnce('blob-sha')
      const command = createCommand(CoverageUploadCommand)
      command['git'] = {revparse} as any

      const result = await command['getRepoFile'].call(
        command,
        ['code-coverage.datadog.yml', 'code-coverage.datadog.yaml'],
        'deadbeef'
      )

      expect(result).toEqual({path: 'code-coverage.datadog.yaml', sha: 'blob-sha'})
      expect(revparse).toHaveBeenNthCalledWith(1, ['deadbeef:code-coverage.datadog.yml'])
      expect(revparse).toHaveBeenNthCalledWith(2, ['deadbeef:code-coverage.datadog.yaml'])
    })
  })

  describe('getHeadAndBase', () => {
    // History of the repository (`main` only exists as the `origin/main` remote-tracking branch, like in CI):
    //
    //   A --- B --- C   main
    //          \
    //           F       feature (opened on A, then rebased on B)
    let directory: string
    // Environment for simple-git, which rejects some variables like `GIT_CONFIG_NOSYSTEM`
    let readOnlyGitEnv: NodeJS.ProcessEnv
    let gitEnv: NodeJS.ProcessEnv
    const shas: Record<'A' | 'B' | 'C' | 'F', string> = {A: '', B: '', C: '', F: ''}

    const runGit = (...args: string[]) =>
      childProcess.execFileSync('git', args, {cwd: directory, env: gitEnv, encoding: 'utf-8'}).trim()

    const commitFile = (name: string) => {
      fs.writeFileSync(upath.join(directory, name), `${name}\n`)
      runGit('add', name)
      runGit('commit', '--quiet', '-m', name)

      return runGit('rev-parse', 'HEAD')
    }

    const setOriginMain = (sha?: string) => {
      if (sha) {
        runGit('update-ref', 'refs/remotes/origin/main', sha)
      } else {
        runGit('update-ref', '-d', 'refs/remotes/origin/main')
      }
    }

    const createCommandWithGit = () => {
      const command = createCommand(CoverageUploadCommand)
      command['git'] = simpleGit(directory).env(readOnlyGitEnv)

      return command
    }

    beforeAll(() => {
      directory = fs.mkdtempSync(upath.join(os.tmpdir(), 'datadog-ci-coverage-merge-base-'))
      // Isolate the fixture from the Git environment and configuration of the machine running the tests.
      // Explicit `.env()` on simple-git rejects guarded keys (unlike ambient process.env, which it strips),
      // so exclude those too alongside `GIT_*` variables.
      const guardedGitEnvKeys = new Set(['EDITOR', 'PAGER', 'PREFIX', 'SSH_ASKPASS', 'VISUAL'])
      readOnlyGitEnv = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !key.toUpperCase().startsWith('GIT_') && !guardedGitEnvKeys.has(key.toUpperCase())
          )
        ),
        HOME: directory,
      }
      gitEnv = {
        ...readOnlyGitEnv,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      }

      runGit('init', '--quiet', '--initial-branch=main')
      runGit('config', 'commit.gpgsign', 'false')
      shas.A = commitFile('a.txt')
      shas.B = commitFile('b.txt')
      shas.C = commitFile('c.txt')
      runGit('checkout', '--quiet', '-b', 'feature', shas.B)
      shas.F = commitFile('f.txt')
      runGit('branch', '--quiet', '-D', 'main')
    })

    afterAll(() => {
      fs.rmSync(directory, {recursive: true, force: true})
    })

    beforeEach(() => {
      setOriginMain(undefined)
    })

    test('uses the target branch when the reported base SHA is older than the fork point', async () => {
      // GitHub can keep reporting the base SHA from when the PR was opened, even after it was rebased
      setOriginMain(shas.C)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: shas.A,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})

      const prDiff = await command['getPrDiff'](spanTags)
      expect(prDiff?.base_sha).toBe(shas.B)
      expect(Object.keys(prDiff?.files ?? {})).toEqual(['f.txt'])
    })

    test('uses the reported base SHA when it is the head of the target branch', async () => {
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: shas.C,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})
    })

    test('uses the reported base SHA when the local target branch is older than the fork point', async () => {
      setOriginMain(shas.A)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: shas.B,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})
    })

    test('resolves the target branch from its remote-tracking branch when there is no base SHA', async () => {
      setOriginMain(shas.C)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})
    })

    test('uses the target branch when the reported base SHA is not available locally', async () => {
      setOriginMain(shas.C)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: '0123456789abcdef0123456789abcdef01234567',
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})
    })

    test('returns no base when neither the base SHA nor the target branch are available locally', async () => {
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: '0123456789abcdef0123456789abcdef01234567',
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({})
      expect(await command['getPrDiff'](spanTags)).toBeUndefined()
    })

    test('trusts GIT_PULL_REQUEST_BASE_BRANCH_SHA when the local target branch points to the PR head', async () => {
      // Fork MR from fork:main -> upstream:main where origin points to the fork (so origin/main === headSha)
      setOriginMain(shas.F)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: shas.B,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})

      const prDiff = await command['getPrDiff'](spanTags)
      expect(prDiff?.base_sha).toBe(shas.B)
      expect(Object.keys(prDiff?.files ?? {})).toEqual(['f.txt'])
    })

    test('trusts GIT_PULL_REQUEST_BASE_BRANCH_SHA over a newer local target branch', async () => {
      // Explicit DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA override or CI_MERGE_REQUEST_DIFF_BASE_SHA
      setOriginMain(shas.C)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: shas.A,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.A})
    })

    test('falls back to GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA and target branch when GIT_PULL_REQUEST_BASE_BRANCH_SHA is not available locally', async () => {
      setOriginMain(shas.C)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: '0123456789abcdef0123456789abcdef01234567',
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: shas.A,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})
    })

    test('does not let the target branch replace a strict-ancestor GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA base with the PR head', async () => {
      // Custom fork checkout where origin/<baseBranch> points to the PR head
      setOriginMain(shas.F)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: shas.C,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})

      const prDiff = await command['getPrDiff'](spanTags)
      expect(prDiff?.base_sha).toBe(shas.B)
      expect(Object.keys(prDiff?.files ?? {})).toEqual(['f.txt'])
    })

    test('keeps GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA when the local target branch is older than the fork point', async () => {
      setOriginMain(shas.A)
      const command = createCommandWithGit()
      const spanTags: SpanTags = {
        [GIT_SHA]: shas.F,
        [GIT_PULL_REQUEST_BASE_BRANCH]: 'main',
        [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: shas.C,
      }

      expect(await command['getHeadAndBase'](spanTags)).toEqual({headSha: shas.F, baseSha: shas.B})
    })
  })

  describe('getFlags', () => {
    test('should return undefined when no flags provided', () => {
      const command = createCommand(CoverageUploadCommand)
      command['flags'] = undefined
      expect(command['getFlags']()).toBeUndefined()
    })

    test('should return undefined when empty flags array provided', () => {
      const command = createCommand(CoverageUploadCommand)
      command['flags'] = []
      expect(command['getFlags']()).toBeUndefined()
    })

    test('should return flags array when flags provided', () => {
      const command = createCommand(CoverageUploadCommand)
      command['flags'] = ['type:unit-tests', 'jvm-21']
      expect(command['getFlags']()).toEqual(['type:unit-tests', 'jvm-21'])
    })

    test('should throw error when more than 32 flags provided', () => {
      const command = createCommand(CoverageUploadCommand)
      command['flags'] = Array.from({length: 33}, (_, i) => `flag${i}`)
      expect(() => command['getFlags']()).toThrow('Maximum of 32 flags per report allowed, but 33 flags were provided')
    })

    test('should accept exactly 32 flags', () => {
      const command = createCommand(CoverageUploadCommand)
      command['flags'] = Array.from({length: 32}, (_, i) => `flag${i}`)
      expect(command['getFlags']()).toHaveLength(32)
    })
  })

  describe('getIgnoredSourcePaths', () => {
    test('should return undefined when option not provided', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = undefined
      expect(command['getIgnoredSourcePaths']()).toBeUndefined()
    })

    test('should return undefined when option provided without any pattern', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = ' , \n '
      expect(command['getIgnoredSourcePaths']()).toBeUndefined()
    })

    test('should split patterns without expanding them', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = 'src/__tests__/fixtures/*.xml, **/*.{js,ts}\n!src/keep.ts'
      expect(command['getIgnoredSourcePaths']()).toEqual([
        'src/__tests__/fixtures/*.xml',
        '**/*.{js,ts}',
        '!src/keep.ts',
      ])
    })

    test('should warn above 1000 patterns', () => {
      const write = vi.fn()
      const command = createCommand(CoverageUploadCommand, {stdout: {write}})
      command['ignoredSourcePaths'] = Array.from({length: 1001}, (_, i) => `path${i}/**`).join(',')

      expect(command['getIgnoredSourcePaths']()).toHaveLength(1001)
      expect(write.mock.calls.map((call: string[]) => call[0]).join('')).toContain('1001 patterns')
    })

    test('should warn above 100KB', () => {
      const write = vi.fn()
      const command = createCommand(CoverageUploadCommand, {stdout: {write}})
      command['ignoredSourcePaths'] = Array.from({length: 200}, (_, i) => `${'x'.repeat(600)}${i}/**`).join(',')

      expect(command['getIgnoredSourcePaths']()).toHaveLength(200)
      expect(write.mock.calls.map((call: string[]) => call[0]).join('')).toContain('200 patterns')
    })

    test('should not warn below the caps', () => {
      const write = vi.fn()
      const command = createCommand(CoverageUploadCommand, {stdout: {write}})
      command['ignoredSourcePaths'] = Array.from({length: 500}, (_, i) => `path${i}/**`).join(',')

      expect(command['getIgnoredSourcePaths']()).toHaveLength(500)
      expect(write).not.toHaveBeenCalled()
    })

    test('should throw above 2000 patterns', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = Array.from({length: 2001}, (_, i) => `path${i}/**`).join(',')

      expect(() => command['getIgnoredSourcePaths']()).toThrow(
        'Maximum of 2000 ignored source paths allowed, but 2001 were provided'
      )
    })

    test('should accept a pattern of exactly 1000 characters', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = 'x'.repeat(1000)
      expect(command['getIgnoredSourcePaths']()).toEqual(['x'.repeat(1000)])
    })

    test('should throw when a single pattern exceeds 1000 characters', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = `src/**,${'y'.repeat(1500)},lib/**`

      expect(() => command['getIgnoredSourcePaths']()).toThrow(
        `Ignored source path #2 is 1500 characters long, but the maximum is 1000: "${'y'.repeat(60)}..."`
      )
    })

    // Patterns stay under the per-pattern limit so this exercises the total-size cap.
    test('should throw above 256KB', () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = Array.from({length: 300}, (_, i) => `${'x'.repeat(890)}${i}/**`).join(',')

      expect(() => command['getIgnoredSourcePaths']()).toThrow('must not exceed 262144 bytes')
    })
  })

  describe('generatePayloads', () => {
    test('should thread ignored source paths into every payload', async () => {
      const command = createCommand(CoverageUploadCommand)
      command['ignoredSourcePaths'] = '**/generated/**,src/gen/**'
      command['reportPaths'] = ['src/__tests__/fixtures']

      const payloads = await command['generatePayloads']({})

      expect(payloads.length).toBeGreaterThan(1)
      for (const payload of payloads) {
        expect(payload.ignoredSourcePaths).toEqual(['**/generated/**', 'src/gen/**'])
      }
    })

    test('should leave ignored source paths unset when option not provided', async () => {
      const command = createCommand(CoverageUploadCommand)
      command['reportPaths'] = ['src/__tests__/fixtures']

      const payloads = await command['generatePayloads']({})

      expect(payloads.length).toBeGreaterThan(0)
      for (const payload of payloads) {
        expect(payload.ignoredSourcePaths).toBeUndefined()
      }
    })
  })
})

describe('execute', () => {
  const runCLI = makeRunCLI(CoverageUploadCommand, ['coverage', 'upload', '--dry-run'])

  test('relative path with double dots', async () => {
    const {context, code} = await runCLI(['src/__tests__/doesnotexist/../fixtures'])
    const output = context.stdout.toString().split('\n')
    expect(code).toBe(0)
    checkConsoleOutput(output, {
      reportPaths: ['src/__tests__/fixtures'],
    })
  })

  test('multiple paths', async () => {
    const {context, code} = await runCLI(['src/commands/coverage/first/', 'src/commands/coverage/second/'])
    const output = context.stdout.toString().split('\n')
    expect(code).toBe(0)
    checkConsoleOutput(output, {
      reportPaths: ['src/commands/coverage/first/', 'src/commands/coverage/second/'],
    })
  })

  test('absolute path', async () => {
    const {context, code} = await runCLI([CWD + '/src/__tests__/fixtures'])
    const output = context.stdout.toString().split('\n')
    expect(code).toBe(0)
    checkConsoleOutput(output, {
      reportPaths: [`${CWD}/src/__tests__/fixtures`],
    })
  })

  test('single file', async () => {
    const {context, code} = await runCLI([CWD + '/src/__tests__/fixtures/single_file.xml'])
    const output = context.stdout.toString().split('\n')
    const path = `${CWD}/src/__tests__/fixtures/single_file.xml`
    expect(code).toBe(0)
    expect(output[0]).toContain('[DRYRUN] Syncing git metadata...')
    // output[1] is "Synced git metadata in XXX seconds"
    expect(output[2]).toContain('DRY-RUN MODE ENABLED. WILL NOT UPLOAD COVERAGE REPORT')
    expect(output[3]).toContain('Starting upload')
    expect(output[4]).toContain(`Will upload code coverage report file ${path}`)
  })

  test('should accept --disable-file-fixes flag', async () => {
    const runCLIWithFlag = makeRunCLI(CoverageUploadCommand, [
      'coverage',
      'upload',
      '--dry-run',
      '--disable-file-fixes',
    ])
    const {code} = await runCLIWithFlag(['src/__tests__/fixtures'])
    expect(code).toBe(0)
  })

  test('should upload with flags in dry-run mode', async () => {
    const runCLIWithFlags = makeRunCLI(CoverageUploadCommand, [
      'coverage',
      'upload',
      '--dry-run',
      '--flags',
      'type:unit-tests',
      '--flags',
      'jvm-21',
    ])
    const {context, code} = await runCLIWithFlags(['src/__tests__/fixtures'])
    expect(code).toBe(0)
    const output = context.stdout.toString()
    expect(output).toContain('type:unit-tests')
    expect(output).toContain('jvm-21')
  })

  test('should parse --ignored-source-paths in dry-run mode', async () => {
    const runCLIWithOption = makeRunCLI(CoverageUploadCommand, [
      'coverage',
      'upload',
      '--dry-run',
      '--verbose',
      '--ignored-source-paths',
      '**/generated/**,**/*.{js,ts}',
    ])
    const {context, code} = await runCLIWithOption(['src/__tests__/fixtures'])
    expect(code).toBe(0)
    expect(context.stdout.toString()).toContain(
      'Excluding 2 source path pattern(s) from coverage: "**/generated/**", "**/*.{js,ts}"'
    )
  })

  test('should fail before uploading anything when --ignored-source-paths exceeds the cap', async () => {
    const runCLIWithOption = makeRunCLI(CoverageUploadCommand, [
      'coverage',
      'upload',
      '--dry-run',
      '--ignored-source-paths',
      Array.from({length: 2001}, (_, i) => `path${i}/**`).join(','),
    ])
    const {context, code} = await runCLIWithOption(['src/__tests__/fixtures'])
    expect(code).toBe(1)
    expect(context.stderr.toString()).toContain('Maximum of 2000 ignored source paths allowed')
    expect(context.stdout.toString()).not.toContain('Starting upload')
  })
})

interface ExpectedOutput {
  reportPaths: string[]
}

const checkConsoleOutput = (output: string[], expected: ExpectedOutput) => {
  expect(output[0]).toContain('[DRYRUN] Syncing git metadata...')
  // output[1] is "Synced git metadata in XXX seconds"
  expect(output[2]).toContain('DRY-RUN MODE ENABLED. WILL NOT UPLOAD COVERAGE REPORT')
  expect(output[3]).toContain(`Starting upload`)
  expect(output[4]).toContain(`Will look for code coverage report files in ${expected.reportPaths.join(', ')}`)
}
