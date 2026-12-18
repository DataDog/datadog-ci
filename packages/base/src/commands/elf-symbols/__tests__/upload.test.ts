import {execSync} from 'child_process'
import fs from 'fs'
import os from 'os'
import zlib from 'zlib'

import type * as helpers from '../helpers'
import type {MultipartFileValue, MultipartPayload, MultipartStringValue} from '@datadog/datadog-ci-base/helpers/upload'
import type {Mock} from 'vitest'

import {createCommand, makeRunCLI} from '@datadog/datadog-ci-base/helpers/__tests__/testing-tools'
import {
  expectRepositoryPartBuiltOnce,
  makeFakeRepositoryData,
} from '@datadog/datadog-ci-base/helpers/git/__tests__/repository-payload-testing-tools'
import {getRepositoryData, TrackedFilesMatcher} from '@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data'
import {UploadStatus} from '@datadog/datadog-ci-base/helpers/upload'
import {cliVersion} from '@datadog/datadog-ci-base/version'
import upath from 'upath'

import {getElfFileMetadata} from '../elf'
import {ElfClass} from '../elf-constants'
import {supportsZstdCompression, uploadMultipartHelper} from '../helpers'
import {renderArgumentMissingError, renderCompressionInfo, renderInvalidSymbolsLocation} from '../renderer'
import {ElfSymbolsUploadCommand} from '../upload'

