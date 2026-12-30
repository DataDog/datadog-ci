import {readdirSync, readFileSync} from 'node:fs'
import {join, posix, resolve, win32} from 'node:path'

import type {Environment, GithubContext} from './types'

interface WorkerMetadata {
  jobName?: string
  jobId?: string
  rawJobId?: string
  trusted?: boolean
  steps: {contextName?: string}[]
}

const compact = (values: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => !!entry[1]))

// Match the CLI and the canonical positive int64 range accepted by the job tag API (no leading zeros).
const checkRunId = (value: unknown): string | undefined => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  }
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  if (!/^[1-9]\d{0,18}$/.test(trimmed)) {
    return undefined
  }
  const id = BigInt(trimmed)

  return id <= 9223372036854775807n ? trimmed : undefined
}

const readCheckRunId = (job: unknown): string | undefined => {
  if (!job || typeof job !== 'object') {
    return undefined
  }
  const entries = 'd' in job && Array.isArray(job.d) ? (job.d as {k?: unknown; v?: unknown}[]) : undefined
  const raw = entries
    ? entries.find((entry) => entry?.k === 'check_run_id')?.v
    : 'check_run_id' in job
      ? job.check_run_id
      : undefined
  const value =
    raw && typeof raw === 'object'
      ? 'n' in raw && typeof raw.n === 'number' && Number.isFinite(raw.n)
        ? raw.n
        : 's' in raw
          ? raw.s
          : undefined
      : raw

  return checkRunId(value)
}

interface ParsedWorkerMetadata extends WorkerMetadata {
  trusted: boolean
}

// Isolate the job message from the surrounding log, respecting braces in JSON strings.
const readJobMessage = (content: string, env: Environment): ParsedWorkerMetadata | undefined => {
  const jobMessage = content.indexOf('Job message:')
  const start = jobMessage < 0 ? -1 : content.indexOf('{', jobMessage)
  if (start < 0) {
    return undefined
  }
  let depth = 0
  let quoted = false
  let escaped = false
  for (let i = start; i < content.length; i++) {
    const character = content[i]
    if (quoted) {
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        quoted = false
      }
    } else if (character === '"') {
      quoted = true
    } else if (character === '{') {
      depth++
    } else if (character === '}' && --depth === 0) {
      const message = JSON.parse(content.slice(start, i + 1)) as {
        jobDisplayName?: unknown
        contextData?: {job?: unknown}
        variables?: Record<string, {value?: unknown; isSecret?: boolean}>
        steps?: unknown
      }
      const jobName =
        typeof message.jobDisplayName === 'string' && message.jobDisplayName ? message.jobDisplayName : undefined
      const steps = Array.isArray(message.steps)
        ? (message.steps as unknown[]).map((step) => {
            if (typeof step !== 'object' || !step || !('contextName' in step) || typeof step.contextName !== 'string') {
              return {}
            }

            return {contextName: step.contextName}
          })
        : []

      const orchestration = env.ACTIONS_ORCHESTRATION_ID?.trim()
      const identity = message.variables?.['system.orchestrationId']
      const identityValue = typeof identity?.value === 'string' ? identity.value.trim() : undefined
      const trusted = Boolean(orchestration && !identity?.isSecret && identityValue === orchestration)
      const rawJobId = readCheckRunId(message.contextData?.job)
      const jobId = trusted ? rawJobId : undefined
      if (!jobName && !jobId && steps.length === 0) {
        return undefined
      }

      return {
        jobName,
        jobId,
        rawJobId,
        steps,
        trusted,
      }
    }
  }

  return undefined
}

export const diagnosticRoots = (env: Environment): string[] => {
  const paths = env.RUNNER_OS === 'Windows' ? win32 : env.RUNNER_OS ? posix : {resolve, join}
  const roots = env.RUNNER_TEMP ? [paths.resolve(env.RUNNER_TEMP, '..', '..')] : []
  const home = env.HOME || env.USERPROFILE
  if (home) {
    roots.push(home, paths.join(home, 'actions-runner'))
  }
  roots.push(...(env.RUNNER_OS === 'Windows' ? ['C:\\actions-runner'] : ['/home/runner', '/opt/actions-runner']))

  return [...new Set(roots)]
}

