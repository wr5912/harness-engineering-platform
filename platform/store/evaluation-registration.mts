import { loadEnvironment } from '../env/config.mts'
import { defaultProgramRoot, workspaceLocalPath } from '../paths.mts'

export function evaluationStaging(dataRoot: string) {
  return workspaceLocalPath(dataRoot, 'evaluation-staging')
}

export function evaluationEnabled(programRoot = defaultProgramRoot()) {
  return loadEnvironment({ root: programRoot }).HEP_EVALUATION_PG_ENABLED.value === true
}

export function evaluationDatabase(programRoot = defaultProgramRoot()) {
  const env = loadEnvironment({ root: programRoot })
  if (env.HEP_EVALUATION_PG_ENABLED.value !== true) return undefined
  const path = env.HEP_DATABASE_URL_FILE.value
  if (typeof path !== 'string' || !path) throw new Error('缺少评测域 PostgreSQL 连接文件')
  return path
}
