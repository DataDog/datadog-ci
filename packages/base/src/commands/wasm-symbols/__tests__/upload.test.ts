import fs from 'fs'
import os from 'os'

import type {MultipartFileValue, MultipartPayload, MultipartStringValue} from '@datadog/datadog-ci-base/helpers/upload'
import type {Mock} from 'vitest'

import {createCommand} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import {
  expectRepositoryPartBuiltOnce,
  makeFakeRepositoryData,
} from '@datadog/datadog-ci-base/helpers/git/__tests__/repository-payload-testing-tools'
import {TrackedFilesMatcher, getRepositoryData} from '@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data'
import {UploadStatus} from '@datadog/datadog-ci-base/helpers/upload'
import {cliVersion} from '@datadog/datadog-ci-base/version'
import upath from 'upath'

import {uploadMultipartHelper} from '../helpers'
import {renderArgumentMissingError, renderInvalidSymbolsLocation} from '../renderer'
import {WasmSymbolsUploadCommand} from '../upload'
import {WasmSectionId} from '../wasm-constants'

import {buildCustomSection, buildSection, buildWasmModule} from './wasm-test-helpers'

vi.mock('@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data', async () => ({
  ...(await vi.importActual('@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data')),
  getRepositoryData: vi.fn(),
}))

vi.mock('../helpers', async () => ({
  ...(await vi.importActual('../helpers')),
  uploadMultipartHelper: vi.fn(() => Promise.resolve(UploadStatus.Success)),
}))

const commonMetadata = {
  cli_version: cliVersion,
  origin: 'datadog-ci',
  origin_version: cliVersion,
  type: 'wasm_symbol_file',
  overwrite: false,
}

