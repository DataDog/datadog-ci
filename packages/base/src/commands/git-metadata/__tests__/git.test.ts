import fs from 'fs'
import os from 'os'

import * as simpleGit from 'simple-git'
import path from 'upath'

import {getCommitInfo, getGitFileHash, newSimpleGit, stripCredentials, parseGitDiff, getGitDiff} from '../git'

vi.mock('simple-git', async () => ({
  ...(await vi.importActual('simple-git')),
  simpleGit: vi.fn(),
}))

interface MockConfig {
  hash?: string
  remotes?: any[]
  trackedFiles?: string[]
  diff?: string
}

const createMockSimpleGit = (conf: MockConfig) => ({
  // eslint-disable-next-line no-null/no-null
  getConfig: (_: string) => ({value: null}),
  getRemotes: async (_: boolean) => {
    if (conf.remotes === undefined) {
      throw Error('Unexpected call to getRemotes')
    }

    return conf.remotes
  },
  raw: async (command: string) => {
    if (command === 'ls-files' && conf.trackedFiles !== undefined) {
      return conf.trackedFiles.join('\n') + '\n'
    }
    throw Error(`Unexpected call to raw(${command})`)
  },
  revparse: async (_: string) => {
    if (conf.hash === undefined) {
      throw Error('Unexpected call to revparse')
    }

    return conf.hash
  },
  diff: async (_: string) => {
    if (conf.diff === undefined) {
      throw Error('Unexpected call to diff')
    }

    return conf.diff
  },
})

