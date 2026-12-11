/* oxlint-disable prefer-arrow/prefer-arrow-functions -- `new FormData()` requires a constructible mock */
import fs from 'fs'
import {PassThrough} from 'stream'
import zlib from 'zlib'

import FormData from 'form-data'

import {uploadCodeCoverageReport} from '../api'

vi.mock('fs')
vi.mock('zlib')

vi.mock('form-data', () => ({
  default: vi.fn(function () {
    return {
      append: vi.fn(),
      getHeaders: vi.fn().mockReturnValue({'content-type': 'multipart/form-data'}),
    }
  }),
}))

describe('uploadCodeCoverageReport', () => {
  it('removes leading dot from report filenames', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'simplecov-internal',
      spanTags: {},
      flags: ['type:unit-tests', 'jvm-21'],
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/my/path/.resultset.json'],
      basePath: '/my/base/path',
      codeowners: {path: 'CODEOWNERS', sha: 'abc123'},
      coverageConfig: {path: 'coverage.yml', sha: 'bef456'},
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    expect(appendMock).toHaveBeenCalledWith('event', expect.stringMatching(/coverage_report/), {filename: 'event.json'})
    expect(appendMock).toHaveBeenCalledWith('event', expect.stringMatching(/"codeowners.path":"CODEOWNERS"/), {
      filename: 'event.json',
    })
    expect(appendMock).toHaveBeenCalledWith('event', expect.stringMatching(/"codeowners.sha":"abc123"/), {
      filename: 'event.json',
    })
    expect(appendMock).toHaveBeenCalledWith('event', expect.stringMatching(/"config.path":"coverage.yml"/), {
      filename: 'event.json',
    })
    expect(appendMock).toHaveBeenCalledWith('event', expect.stringMatching(/"config.sha":"bef456"/), {
      filename: 'event.json',
    })
    expect(appendMock).toHaveBeenCalledWith('code_coverage_report_file', mockStream, {filename: 'resultset.json.gz'})

    expect(requestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: '/api/v2/cicovreprt',
        data: formMock,
        headers: formMock.getHeaders(),
      })
    )
  })

  it('sets base path in event', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'simplecov-internal',
      spanTags: {},
      flags: undefined,
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/my/path/.resultset.json'],
      basePath: '/my/base/path',
      codeowners: {path: 'CODEOWNERS', sha: 'abc123'},
      coverageConfig: {path: 'coverage.yml', sha: 'bef456'},
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    expect(appendMock).toHaveBeenCalledWith('event', expect.stringMatching(/"basepath":"\/my\/base\/path"/), {
      filename: 'event.json',
    })

    expect(requestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: '/api/v2/cicovreprt',
        data: formMock,
        headers: formMock.getHeaders(),
      })
    )
  })

  it('includes report.flags in event when flags provided', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: ['type:unit-tests', 'jvm-21'],
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    const eventJson = JSON.parse(eventCall?.[1])

    expect(eventJson['report.flags']).toEqual(['type:unit-tests', 'jvm-21'])
  })

  it('does not include report.flags when flags not provided', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: undefined,
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    const eventJson = JSON.parse(eventCall?.[1])

    expect(eventJson).not.toHaveProperty('report.flags')
  })

  it('includes report.ignored_source_paths in event when ignored source paths provided', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: ['type:unit-tests'],
      ignoredSourcePaths: ['**/generated/**', 'src/gen/**'],
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    const eventJson = JSON.parse(eventCall?.[1])

    // Must be a JSON array: a joined string is not the canonical wire form and the intake
    // will not read it as a list of patterns.
    expect(Array.isArray(eventJson['report.ignored_source_paths'])).toBe(true)
    expect(eventJson['report.ignored_source_paths']).toEqual(['**/generated/**', 'src/gen/**'])
    expect(eventJson['report.flags']).toEqual(['type:unit-tests'])
  })

  // A single pattern is the case a refactor is most likely to "simplify" into a bare string,
  // which the intake would then ignore, silently reinstating the configured `ignore` list.
  it('sends a single ignored source path as an array, not a string', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: undefined,
      ignoredSourcePaths: ['**/generated/**'],
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    expect(eventCall?.[1]).toContain('"report.ignored_source_paths":["**/generated/**"]')

    const eventJson = JSON.parse(eventCall?.[1])
    expect(Array.isArray(eventJson['report.ignored_source_paths'])).toBe(true)
    expect(eventJson['report.ignored_source_paths']).toEqual(['**/generated/**'])
  })

  it('omits report.ignored_source_paths when it is not an array', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: undefined,
      // Only reachable by a bug or a refactor: the type forbids it, hence the cast.
      ignoredSourcePaths: '**/generated/**,src/gen/**' as unknown as string[],
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    const eventJson = JSON.parse(eventCall?.[1])

    // The rest of the event is unaffected: dropping the tag must not disturb the upload.
    expect(eventJson).not.toHaveProperty('report.ignored_source_paths')
    expect(eventJson.type).toBe('coverage_report')
  })

  it('does not include report.ignored_source_paths when ignored source paths not provided', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: undefined,
      ignoredSourcePaths: undefined,
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    const eventJson = JSON.parse(eventCall?.[1])

    expect(eventJson).not.toHaveProperty('report.ignored_source_paths')
  })

  it('sends file_fixes as gzipped attachment when fileFixesCompressed provided', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const fileFixesCompressed = Buffer.from('fake-gzipped-data')

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: undefined,
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    // file_fixes should NOT be in event.json
    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    const eventJson = JSON.parse(eventCall?.[1])
    expect(eventJson).not.toHaveProperty('file_fixes')

    // file_fixes should be sent as a gzipped attachment
    const fileFixesCall = appendMock.mock.calls.find((call) => call[0] === 'file_fixes')
    expect(fileFixesCall).toBeDefined()
    expect(fileFixesCall?.[1]).toEqual(fileFixesCompressed)
    expect(fileFixesCall?.[2]).toEqual({filename: 'file_fixes.json.gz'})
  })

  it('does not send file_fixes attachment when fileFixesCompressed not provided', async () => {
    const requestMock = vi.fn().mockResolvedValue({status: 200})

    const fsMock = vi.mocked(fs)
    const zlibMock = vi.mocked(zlib)

    const mockStream = new PassThrough()
    fsMock.createReadStream.mockReturnValueOnce(mockStream as unknown as fs.ReadStream)
    zlibMock.createGzip.mockReturnValueOnce(mockStream as unknown as zlib.Gzip)

    const appendMock = vi.fn()
    const getHeadersMock = vi.fn().mockReturnValue({'Content-Type': 'multipart/form-data'})
    const formMock = {
      append: appendMock,
      getHeaders: getHeadersMock,
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore override constructor
    FormData.mockImplementation(function () {
      return formMock
    })

    const payload = {
      hostname: 'test-host',
      format: 'jacoco',
      spanTags: {},
      flags: undefined,
      prDiff: undefined,
      commitDiff: undefined,
      paths: ['/path/to/report.xml'],
      basePath: undefined,
      codeowners: undefined,
      coverageConfig: undefined,
      fileFixesCompressed: undefined,
    }

    const uploader = uploadCodeCoverageReport(requestMock)
    await uploader(payload)

    // No file_fixes attachment should be sent
    const fileFixesCall = appendMock.mock.calls.find((call) => call[0] === 'file_fixes')
    expect(fileFixesCall).toBeUndefined()

    // And it should not be in event.json either
    const eventCall = appendMock.mock.calls.find((call) => call[0] === 'event')
    const eventJson = JSON.parse(eventCall?.[1])
    expect(eventJson).not.toHaveProperty('file_fixes')
  })
})