describe('wasm-symbols upload', () => {
  let fixtureDir: string

  beforeEach(() => {
    fixtureDir = fs.mkdtempSync(upath.join(os.tmpdir(), 'wasm-upload-tests-'))
    vi.clearAllMocks()
  })

  afterEach(() => {
    fs.rmSync(fixtureDir, {recursive: true})
  })

  const writeWasmFile = (filename: string, sections: Buffer[]) => {
    const filePath = upath.join(fixtureDir, filename)
    fs.mkdirSync(upath.dirname(filePath), {recursive: true})
    fs.writeFileSync(filePath, buildWasmModule(sections))

    return filePath
  }

  const withDebugInfo = (buildId: string, codePayload: Buffer) => [
    buildCustomSection('build_id', Buffer.from(buildId, 'hex')),
    buildCustomSection('.debug_info', Buffer.from([0x00])),
    buildSection(WasmSectionId.CODE, codePayload),
  ]

  const runCommand = async (prepFunction: (command: WasmSymbolsUploadCommand) => void) => {
    const command = createCommand(WasmSymbolsUploadCommand)
    prepFunction(command)

    const exitCode = await command.execute()

    return {exitCode, context: command.context}
  }

  describe('parameter validation', () => {
    test('fails if symbols locations is empty', async () => {
      const {exitCode, context} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = []
      })
      const errorOutput = context.stderr.toString()

      expect(exitCode).not.toBe(0)
      expect(errorOutput).toContain(renderArgumentMissingError('symbols locations'))
    })

    test('fails if symbols locations does not exist', async () => {
      const nonExistentSymbolsLocation = upath.join(fixtureDir, 'does-not-exist')
      const {exitCode, context} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [nonExistentSymbolsLocation]
      })
      const errorOutput = context.stderr.toString()

      expect(exitCode).not.toBe(0)
      expect(errorOutput).toContain(renderInvalidSymbolsLocation(nonExistentSymbolsLocation))
    })
  })

  describe('getWasmSymbolFiles', () => {
    test('finds wasm files with debug info recursively', async () => {
      writeWasmFile('a.wasm', withDebugInfo('aabbcc', Buffer.from([0x01])))
      writeWasmFile('nested/b.wasm', withDebugInfo('ddeeff', Buffer.from([0x02])))

      const command = createCommand(WasmSymbolsUploadCommand)
      const files = await command['getWasmSymbolFiles'](fixtureDir)

      expect(files.map((f) => f.filename).sort()).toEqual(
        [upath.join(fixtureDir, 'a.wasm'), upath.join(fixtureDir, 'nested/b.wasm')].sort()
      )
    })

    test('skips wasm files without debug info', async () => {
      writeWasmFile('no-debug.wasm', [buildSection(WasmSectionId.CODE, Buffer.from([0x01]))])
      writeWasmFile('with-debug.wasm', withDebugInfo('aabbcc', Buffer.from([0x02])))

      const command = createCommand(WasmSymbolsUploadCommand)
      const files = await command['getWasmSymbolFiles'](fixtureDir)

      expect(files.map((f) => f.filename)).toEqual([upath.join(fixtureDir, 'with-debug.wasm')])
    })

    test('throws when a single non-wasm file is given', async () => {
      const filePath = upath.join(fixtureDir, 'not-wasm.txt')
      fs.writeFileSync(filePath, 'hello')

      const command = createCommand(WasmSymbolsUploadCommand)
      await expect(command['getWasmSymbolFiles'](filePath)).rejects.toThrow(/is not a WASM file/)
    })

    test('skips wasm files with only external debug info', async () => {
      writeWasmFile('external.wasm', [
        buildCustomSection('build_id', Buffer.from('aabbcc', 'hex')),
        buildCustomSection('external_debug_info', Buffer.from('external.debug.wasm')),
        buildSection(WasmSectionId.CODE, Buffer.from([0x01])),
      ])
      writeWasmFile('with-debug.wasm', withDebugInfo('ddeeff', Buffer.from([0x02])))

      const command = createCommand(WasmSymbolsUploadCommand)
      const files = await command['getWasmSymbolFiles'](fixtureDir)

      expect(files.map((f) => f.filename)).toEqual([upath.join(fixtureDir, 'with-debug.wasm')])
    })
  })

  describe('removeBuildIdDuplicates', () => {
    test('keeps the first-seen entry for a duplicate build id', async () => {
      writeWasmFile('a.wasm', withDebugInfo('aabbcc', Buffer.from([0x01])))
      writeWasmFile('b.wasm', withDebugInfo('aabbcc', Buffer.from([0x02])))

      const command = createCommand(WasmSymbolsUploadCommand)
      const files = await command['getWasmSymbolFiles'](fixtureDir)
      const deduped = command['removeBuildIdDuplicates'](files)

      expect(deduped).toHaveLength(1)
      expect(deduped[0].filename).toBe(upath.join(fixtureDir, 'a.wasm'))
    })
  })

  describe('upload', () => {
    test('creates correct metadata payload', () => {
      const command = createCommand(WasmSymbolsUploadCommand)
      command['symbolsLocations'] = [fixtureDir]
      command['gitData'] = {
        hash: 'fake-git-hash',
        remote: 'fake-git-remote',
        trackedFilesMatcher: new TrackedFilesMatcher([]),
      }

      const wasmFileMetadata = {
        filename: './a/b/c/fake-filename.wasm',
        isWasm: true,
        buildId: 'fake-build-id',
        hasDebugInfo: true,
        hasExternalDebugInfo: false,
      }
      const metadata = command['getMappingMetadata'](wasmFileMetadata)

      expect(metadata).toEqual({
        ...commonMetadata,
        build_id: 'fake-build-id',
        git_commit_sha: 'fake-git-hash',
        git_repository_url: 'fake-git-remote',
        filename: 'fake-filename.wasm',
      })

      command['replaceExisting'] = true
      const metadataReplaceExisting = command['getMappingMetadata'](wasmFileMetadata)
      expect(metadataReplaceExisting).toEqual({...metadata, overwrite: true})
    })

    test('uploads correct multipart payload', async () => {
      writeWasmFile('a.wasm', withDebugInfo('aabbcc', Buffer.from([0x01, 0x02])))
      writeWasmFile('b.wasm', withDebugInfo('ddeeff', Buffer.from([0x03, 0x04])))

      const {exitCode} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [fixtureDir]
      })

      expect(exitCode).toBe(0)
      expect(uploadMultipartHelper).toHaveBeenCalledTimes(2)

      const calls = (uploadMultipartHelper as Mock).mock.calls.map((call) => {
        const payload = call[1] as MultipartPayload
        const fileItem = payload.content.get('wasm_symbol_file') as MultipartFileValue
        expect(fileItem).toBeTruthy()
        expect(fileItem.options.filename).toBe('wasm_symbol_file')

        return JSON.parse((payload.content.get('event') as MultipartStringValue).value)
      })
      calls.sort((a, b) => (a.build_id as string).localeCompare(b.build_id as string))

      expect(calls).toEqual([
        {
          ...commonMetadata,
          build_id: 'aabbcc',
          filename: 'a.wasm',
        },
        {
          ...commonMetadata,
          build_id: 'ddeeff',
          filename: 'b.wasm',
        },
      ])
    })

    test('builds the repository part once and attaches it to every upload', async () => {
      writeWasmFile('a.wasm', withDebugInfo('aabbcc', Buffer.from([0x01, 0x02])))
      writeWasmFile('b.wasm', withDebugInfo('ddeeff', Buffer.from([0x03, 0x04])))
      const repositoryData = makeFakeRepositoryData()
      vi.mocked(getRepositoryData).mockResolvedValueOnce(repositoryData)
      const spy = vi.spyOn(repositoryData.trackedFilesMatcher, 'rawTrackedFilesList')

      const {exitCode} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [fixtureDir]
      })

      expect(exitCode).toBe(0)
      expectRepositoryPartBuiltOnce(
        vi.mocked(uploadMultipartHelper).mock.calls.map((call) => call[1]),
        spy
      )
    })

    test('skips upload on dry run', async () => {
      writeWasmFile('a.wasm', withDebugInfo('aabbcc', Buffer.from([0x01])))

      const {exitCode} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [fixtureDir]
        cmd['dryRun'] = true
      })

      expect(uploadMultipartHelper).not.toHaveBeenCalled()
      expect(exitCode).toBe(0)
    })
  })
})