// Runner versions can namespace _diag under one or two intermediate directories.
const diagnosticDirectories = (root: string, depth = 2): string[] => {
  const directories = [join(root, '_diag')]
  if (depth > 0) {
    try {
      for (const entry of readdirSync(root, {withFileTypes: true})) {
        if (
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          !['_work', '_diag', 'node_modules'].includes(entry.name)
        ) {
          directories.push(...diagnosticDirectories(join(root, entry.name), depth - 1))
        }
      }
    } catch {
      // Missing or unreadable layouts are normal on other runner platforms.
    }
  }

  return directories
}

// Keep worker-log resolution aligned with base/src/helpers/ci.ts.
// Shared fixtures in base/src/helpers/__tests__/ci-visibility-parity.test.ts compare both implementations.
const workerMetadata = (env: Environment): WorkerMetadata => {
  const orchestration = env.ACTIONS_ORCHESTRATION_ID?.trim()
  const seen = new Set<string>()
  let fallback: WorkerMetadata | undefined
  for (const root of diagnosticRoots(env)) {
    const logs: string[] = []
    for (const directory of new Set(diagnosticDirectories(root))) {
      try {
        logs.push(
          ...readdirSync(directory, {withFileTypes: true})
            .filter((entry) => entry.isFile() && /^Worker_.*\.log$/.test(entry.name))
            .map((entry) => join(directory, entry.name))
        )
      } catch {
        // Try the next candidate without exposing runner paths or log contents.
      }
    }
    logs.sort((a, b) => b.split(/[\\/]/).pop()!.localeCompare(a.split(/[\\/]/).pop()!))
    for (const file of logs) {
      if (seen.has(file)) {
        continue
      }
      seen.add(file)
      try {
        const content = readFileSync(file, 'utf8')
        if (
          orchestration &&
          (!content.includes('"system.orchestrationId"') || !content.includes(JSON.stringify(orchestration)))
        ) {
          continue
        }
        const metadata = readJobMessage(content, env)
        if (!metadata) {
          continue
        }
        if (!orchestration || metadata.trusted) {
          return {
            jobName: metadata.jobName,
            jobId: metadata.jobId,
            rawJobId: metadata.rawJobId,
            trusted: metadata.trusted,
            steps: metadata.steps,
          }
        }
        // Keep scanning for a log whose parsed system.orchestrationId actually matches rather than
        // returning immediately on a false-positive substring hit.
        if (!fallback && metadata.jobName) {
          fallback = {jobName: metadata.jobName, rawJobId: metadata.rawJobId, trusted: false, steps: metadata.steps}
        }
      } catch {
        // A partial worker log must not prevent recording other annotations.
      }
    }
  }

  return fallback ?? {steps: []}
}

const normalizeRef = (ref = ''): string => ref.replace(/^(refs\/(heads|tags)\/|origin\/)/, '')

