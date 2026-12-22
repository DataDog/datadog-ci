import type {RequestConfig, RequestResponse} from './request'
import type {
  CI_ENV_VARS,
  CI_GIT_MERGE_COMMIT_SHA,
  CI_JOB_NAME,
  CI_JOB_URL,
  CI_NODE_LABELS,
  CI_NODE_NAME,
  CI_PIPELINE_DISPLAY_NAME,
  CI_PIPELINE_ID,
  CI_PIPELINE_NAME,
  CI_PIPELINE_NUMBER,
  CI_PIPELINE_URL,
  CI_PROVIDER_NAME,
  CI_STAGE_NAME,
  CI_WORKSPACE_PATH,
  GIT_BRANCH,
  GIT_COMMIT_AUTHOR_DATE,
  GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_AUTHOR_NAME,
  GIT_COMMIT_COMMITTER_DATE,
  GIT_COMMIT_COMMITTER_EMAIL,
  GIT_COMMIT_COMMITTER_NAME,
  GIT_COMMIT_MESSAGE,
  GIT_REPOSITORY_URL,
  GIT_SHA,
  GIT_TAG,
  GIT_HEAD_SHA,
  SERVICE,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  SBOM_TOOL_GENERATOR_NAME,
  SBOM_TOOL_GENERATOR_VERSION,
  PR_NUMBER,
  CI_JOB_ID,
} from './tags'
import type {BaseContext} from 'clipanion'

export interface Metadata {
  ci: {
    job: {
      id?: string
      name?: string
      url?: string
    }
    pipeline: {
      id?: string
      name?: string
      number?: number
      url?: string
    }
    provider: {
      name?: string
    }
    stage: {
      name?: string
    }
    workspace_path?: string
  }
  git: {
    branch?: string
    commit: {
      author: {
        date?: string
        email?: string
        name?: string
      }
      committer: {
        date?: string
        email?: string
        name?: string
      }
      message?: string
      sha?: string
    }
    repository_url?: string
    tag?: string
  }
}

export interface GitAuthorAndCommitterMetadata {
  authorName: string
  authorEmail: string
  authorDate: string
  committerName: string
  committerEmail: string
  committerDate: string
}

export type SpanTag =
  | typeof CI_JOB_NAME
  | typeof CI_JOB_URL
  | typeof CI_JOB_ID
  | typeof CI_PIPELINE_ID
  | typeof CI_PIPELINE_NAME
  | typeof CI_PIPELINE_DISPLAY_NAME
  | typeof CI_PIPELINE_NUMBER
  | typeof CI_PIPELINE_URL
  | typeof CI_PROVIDER_NAME
  | typeof CI_STAGE_NAME
  | typeof CI_WORKSPACE_PATH
  | typeof GIT_BRANCH
  | typeof GIT_REPOSITORY_URL
  | typeof GIT_SHA
  | typeof GIT_TAG
  | typeof GIT_COMMIT_AUTHOR_EMAIL
  | typeof GIT_COMMIT_AUTHOR_NAME
  | typeof GIT_COMMIT_AUTHOR_DATE
  | typeof GIT_COMMIT_MESSAGE
  | typeof GIT_COMMIT_COMMITTER_DATE
  | typeof GIT_COMMIT_COMMITTER_EMAIL
  | typeof GIT_COMMIT_COMMITTER_NAME
  | typeof CI_ENV_VARS
  | typeof CI_GIT_MERGE_COMMIT_SHA
  | typeof CI_NODE_NAME
  | typeof CI_NODE_LABELS
  | typeof SERVICE
  | typeof GIT_HEAD_SHA
  | typeof GIT_PULL_REQUEST_BASE_BRANCH
  | typeof GIT_PULL_REQUEST_BASE_BRANCH_SHA
  | typeof GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA
  | typeof SBOM_TOOL_GENERATOR_NAME
  | typeof SBOM_TOOL_GENERATOR_VERSION
  | typeof PR_NUMBER

export type SpanTags = Partial<Record<SpanTag, string>>

export type RequestBuilder = (args: RequestConfig) => Promise<RequestResponse>

/** A stream that captures everything written to it, read back with `toString()`. */
type CapturingWritable = BaseContext['stdout'] & {toString(): string}

/**
 * A subset of Clipanion's {@link BaseContext}.
 */
export type MockCommandContext = {stdout: CapturingWritable; stderr: CapturingWritable} & Partial<
  Pick<BaseContext, 'env'>
>
