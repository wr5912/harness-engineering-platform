import { requireInstalledPostgresConfiguration } from '@harness-engineering-platform/hep-context/environment'
import { defaultProgramRoot, workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'

export function evaluationStaging(dataRoot: string) {
  return workspaceLocalPath(dataRoot, 'evaluation-staging')
}

export function evaluationEnabled(programRoot = defaultProgramRoot()) {
  return requireInstalledPostgresConfiguration(programRoot).HEP_EVALUATION_PG_ENABLED.value === true
}

export function evaluationDatabase(programRoot = defaultProgramRoot()) {
  const env = requireInstalledPostgresConfiguration(programRoot)
  if (env.HEP_EVALUATION_PG_ENABLED.value !== true) return undefined
  const path = env.HEP_DATABASE_URL_FILE.value
  if (typeof path !== 'string' || !path) throw new Error('缺少评测域 PostgreSQL 连接文件')
  return path
}