const sanitizeRepositoryUrl = (remote: string | undefined): string | undefined => {
  if (!remote || /^git@[^:@/?#\s]+:[^?#\s]+$/.test(remote)) {
    return remote
  }
  try {
    const url = new URL(remote)
    if (!url.hostname) {
      return undefined
    }
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''

    return url.toString()
  } catch {
    // Omit malformed URLs rather than risking credentials in telemetry.
    return undefined
  }
}

export const createGithubContext = (env: Environment): (() => GithubContext) => {
  let metadata: WorkerMetadata | undefined
  let event: {pull_request?: {number?: number; head?: {sha?: string}; base?: {sha?: string}}} | undefined
  let eventRead = false

  return () => {
    if (!metadata) {
      metadata = workerMetadata(env)
    }
    if (!eventRead) {
      eventRead = true
      try {
        event = env.GITHUB_EVENT_PATH
          ? (JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) as typeof event)
          : undefined
      } catch {
        // Metadata from the environment remains usable without an event file.
      }
    }
    const server = (sanitizeRepositoryUrl(env.GITHUB_SERVER_URL) || 'https://github.com').replace(/\/$/, '')
    const runId = env.GITHUB_RUN_ID
    const attempt = env.GITHUB_RUN_ATTEMPT || '1'
    const repository = env.GITHUB_REPOSITORY
    const jobName = env.DD_GITHUB_JOB_NAME || metadata.jobName || env.GITHUB_JOB
    const jobId = checkRunId(env.JOB_CHECK_RUN_ID) ?? metadata.jobId
    const offset = env.ACTIONS_RUNNER_HOOK_JOB_STARTED ? 1 : 0
    const declaredIndex = metadata.steps.findIndex((step) => step.contextName === env.GITHUB_ACTION)
    const override = env.DD_GITHUB_STEP_INDEX
    const hasExplicitStepIndex = Boolean(override && /^\d+$/.test(override))
    const stepIndex = hasExplicitStepIndex ? override : declaredIndex >= 0 ? String(declaredIndex + offset) : undefined
    const logVerifiedForJob = Boolean(metadata.trusted || (jobId !== undefined && metadata.rawJobId === jobId))
    const stepIndicesTrusted = metadata.steps.length ? logVerifiedForJob : hasExplicitStepIndex
    const currentStepTrusted = hasExplicitStepIndex || (declaredIndex >= 0 && logVerifiedForJob)
    const ciEnv = compact({
      GITHUB_SERVER_URL: server,
      GITHUB_REPOSITORY: repository,
      GITHUB_RUN_ID: runId,
      GITHUB_RUN_ATTEMPT: attempt,
      GITHUB_JOB: env.GITHUB_JOB,
      DD_GITHUB_JOB_NAME: jobName,
      JOB_CHECK_RUN_ID: jobId,
      DD_GITHUB_STEP_INDEX: stepIndex,
    })
    const ref = env.GITHUB_HEAD_REF || env.GITHUB_REF || ''

    return {
      ciEnv,
      stepIndices: metadata.steps.length
        ? metadata.steps.map((_, i) => i + offset)
        : stepIndex === undefined
          ? []
          : [Number(stepIndex)],
      stepIndicesTrusted,
      currentStepTrusted,
      tags: compact({
        'ci.provider.name': 'github',
        // Preserve the existing custom-span intake contract; attempts are also in _dd.ci.env_vars.
        'ci.pipeline.id': runId,
        'ci.pipeline.name': env.GITHUB_WORKFLOW,
        'ci.pipeline.number': env.GITHUB_RUN_NUMBER,
        'ci.pipeline.url':
          repository && runId ? `${server}/${repository}/actions/runs/${runId}/attempts/${attempt}` : undefined,
        'ci.job.name': jobName,
        'ci.job.id': jobId || env.GITHUB_JOB,
        'ci.job.url':
          repository && runId && jobId
            ? `${server}/${repository}/actions/runs/${runId}/job/${jobId}`
            : repository && env.GITHUB_SHA
              ? `${server}/${repository}/commit/${env.GITHUB_SHA}/checks`
              : undefined,
        'ci.workspace_path': env.GITHUB_WORKSPACE,
        'git.repository_url': sanitizeRepositoryUrl(
          env.DD_GIT_REPOSITORY_URL || (repository ? `${server}/${repository}.git` : undefined)
        ),
        'git.commit.sha': env.DD_GIT_COMMIT_SHA || env.GITHUB_SHA,
        'git.branch': normalizeRef(env.DD_GIT_BRANCH || (!ref.startsWith('refs/tags/') ? ref : undefined)),
        'git.tag': normalizeRef(env.DD_GIT_TAG || (ref.startsWith('refs/tags/') ? ref : undefined)),
        'git.pull_request.base_branch': env.GITHUB_BASE_REF,
        'git.commit.head.sha': event?.pull_request?.head?.sha,
        'git.pull_request.base_branch_head_sha': event?.pull_request?.base?.sha,
        'pr.number': event?.pull_request?.number?.toString(),
        '_dd.ci.env_vars': JSON.stringify(
          compact({
            GITHUB_SERVER_URL: server,
            GITHUB_REPOSITORY: repository,
            GITHUB_RUN_ID: runId,
            GITHUB_RUN_ATTEMPT: attempt,
            DD_GITHUB_JOB_NAME: jobName,
          })
        ),
      }),
    }
  }
}