type ZlibWithZstd = typeof zlib & {
  zstdDecompressSync?: (buf: Buffer) => Buffer
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const readUploadedElfPath = async (filePath: string) => {
  const bytes = await fs.promises.readFile(filePath)
  const isZstd = bytes.subarray(0, 4).equals(ZSTD_MAGIC)
  const fhd = isZstd && bytes.length > 4 ? bytes[4] : 0
  // eslint-disable-next-line no-bitwise
  const hasFrameContentSize = isZstd && (fhd & 0xe0) !== 0
  // eslint-disable-next-line no-bitwise
  const hasChecksum = isZstd && (fhd & 0x04) !== 0
  const zstdDecompressSync = (zlib as ZlibWithZstd).zstdDecompressSync
  if (!isZstd || typeof zstdDecompressSync !== 'function') {
    return {path: filePath, isZstd, hasFrameContentSize, hasChecksum, cleanup: async () => {}}
  }

  const tmpDir = await fs.promises.mkdtemp(upath.join(os.tmpdir(), 'elf-zstd-test-'))
  const decompressedPath = upath.join(tmpDir, 'decompressed')
  await fs.promises.writeFile(decompressedPath, zstdDecompressSync(bytes))

  return {
    path: decompressedPath,
    isZstd,
    hasFrameContentSize,
    hasChecksum,
    cleanup: () => fs.promises.rm(tmpDir, {recursive: true, force: true}),
  }
}

vi.mock('@datadog/datadog-ci-base/helpers/utils', async () => ({
  ...(await vi.importActual('@datadog/datadog-ci-base/helpers/utils')),
  performSubCommand: vi.fn(),
}))

vi.mock('@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data', async () => ({
  ...(await vi.importActual('@datadog/datadog-ci-base/helpers/git/format-git-sourcemaps-data')),
  getRepositoryData: vi.fn(),
}))

vi.mock('../helpers', async () => {
  const actual = await vi.importActual<typeof helpers>('../helpers')

  return {
    ...actual,
    supportsZstdCompression: vi.fn(() => actual.supportsZstdCompression()),
    uploadMultipartHelper: vi.fn(() => Promise.resolve(UploadStatus.Success)),
  }
})

const fixtureDir = './src/commands/elf-symbols/__tests__/fixtures'
const commonMetadata = {
  cli_version: cliVersion,
  origin: 'datadog-ci',
  origin_version: cliVersion,
  type: 'elf_symbol_file',
  overwrite: false,
  generate_cfi_cache: false,
}

const requireObjcopy = () => {
  try {
    execSync('objcopy --version', {stdio: 'ignore'})
  } catch {
    throw new Error(
      'objcopy is not installed — these tests require binutils.\nTo install on macOS: brew install binutils'
    )
  }
}

describe('elf-symbols upload', () => {
  const runCommand = async (prepFunction: (command: ElfSymbolsUploadCommand) => void) => {
    const command = createCommand(ElfSymbolsUploadCommand)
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
      const nonExistentSymbolsLocation = `${fixtureDir}/does-not-exist`
      const {exitCode, context} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [nonExistentSymbolsLocation]
      })
      const errorOutput = context.stderr.toString()

      expect(exitCode).not.toBe(0)
      expect(errorOutput).toContain(renderInvalidSymbolsLocation(nonExistentSymbolsLocation))
    })

    test('uses API Key from env over config from JSON file', async () => {
      requireObjcopy()
      const {exitCode, context} = await runCommand((cmd) => {
        cmd['configPath'] = `${fixtureDir}/config/datadog-ci.json`
        cmd['symbolsLocations'] = [fixtureDir]
        process.env.DATADOG_API_KEY = 'fake_api_key'
      })
      const output = context.stdout.toString().split('\n')

      expect(exitCode).toBe(0)

      expect(output).toContain('API keys were specified both in a configuration file and in the environment.')
      expect(output).toContain('The environment API key ending in _key will be used.')
    })
  })

  describe('getElfSymbolFiles', () => {
    test('should find all symbol files', async () => {
      const command = createCommand(ElfSymbolsUploadCommand)
      const files = await command['getElfSymbolFiles'](fixtureDir)
      expect(files.map((f) => f.filename)).toEqual([
        `${fixtureDir}/.debug/dyn_aarch64.debug`,
        `${fixtureDir}/dyn_aarch64`,
        `${fixtureDir}/dyn_aarch64_nobuildid`,
        `${fixtureDir}/dyn_x86_64`,
        `${fixtureDir}/exec_aarch64`,
        `${fixtureDir}/exec_arm_big`,
        `${fixtureDir}/exec_arm_little`,
      ])
    })

    test('should accept elf file with only dynamic symbols if --upload-dynamic-symbols option is passed', async () => {
      const command = createCommand(ElfSymbolsUploadCommand)
      command['acceptDynamicSymbolTableAsSymbolSource'] = true
      const files = await command['getElfSymbolFiles'](fixtureDir)

      expect(files.map((f) => f.filename)).toEqual([
        `${fixtureDir}/.debug/dyn_aarch64.debug`,
        `${fixtureDir}/dyn_aarch64`,
        `${fixtureDir}/dyn_aarch64_nobuildid`,
        `${fixtureDir}/dyn_x86_64`,
        `${fixtureDir}/exec_aarch64`,
        `${fixtureDir}/exec_arm_big`,
        `${fixtureDir}/exec_arm_little`,
        `${fixtureDir}/go_x86_64_both_gnu_and_go_build_id`,
        `${fixtureDir}/go_x86_64_only_go_build_id`,
      ])
    })

    test('should throw an error when input is a single non-elf file', async () => {
      const command = createCommand(ElfSymbolsUploadCommand)
      await expect(command['getElfSymbolFiles'](`${fixtureDir}/non_elf_file`)).rejects.toThrow(/is not an ELF file/)
    })

    test('should throw an error when input is a single elf file without symbols', async () => {
      const command = createCommand(ElfSymbolsUploadCommand)
      await expect(command['getElfSymbolFiles'](`${fixtureDir}/go_x86_64_only_go_build_id`)).rejects.toThrow(
        /because it has no debug info, nor symbols/
      )
    })

    test('should not throw an error when a directory (except top-level) is not readable', async () => {
      const command = createCommand(ElfSymbolsUploadCommand)
      let tmpDir
      let tmpSubDir
      try {
        tmpDir = fs.mkdtempSync(upath.join(os.tmpdir(), 'elf-tests-'))
        tmpSubDir = fs.mkdtempSync(upath.join(tmpDir, 'unreadable-'))
        fs.chmodSync(tmpSubDir, 0o200)
        await expect(command['getElfSymbolFiles'](tmpDir)).resolves.toEqual([])
      } finally {
        if (tmpSubDir) {
          // node 23 fails to remove the directory if it's not readable
          fs.chmodSync(tmpSubDir, 0o700)
        }
        if (tmpDir) {
          fs.rmSync(tmpDir, {recursive: true})
        }
      }
    })
  })

  describe('upload', () => {
    test('creates correct metadata payload', async () => {
      const command = createCommand(ElfSymbolsUploadCommand)
      command['symbolsLocations'] = [fixtureDir]

      command['gitData'] = {
        hash: 'fake-git-hash',
        remote: 'fake-git-remote',
        trackedFilesMatcher: new TrackedFilesMatcher([]),
      }

      const elfFileMatadata = {
        arch: 'x86_64',
        filename: './a/b/c/fake-filename',
        isElf: true,
        littleEndian: true,
        elfClass: ElfClass.ELFCLASS64,
        hasDebugInfo: false,
        hasDynamicSymbolTable: true,
        hasSymbolTable: true,
        hasCode: true,
        hasEhFrame: true,
        gnuBuildId: 'fake-gnu-build-id',
        goBuildId: 'fake-go-build-id',
        fileHash: 'fake-file-hash',
        elfType: 'EXEC',
        sectionHeaders: [],
      }
      const metadata = command['getMappingMetadata'](elfFileMatadata)

      expect(metadata).toEqual({
        ...commonMetadata,
        arch: 'x86_64',
        gnu_build_id: 'fake-gnu-build-id',
        go_build_id: 'fake-go-build-id',
        file_hash: 'fake-file-hash',
        git_commit_sha: 'fake-git-hash',
        git_repository_url: 'fake-git-remote',
        symbol_source: 'symbol_table',
        filename: 'fake-filename',
      })

      command['replaceExisting'] = true
      const metadataReplaceExisting = command['getMappingMetadata'](elfFileMatadata)

      expect(metadataReplaceExisting).toEqual({...metadata, overwrite: true})
    })

    test.each([false, true])('includes unwind information only when opted in: %s', async (includeUnwindInfo) => {
      requireObjcopy()
      const uploadMock = vi.mocked(uploadMultipartHelper)
      uploadMock.mockImplementationOnce(async (_requestBuilder, payload) => {
        const metadata = JSON.parse((payload.content.get('event') as MultipartStringValue).value)
        const file = payload.content.get('elf_symbol_file') as MultipartFileValue
        const uploaded = await readUploadedElfPath(file.path)
        try {
          const uploadedElf = await getElfFileMetadata(uploaded.path)

          expect(metadata.generate_cfi_cache).toBe(includeUnwindInfo)
          expect(uploadedElf.hasEhFrame).toBe(includeUnwindInfo)
          expect(uploadedElf.hasDebugInfo).toBe(true)
        } finally {
          await uploaded.cleanup()
        }

        return UploadStatus.Success
      })

      const runCLI = makeRunCLI(ElfSymbolsUploadCommand, ['elf-symbols', 'upload'])
      const args = ['--disable-git', `${fixtureDir}/dyn_aarch64`]
      if (includeUnwindInfo) {
        args.push('--include-unwind-info')
      }
      const {code} = await runCLI(args, {DD_BETA_COMMANDS_ENABLED: '1'})

      expect(code).toBe(0)
      expect(uploadMock).toHaveBeenCalledTimes(1)
    })

    test('compresses elf symbol file with zstd and disables HTTP gzip when supported', async () => {
      requireObjcopy()
      const hasZstd = supportsZstdCompression()
      const uploadMock = vi.mocked(uploadMultipartHelper)
      uploadMock.mockImplementationOnce(async (_requestBuilder, payload, opts) => {
        const file = payload.content.get('elf_symbol_file') as MultipartFileValue
        expect(file.options.filename).toBe('elf_symbol_file')
        expect(opts.useGzip).toBe(!hasZstd)

        const uploaded = await readUploadedElfPath(file.path)
        try {
          expect(uploaded.isZstd).toBe(hasZstd)
          expect(uploaded.hasFrameContentSize).toBe(hasZstd)
          expect(uploaded.hasChecksum).toBe(hasZstd)
          const uploadedElf = await getElfFileMetadata(uploaded.path)
          expect(uploadedElf.isElf).toBe(true)
          expect(uploadedElf.hasDebugInfo).toBe(true)
        } finally {
          await uploaded.cleanup()
        }

        return UploadStatus.Success
      })

      const {exitCode, context} = await runCommand((cmd) => {
        cmd['disableGit'] = true
        cmd['symbolsLocations'] = [`${fixtureDir}/dyn_aarch64`]
      })

      expect(exitCode).toBe(0)
      expect(context.stdout.toString()).toContain(renderCompressionInfo(hasZstd))
      expect(uploadMock).toHaveBeenCalledTimes(1)
    })

    test('falls back to uncompressed file with HTTP gzip when zstd is not supported', async () => {
      requireObjcopy()
      vi.mocked(supportsZstdCompression).mockReturnValueOnce(false)
      const uploadMock = vi.mocked(uploadMultipartHelper)
      uploadMock.mockImplementationOnce(async (_requestBuilder, payload, opts) => {
        const file = payload.content.get('elf_symbol_file') as MultipartFileValue
        expect(file.options.filename).toBe('elf_symbol_file')
        expect(opts.useGzip).toBe(true)

        const uploaded = await readUploadedElfPath(file.path)
        try {
          expect(uploaded.isZstd).toBe(false)
          const uploadedElf = await getElfFileMetadata(uploaded.path)
          expect(uploadedElf.isElf).toBe(true)
          expect(uploadedElf.hasDebugInfo).toBe(true)
        } finally {
          await uploaded.cleanup()
        }

        return UploadStatus.Success
      })

      const {exitCode, context} = await runCommand((cmd) => {
        cmd['disableGit'] = true
        cmd['symbolsLocations'] = [`${fixtureDir}/dyn_aarch64`]
      })

      expect(exitCode).toBe(0)
      expect(context.stdout.toString()).toContain(renderCompressionInfo(false))
      expect(uploadMock).toHaveBeenCalledTimes(1)
    })

    test('uploads correct multipart payload with multiple locations', async () => {
      requireObjcopy()
      const {exitCode} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [
          `${fixtureDir}/dyn_aarch64`,
          `${fixtureDir}/exec_aarch64`,
          `${fixtureDir}/go_x86_64_both_gnu_and_go_build_id`,
        ]
        cmd['acceptDynamicSymbolTableAsSymbolSource'] = true
      })

      const expectedMetadata = [
        {
          ...commonMetadata,
          file_hash: 'd19d63194275d385e3dd852b80d5ba7a',
          gnu_build_id: '32cc243a7921912e295d578637cff3a0b8a4c627',
          go_build_id: '',
          arch: 'aarch64',
          filename: 'exec_aarch64',
          symbol_source: 'debug_info',
        },
        {
          ...commonMetadata,
          file_hash: '5ba2907faebb8002de89711d5f0f005c',
          gnu_build_id: '90aef8b4a3cd45d758501e49d1d9844736c872cd',
          go_build_id: '',
          arch: 'aarch64',
          filename: 'dyn_aarch64',
          symbol_source: 'debug_info',
        },
        {
          ...commonMetadata,
          file_hash: '70c9cab66acf4f5c715119b0999c20a4',
          gnu_build_id: '6a5e565db576fe96acd8ab12bf857eb36f8afdf4',
          go_build_id: 'tUhrGOwxi48kXlLhYlY3/WlmPekR2qonrFvofssLt/8beXJbt0rDaHhn3I6x8D/IA6Zd8Qc8Rsh_bFKoPVn',
          arch: 'x86_64',
          filename: 'go_x86_64_both_gnu_and_go_build_id',
          symbol_source: 'dynamic_symbol_table',
        },
      ]

      expect(uploadMultipartHelper).toHaveBeenCalledTimes(expectedMetadata.length)
      const metadata = (uploadMultipartHelper as Mock).mock.calls.map((call) => {
        const payload = call[1] as MultipartPayload
        const mappingFileItem = payload.content.get('elf_symbol_file') as MultipartFileValue
        expect(mappingFileItem).toBeTruthy()
        expect(mappingFileItem.options.filename).toBe('elf_symbol_file')

        return JSON.parse((payload.content.get('event') as MultipartStringValue).value)
      })
      const getId = (m: any) => m.gnu_build_id || m.go_build_id || m.file_hash
      metadata.sort((a, b) => getId(a).localeCompare(getId(b)))
      expectedMetadata.sort((a, b) => getId(a).localeCompare(getId(b)))
      expect(metadata).toEqual(expectedMetadata)
      expect(exitCode).toBe(0)
    })

    test('builds the repository part once and attaches it to every upload', async () => {
      requireObjcopy()
      const repositoryData = makeFakeRepositoryData()
      vi.mocked(getRepositoryData).mockResolvedValueOnce(repositoryData)
      const spy = vi.spyOn(repositoryData.trackedFilesMatcher, 'rawTrackedFilesList')

      const {exitCode} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [`${fixtureDir}/dyn_aarch64`, `${fixtureDir}/exec_aarch64`]
      })

      expect(exitCode).toBe(0)
      expectRepositoryPartBuiltOnce(
        vi.mocked(uploadMultipartHelper).mock.calls.map((call) => call[1]),
        spy
      )
    })

    test('uploads correct multipart payload without repository', async () => {
      requireObjcopy()
      const {exitCode} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [fixtureDir]
      })

      const expectedMetadata = [
        {
          ...commonMetadata,
          file_hash: 'd19d63194275d385e3dd852b80d5ba7a',
          gnu_build_id: '32cc243a7921912e295d578637cff3a0b8a4c627',
          go_build_id: '',
          arch: 'aarch64',
          filename: 'exec_aarch64',
          symbol_source: 'debug_info',
        },
        {
          ...commonMetadata,
          file_hash: '5ba2907faebb8002de89711d5f0f005c',
          gnu_build_id: '90aef8b4a3cd45d758501e49d1d9844736c872cd',
          go_build_id: '',
          arch: 'aarch64',
          filename: 'dyn_aarch64',
          symbol_source: 'debug_info',
        },
        {
          ...commonMetadata,
          file_hash: '40a0f8378cf61c89c325a397edaa0dd2',
          gnu_build_id: '90aef8b4a3cd45d758501e49d1d9844736c872cd',
          go_build_id: '',
          arch: 'x86_64',
          filename: 'dyn_x86_64',
          symbol_source: 'debug_info',
        },
        {
          ...commonMetadata,
          file_hash: '3c8e0a68a99a3a03836d225a33ac1f8d',
          gnu_build_id: '623209afd6c408f9009e57fad28782f056112daf',
          go_build_id: '',
          arch: 'arm',
          filename: 'exec_arm_big',
          symbol_source: 'debug_info',
        },
        {
          ...commonMetadata,
          file_hash: '708ef04fdf761682c36bc4c062420c37',
          gnu_build_id: '18c30e2d7200682b5ab36c83060c9d6fcd083a3a',
          go_build_id: '',
          arch: 'arm',
          filename: 'exec_arm_little',
          symbol_source: 'symbol_table',
        },
        {
          ...commonMetadata,
          file_hash: 'b3af701d97f2e6872a05d2b6f67bf0cd',
          gnu_build_id: '',
          go_build_id: '',
          arch: 'aarch64',
          filename: 'dyn_aarch64_nobuildid',
          symbol_source: 'debug_info',
        },
      ]

      expect(uploadMultipartHelper).toHaveBeenCalledTimes(expectedMetadata.length)
      const metadata = (uploadMultipartHelper as Mock).mock.calls.map((call) => {
        const payload = call[1] as MultipartPayload
        const mappingFileItem = payload.content.get('elf_symbol_file') as MultipartFileValue
        expect(mappingFileItem).toBeTruthy()
        expect(mappingFileItem.options.filename).toBe('elf_symbol_file')

        return JSON.parse((payload.content.get('event') as MultipartStringValue).value)
      })
      const getId = (m: any) => ((m.gnu_build_id || m.go_build_id || m.file_hash) as string) + '-' + (m.arch as string)
      metadata.sort((a, b) => getId(a).localeCompare(getId(b)))
      expectedMetadata.sort((a, b) => getId(a).localeCompare(getId(b)))
      expect(metadata).toEqual(expectedMetadata)
      expect(exitCode).toBe(0)
    })

    test('skips upload on dry run', async () => {
      requireObjcopy()
      const {exitCode} = await runCommand((cmd) => {
        cmd['symbolsLocations'] = [fixtureDir]
        cmd['dryRun'] = true
      })

      expect(uploadMultipartHelper).not.toHaveBeenCalled()
      expect(exitCode).toBe(0)
    })
  })
})
