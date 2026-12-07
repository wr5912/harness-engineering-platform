import { evaluationDatabase } from './evaluation-registration.mts'
import { recentEvaluationRuns } from './evaluation.mts'
import { checkInstanceDatabase, listInstances } from './instances.mts'
import { createMcpContractStore } from './mcp-contracts.mts'
import { createReadPool } from './read-pool.mts'
import { databaseUrlFile } from './store.mts'

type WorkspaceScope = { dataRoot: string; programRoot: string }

function requiredConnection(file: string | undefined) {
  if (!file) throw Object.assign(new Error('缺少平台 PostgreSQL 连接配置。'), { code: 'postgres_unconfigured' })
  return file
}

/** 对外只提供受工作区约束的领域操作，连接和驱动由宿主私有。 */
export function createPlatformPersistence(scope: () => WorkspaceScope) {
  const pool = createReadPool()
  function currentScope() {
    pool.assertOpen()
    return scope()
  }
  const service = {
    evaluation: {
      recent(agentIds: string[], limit: number) {
        const { dataRoot, programRoot } = currentScope()
        return recentEvaluationRuns(dataRoot, requiredConnection(evaluationDatabase(programRoot)), agentIds, limit, pool.use)
      },
    },
    instances: {
      async list(name?: string) {
        const { dataRoot, programRoot } = currentScope()
        const records = await listInstances(dataRoot, requiredConnection(databaseUrlFile(programRoot)), name, pool.use)
        return records.map(record => record.payload)
      },
      check() {
        const { dataRoot, programRoot } = currentScope()
        return checkInstanceDatabase(dataRoot, requiredConnection(databaseUrlFile(programRoot)), pool.use)
      },
    },
    mcpContracts() {
      const { dataRoot, programRoot } = currentScope()
      const file = databaseUrlFile(programRoot)
      if (!file) return undefined
      return createMcpContractStore(dataRoot, file, (currentFile, query) => {
        currentScope()
        return pool.use(currentFile, query)
      })
    },
  }
  return { service, close: pool.close }
}

export type PlatformPersistence = ReturnType<typeof createPlatformPersistence>['service']
