// The upload type and attachment names are flutter-symbols' own, which uploads the same mapping files.
export {JVM_MAPPING_FILE_NAME, TYPE_JVM_MAPPING, VALUE_NAME_JVM_MAPPING} from '../flutter-symbols/interfaces'

export interface JvmMappingMetadata {
  build_id: string
  cli_version: string
  service: string
  type: string
  variant: string
  version: string

  git_commit_sha?: string
  git_repository_url?: string
}
