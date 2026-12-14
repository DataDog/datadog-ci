import {
  CI_GIT_MERGE_COMMIT_SHA,
  CI_JOB_NAME,
  CI_JOB_URL,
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
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_REPOSITORY_URL,
  GIT_SHA,
  GIT_TAG,
  GIT_HEAD_SHA,
  CI_JOB_ID,
} from '../tags'
import {getUserCISpanTags, getUserGitSpanTags} from '../user-provided-git'

describe('getUserGitSpanTags', () => {
  const DD_GIT_METADATA = {
    DD_GIT_BRANCH: 'DD_GIT_BRANCH',
    DD_GIT_COMMIT_AUTHOR_DATE: 'DD_GIT_COMMIT_AUTHOR_DATE',
    DD_GIT_COMMIT_AUTHOR_EMAIL: 'DD_GIT_COMMIT_AUTHOR_EMAIL',
    DD_GIT_COMMIT_AUTHOR_NAME: 'DD_GIT_COMMIT_AUTHOR_NAME',
    DD_GIT_COMMIT_COMMITTER_DATE: 'DD_GIT_COMMIT_COMMITTER_DATE',
    DD_GIT_COMMIT_COMMITTER_EMAIL: 'DD_GIT_COMMIT_COMMITTER_EMAIL',
    DD_GIT_COMMIT_COMMITTER_NAME: 'DD_GIT_COMMIT_COMMITTER_NAME',
    DD_GIT_COMMIT_MESSAGE: 'DD_GIT_COMMIT_MESSAGE',
    DD_GIT_COMMIT_SHA: 'DD_GIT_COMMIT_SHA',
    DD_GIT_REPOSITORY_URL: 'DD_GIT_REPOSITORY_URL',
    DD_GIT_PULL_REQUEST_BASE_BRANCH: 'DD_GIT_PULL_REQUEST_BASE_BRANCH',
    DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA: 'DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA',
    DD_GIT_COMMIT_HEAD_SHA: 'DD_GIT_COMMIT_HEAD_SHA',
  }

  it('reads user defined git metadata successfully', () => {
    process.env = {...DD_GIT_METADATA}
    const result = getUserGitSpanTags()
    expect(result).toEqual({
      [GIT_REPOSITORY_URL]: 'DD_GIT_REPOSITORY_URL',
      [GIT_BRANCH]: 'DD_GIT_BRANCH',
      [GIT_SHA]: 'DD_GIT_COMMIT_SHA',
      [GIT_COMMIT_MESSAGE]: 'DD_GIT_COMMIT_MESSAGE',
      [GIT_COMMIT_COMMITTER_DATE]: 'DD_GIT_COMMIT_COMMITTER_DATE',
      [GIT_COMMIT_COMMITTER_EMAIL]: 'DD_GIT_COMMIT_COMMITTER_EMAIL',
      [GIT_COMMIT_COMMITTER_NAME]: 'DD_GIT_COMMIT_COMMITTER_NAME',
      [GIT_COMMIT_AUTHOR_DATE]: 'DD_GIT_COMMIT_AUTHOR_DATE',
      [GIT_COMMIT_AUTHOR_EMAIL]: 'DD_GIT_COMMIT_AUTHOR_EMAIL',
      [GIT_COMMIT_AUTHOR_NAME]: 'DD_GIT_COMMIT_AUTHOR_NAME',
      [GIT_PULL_REQUEST_BASE_BRANCH]: 'DD_GIT_PULL_REQUEST_BASE_BRANCH',
      [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: 'DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA',
      [GIT_HEAD_SHA]: 'DD_GIT_COMMIT_HEAD_SHA',
    })
  })

  it('does not include empty values', () => {
    process.env = {
      ...DD_GIT_METADATA,
      DD_GIT_COMMIT_SHA: undefined,
      DD_GIT_PULL_REQUEST_BASE_BRANCH: undefined,
      DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA: undefined,
      DD_GIT_COMMIT_HEAD_SHA: undefined,
    }
    const result = getUserGitSpanTags()
    expect(result).toEqual({
      [GIT_REPOSITORY_URL]: 'DD_GIT_REPOSITORY_URL',
      [GIT_BRANCH]: 'DD_GIT_BRANCH',
      [GIT_COMMIT_MESSAGE]: 'DD_GIT_COMMIT_MESSAGE',
      [GIT_COMMIT_COMMITTER_DATE]: 'DD_GIT_COMMIT_COMMITTER_DATE',
      [GIT_COMMIT_COMMITTER_EMAIL]: 'DD_GIT_COMMIT_COMMITTER_EMAIL',
      [GIT_COMMIT_COMMITTER_NAME]: 'DD_GIT_COMMIT_COMMITTER_NAME',
      [GIT_COMMIT_AUTHOR_DATE]: 'DD_GIT_COMMIT_AUTHOR_DATE',
      [GIT_COMMIT_AUTHOR_EMAIL]: 'DD_GIT_COMMIT_AUTHOR_EMAIL',
      [GIT_COMMIT_AUTHOR_NAME]: 'DD_GIT_COMMIT_AUTHOR_NAME',
    })
  })

  it('has both branch and tag when available', () => {
    process.env = {...DD_GIT_METADATA, DD_GIT_TAG: 'DD_GIT_TAG'}
    const result = getUserGitSpanTags()
    expect(result).toEqual({
      [GIT_TAG]: 'DD_GIT_TAG',
      [GIT_BRANCH]: 'DD_GIT_BRANCH',
      [GIT_REPOSITORY_URL]: 'DD_GIT_REPOSITORY_URL',
      [GIT_SHA]: 'DD_GIT_COMMIT_SHA',
      [GIT_COMMIT_MESSAGE]: 'DD_GIT_COMMIT_MESSAGE',
      [GIT_COMMIT_COMMITTER_DATE]: 'DD_GIT_COMMIT_COMMITTER_DATE',
      [GIT_COMMIT_COMMITTER_EMAIL]: 'DD_GIT_COMMIT_COMMITTER_EMAIL',
      [GIT_COMMIT_COMMITTER_NAME]: 'DD_GIT_COMMIT_COMMITTER_NAME',
      [GIT_COMMIT_AUTHOR_DATE]: 'DD_GIT_COMMIT_AUTHOR_DATE',
      [GIT_COMMIT_AUTHOR_EMAIL]: 'DD_GIT_COMMIT_AUTHOR_EMAIL',
      [GIT_COMMIT_AUTHOR_NAME]: 'DD_GIT_COMMIT_AUTHOR_NAME',
      [GIT_PULL_REQUEST_BASE_BRANCH]: 'DD_GIT_PULL_REQUEST_BASE_BRANCH',
      [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: 'DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA',
      [GIT_HEAD_SHA]: 'DD_GIT_COMMIT_HEAD_SHA',
    })
  })

  it('normalizes mixed-case full 40-character Git SHAs to lowercase', () => {
    process.env = {
      DD_GIT_COMMIT_SHA: 'B9F0FB3FDBb94c9d24b2c75b49663122a529e123',
      DD_GIT_COMMIT_HEAD_SHA: '724FACA55Efebf66fc15bfccc34577c64c5480bd',
      DD_GIT_PULL_REQUEST_BASE_BRANCH_SHA: '1234567890ABCDEF1234567890abcdef12345678',
    }
    const result = getUserGitSpanTags()
    expect(result).toEqual({
      [GIT_SHA]: 'b9f0fb3fdbb94c9d24b2c75b49663122a529e123',
      [GIT_HEAD_SHA]: '724faca55efebf66fc15bfccc34577c64c5480bd',
      [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: '1234567890abcdef1234567890abcdef12345678',
    })
  })

  it('returns an empty object if no user git is defined', () => {
    process.env = {}
    const result = getUserGitSpanTags()
    expect(result).toEqual({})
  })
})

describe('getUserCISpanTags', () => {
  it('normalizes the exported merge SHA without requiring provider variables', () => {
    process.env = {DD_CI_GIT_MERGE_COMMIT_SHA: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01'}
    expect(getUserCISpanTags()).toEqual({[CI_GIT_MERGE_COMMIT_SHA]: 'abcdef0123456789abcdef0123456789abcdef01'})
  })

  it.each(['', 'invalid', 'a'.repeat(39)])('ignores an invalid exported merge SHA: %s', (sha) => {
    process.env = {DD_CI_GIT_MERGE_COMMIT_SHA: sha}
    expect(getUserCISpanTags()).toEqual({})
  })

  const DD_CI_METADATA = {
    DD_CI_JOB_ID: 'DD_CI_JOB_ID',
    DD_CI_JOB_NAME: 'DD_CI_JOB_NAME',
    DD_CI_JOB_URL: 'DD_CI_JOB_URL',
    DD_CI_PIPELINE_ID: 'DD_CI_PIPELINE_ID',
    DD_CI_PIPELINE_NAME: 'DD_CI_PIPELINE_NAME',
    DD_CI_PIPELINE_NUMBER: 'DD_CI_PIPELINE_NUMBER',
    DD_CI_PIPELINE_URL: 'DD_CI_PIPELINE_URL',
    DD_CI_PROVIDER_NAME: 'DD_CI_PROVIDER_NAME',
    DD_CI_STAGE_NAME: 'DD_CI_STAGE_NAME',
    DD_CI_WORKSPACE_PATH: 'DD_CI_WORKSPACE_PATH',
  }

  it('reads user defined CI metadata successfully', () => {
    process.env = {...DD_CI_METADATA}
    const result = getUserCISpanTags()
    expect(result).toEqual({
      [CI_JOB_ID]: 'DD_CI_JOB_ID',
      [CI_JOB_NAME]: 'DD_CI_JOB_NAME',
      [CI_JOB_URL]: 'DD_CI_JOB_URL',
      [CI_PIPELINE_ID]: 'DD_CI_PIPELINE_ID',
      [CI_PIPELINE_NAME]: 'DD_CI_PIPELINE_NAME',
      [CI_PIPELINE_NUMBER]: 'DD_CI_PIPELINE_NUMBER',
      [CI_PIPELINE_URL]: 'DD_CI_PIPELINE_URL',
      [CI_PROVIDER_NAME]: 'DD_CI_PROVIDER_NAME',
      [CI_STAGE_NAME]: 'DD_CI_STAGE_NAME',
      [CI_WORKSPACE_PATH]: 'DD_CI_WORKSPACE_PATH',
    })
  })

  it('does not include empty values', () => {
    process.env = {...DD_CI_METADATA, DD_CI_PIPELINE_ID: undefined}
    const result = getUserCISpanTags()
    expect(result).toEqual({
      [CI_JOB_ID]: 'DD_CI_JOB_ID',
      [CI_JOB_NAME]: 'DD_CI_JOB_NAME',
      [CI_JOB_URL]: 'DD_CI_JOB_URL',
      [CI_PIPELINE_NAME]: 'DD_CI_PIPELINE_NAME',
      [CI_PIPELINE_NUMBER]: 'DD_CI_PIPELINE_NUMBER',
      [CI_PIPELINE_URL]: 'DD_CI_PIPELINE_URL',
      [CI_PROVIDER_NAME]: 'DD_CI_PROVIDER_NAME',
      [CI_STAGE_NAME]: 'DD_CI_STAGE_NAME',
      [CI_WORKSPACE_PATH]: 'DD_CI_WORKSPACE_PATH',
    })
  })

  it('returns an empty object if no user CI is defined', () => {
    process.env = {}
    const result = getUserCISpanTags()
    expect(result).toEqual({})
  })
})