describe('git', () => {
  describe('stripCredentials: git protocol', () => {
    test('should return the same value', () => {
      const input = 'git@github.com:user/project.git'

      expect(stripCredentials(input)).toBe(input)
    })
  })
  describe('stripCredentials: nothing to remove', () => {
    test('should return the same value', () => {
      const input = 'https://gitlab.com/user/project.git'

      expect(stripCredentials(input)).toBe(input)
    })
  })
  describe('stripCredentials: user:pwd', () => {
    test('should return without credentials', () => {
      const input = 'https://token:[MASKED]@gitlab.com/user/project.git'

      expect(stripCredentials(input)).toBe('https://gitlab.com/user/project.git')
    })
  })
  describe('stripCredentials: token', () => {
    test('should return without credentials', () => {
      const input = 'https://token@gitlab.com/user/project.git'

      expect(stripCredentials(input)).toBe('https://gitlab.com/user/project.git')
    })
  })
  describe('getDiff', () => {
    test('should return git diff', async () => {
      const mock = createMockSimpleGit({
        hash: 'abcd',
        diff: fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'modify_single_file.diff'), 'utf8'),
      }) as any
      const gitDiff = await getGitDiff(mock, 'HEAD^', 'HEAD')

      expect(gitDiff.head_sha).toEqual('abcd')
      expect(gitDiff.base_sha).toEqual('abcd')

      const calc = gitDiff.files['src/Calculator.java']
      expect(decode(calc.added_lines)).toEqual(new Set([11, 12]))
      expect(decode(calc.removed_lines)).toEqual(new Set([11, 12]))
    })
  })
  describe('getDiff with a real repository', () => {
    let repoDir: string

    beforeEach(() => {
      repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'datadog-ci-git-diff-'))
    })

    afterEach(() => {
      fs.rmSync(repoDir, {recursive: true, force: true})
    })

    test('should only report changed lines when diff.interHunkContext is set', async () => {
      const {simpleGit: realSimpleGit} = await vi.importActual<typeof simpleGit>('simple-git')
      const git = realSimpleGit(repoDir)
      await git.init()
      await git.addConfig('user.name', 'Test')
      await git.addConfig('user.email', 'test@example.com')
      await git.addConfig('commit.gpgsign', 'false')
      await git.addConfig('diff.interHunkContext', '1')

      fs.writeFileSync(path.join(repoDir, 'file.txt'), 'a\nb\nc\nd\n')
      await git.add('file.txt')
      await git.commit('first')
      // Change lines 1 and 3, leaving line 2 unchanged between them.
      fs.writeFileSync(path.join(repoDir, 'file.txt'), 'A\nb\nC\nd\n')
      await git.add('file.txt')
      await git.commit('second')

      const gitDiff = await getGitDiff(git, 'HEAD^', 'HEAD')
      await git.addConfig('diff.interHunkContext', '0')
      const separateHunksDiff = await getGitDiff(git, 'HEAD^', 'HEAD')

      // Only the 2 changed lines are reported, as when the hunks are not merged.
      expect(gitDiff.files).toEqual(separateHunksDiff.files)
      expect(decode(gitDiff.files['file.txt'].added_lines).size).toBe(2)
      expect(decode(gitDiff.files['file.txt'].removed_lines).size).toBe(2)
    })
  })
  describe('getCommitInfo', () => {
    test('should return commit info from simple git', async () => {
      const mock = createMockSimpleGit({
        hash: 'abcd',
        remotes: [{name: 'first', refs: {push: 'https://git-repo'}}],
        trackedFiles: ['myfile.js'],
      }) as any
      const commitInfo = await getCommitInfo(mock)

      expect(commitInfo).toBeDefined()
      expect(commitInfo.hash).toBe('abcd')
      expect(commitInfo.trackedFiles).toStrictEqual(['myfile.js'])
      expect(commitInfo.remote).toBe('https://git-repo/')
    })

    test('should return commit info with overridden repo name', async () => {
      const mock = createMockSimpleGit({
        hash: 'abcd',
        trackedFiles: ['myfile.js'],
      }) as any
      const commitInfo = await getCommitInfo(mock, 'https://overridden')

      expect(commitInfo).toBeDefined()
      expect(commitInfo.hash).toBe('abcd')
      expect(commitInfo.trackedFiles).toStrictEqual(['myfile.js'])
      expect(commitInfo.remote).toBe('https://overridden')
    })
  })

  describe('newSimpleGit', () => {
    test('should throw an error if git is not installed', async () => {
      vi.mocked(simpleGit.simpleGit).mockImplementation(() => {
        throw Error('gitp error')
      })
      await expect(newSimpleGit()).rejects.toThrow('gitp error')
    })

    test('should throw an error if revparse throws an error', async () => {
      const mock = createMockSimpleGit({}) as any
      vi.mocked(simpleGit.simpleGit).mockReturnValue(mock)
      vi.spyOn(mock, 'revparse').mockRejectedValue(Error('revparse error'))

      await expect(newSimpleGit()).rejects.toThrow('revparse error')
    })

    test('should not throw any errors', async () => {
      const mock = createMockSimpleGit({}) as any
      vi.mocked(simpleGit.simpleGit).mockReturnValue(mock)
      vi.spyOn(mock, 'revparse').mockResolvedValue('1234')

      await expect(newSimpleGit()).resolves.not.toThrow()
    })
  })

  describe('getGitFileHash', () => {
    test('resolves the blob against HEAD by default', async () => {
      const mock = createMockSimpleGit({hash: 'blob-sha'}) as any
      const revparse = vi.spyOn(mock, 'revparse')

      const sha = await getGitFileHash(mock, 'code-coverage.datadog.yml')

      expect(sha).toBe('blob-sha')
      expect(revparse).toHaveBeenCalledWith(['HEAD:code-coverage.datadog.yml'])
    })

    test('resolves the blob against the provided ref', async () => {
      const mock = createMockSimpleGit({hash: 'blob-sha'}) as any
      const revparse = vi.spyOn(mock, 'revparse')

      const sha = await getGitFileHash(mock, 'code-coverage.datadog.yml', 'deadbeef')

      expect(sha).toBe('blob-sha')
      expect(revparse).toHaveBeenCalledWith(['deadbeef:code-coverage.datadog.yml'])
    })
  })
})

describe('parseGitDiff - tree structure', () => {
  const fixtures = (name: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8')

  test('modification of a single file', () => {
    const diff = fixtures('modify_single_file.diff')
    const tree = parseGitDiff(diff)

    const calc = tree['src/Calculator.java']
    expect(decode(calc.added_lines)).toEqual(new Set([11, 12]))
    expect(decode(calc.removed_lines)).toEqual(new Set([11, 12]))
  })

  test('file add & delete in one patch', () => {
    const diff = fixtures('add_delete.diff')
    const tree = parseGitDiff(diff)

    // deleted README.md
    const readme = tree['README.md']
    expect(readme.added_lines).toBe('')
    expect(decode(readme.removed_lines)).toEqual(new Set([2, 3]))

    // new Utils.java
    const utils = tree['src/Utils.java']
    expect(decode(utils.added_lines)).toEqual(new Set([2, 3, 4, 5]))
    expect(utils.removed_lines).toBe('')
  })
})

const decode = (base64: string | undefined): Set<number> => {
  if (!base64) {
    return new Set()
  }
  const bytes = Buffer.from(base64, 'base64')
  const out = new Set<number>()
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]
    for (let bit = 0; bit < 8; bit++) {
      // eslint-disable-next-line no-bitwise
      if (byte & (1 << bit)) {
        out.add(i * 8 + bit + 1) // 1-based
      }
    }
  }

  return out
}
