import {URL} from 'url'

import {patchCoordinates} from '@mattbusel/throng-review/coordinates'
import * as simpleGit from 'simple-git'
import {GitConfigScope} from 'simple-git'

import {isCI} from '../../helpers/ci'
import {DEFAULT_GIT_OPTIONS} from '../../helpers/git/default-options'
import {gitRemote} from '../../helpers/git/get-git-data'
import {withGitRepositoryEnvironment} from '../../helpers/git/repository-environment'

import {CommitInfo} from './interfaces'

// Returns a configured SimpleGit.
export const newSimpleGit = async (): Promise<simpleGit.SimpleGit> => {
  const currentDir = process.cwd()
  const options = {
    ...DEFAULT_GIT_OPTIONS,
    baseDir: currentDir,
    maxConcurrentProcesses: 1,
  }

  const git = withGitRepositoryEnvironment(simpleGit.simpleGit(options), currentDir)

  const isDocker = (await import('is-docker')).default

  if (isCI() || isDocker()) {
    try {
      // In some CI envs repo may be checked out as a different user than the one running the command.
      // To be able to run git commands, we need to add the current directory as a safe directory.
      await git.addConfig('safe.directory', currentDir, true, GitConfigScope.global)
    } catch (e) {
      // Ignore the error
    }
  }

  // Attempt to set the baseDir to the root of the repository so the 'git ls-files' command
  // returns the tracked files paths relative to the root of the repository.
  const root = await git.revparse('--show-toplevel')
  options.baseDir = root

  return withGitRepositoryEnvironment(simpleGit.simpleGit(options), currentDir)
}

// StripCredentials removes credentials from a remote HTTP url.
export const stripCredentials = (remote: string) => {
  try {
    const url = new URL(remote)
    url.username = ''
    url.password = ''

    return url.toString()
  } catch {
    return remote
  }
}

// Returns the hash of the current repository.
const gitHash = async (git: simpleGit.SimpleGit): Promise<string> => git.revparse('HEAD')

// Returns the tracked files of the current repository.
export const gitTrackedFiles = async (git: simpleGit.SimpleGit): Promise<string[]> => {
  const files = await git.raw('ls-files')

  return files.split(/\r\n|\r|\n/).filter((s) => s !== '')
}

// Returns the current hash, remote URL and tracked files paths.
export const getCommitInfo = async (git: simpleGit.SimpleGit, repositoryURL?: string): Promise<CommitInfo> => {
  // Invoke git commands to retrieve the remote, hash and tracked files.
  // We're using Promise.all instead of Promise.allSettled since we want to fail early if
  // any of the promises fails.
  let remote: string
  let hash: string
  let trackedFiles: string[]
  if (repositoryURL) {
    ;[hash, trackedFiles] = await Promise.all([gitHash(git), gitTrackedFiles(git)])
    remote = repositoryURL
  } else {
    ;[remote, hash, trackedFiles] = await Promise.all([gitRemote(git), gitHash(git), gitTrackedFiles(git)])
  }

  return new CommitInfo(hash, remote, trackedFiles)
}

export const getMergeBase = async (git: simpleGit.SimpleGit, target: string, source: string): Promise<string> => {
  const result = await git.raw(['merge-base', target, source])

  return result.trim()
}

export const getGitDiff = async (git: simpleGit.SimpleGit, from: string, to: string): Promise<DiffData> => {
  const fromResolved = await git.revparse(from)
  const toResolved = await git.revparse(to)

  const rawDiff = await git.diff([
    '--unified=0',
    '--no-color',
    '--no-ext-diff',
    '--no-renames',
    '--diff-algorithm=minimal',
    `${fromResolved}..${toResolved}`,
  ])

  return {
    head_sha: toResolved,
    base_sha: fromResolved,
    files: parseGitDiff(rawDiff),
  }
}

export const getGitFileHash = async (git: simpleGit.SimpleGit, path: string, ref = 'HEAD'): Promise<string> => {
  return git.revparse([`${ref}:${path}`])
}

export interface DiffData {
  head_sha: string
  base_sha: string
  files: Record<string, DiffNode>
}

export interface DiffNode {
  added_lines: string // base-64 bit-vector
  removed_lines: string // base-64 bit-vector
}

const diffHeaderRegex = /^diff --git a\/.+ b\/(.+)/

export const parseGitDiff = (diff: string): Record<string, DiffNode> => {
  const root: Record<string, DiffNode> = {}

  for (const patch of diff.split(/\n(?=diff --git )/)) {
    const header = diffHeaderRegex.exec(patch)
    if (!header) {
      continue
    }

    const addedLines = new Set<number>()
    const removedLines = new Set<number>()
    // Git can join adjacent hunks even with --unified=0 (diff.interHunkContext).
    // Context advances the coordinates on both sides but must not set a coverage bit.
    for (const row of patchCoordinates(patch)) {
      if (row.type === 'added') {
        addedLines.add(row.newLine)
      } else if (row.type === 'removed') {
        removedLines.add(row.oldLine)
      }
    }

    root[header[1]] = {
      added_lines: base64Encode(addedLines),
      removed_lines: base64Encode(removedLines),
    }
  }

  return root
}

const base64Encode = (set: Set<number>): string => {
  const maxBit = set.size ? Math.max(...set) : 0
  if (maxBit === 0) {
    return ''
  }
  const bytes = new Uint8Array(Math.ceil(maxBit / 8))
  for (const n of set) {
    // eslint-disable-next-line no-bitwise
    bytes[n >> 3] |= 1 << (n & 7)
  }

  return Buffer.from(bytes).toString('base64')
}
