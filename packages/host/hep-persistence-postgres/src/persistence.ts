import { engineeringRepository } from '@harness-engineering-platform/hep-persistence-postgres/engineering-operations'
import { instanceOperationRepository } from '@harness-engineering-platform/hep-persistence-postgres/instance-operations'
import { createMcpContractStore } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contract-store'
import type { McpCatalogPolicy } from '../contracts/mcp-contracts.ts'
import { createReadPool } from './read-pool.ts'

type WorkspaceScope = { dataRoot: string; programRoot: string }
type McpRegistryWriter<Value, Result> = (dataRoot: string, urlFile: string, revision: string, value: Value) => Promise<Result>

function requiredConnection(file: string | undefined) {
  if (!file) throw Object.assign(new Error('缺少平台 PostgreSQL 连接配置。'), { code: 'postgres_unconfigured' })
  return file
}

function instancePersistence(scope: () => WorkspaceScope, use: ReturnType<typeof createReadPool>['use'],
  store: Pick<typeof import('../contracts/postgres-store.ts'), 'databaseUrlFile' | 'sql'>,
  database: Pick<typeof import('../contracts/instance-database.ts'), 'assertInstanceAuthority' | 'checkInstanceDatabase' | 'hasInstances' | 'listInstances'>) {
  const connection = (programRoot: string) => requiredConnection(store.databaseUrlFile(programRoot))
  return {
    async list(name?: string) {
      const { dataRoot, programRoot } = scope()
      const records = await database.listInstances(dataRoot, connection(programRoot), name, use)
      return records.map(record => record.payload)
    },
    hasInstances() {
      const { dataRoot, programRoot } = scope()
      return database.hasInstances(dataRoot, connection(programRoot), use)
    },
    check() {
      const { dataRoot, programRoot } = scope()
      return database.checkInstanceDatabase(dataRoot, connection(programRoot), use)
    },
    operationReceipts() {
      const { dataRoot, programRoot } = scope()
      const withinScope: typeof use = (_file, operation) => {
        const current = scope()
        if (current.dataRoot !== dataRoot || current.programRoot !== programRoot) throw new Error('实例操作回执的工作区已变化')
        return use(connection(programRoot), operation)
      }
      return instanceOperationRepository(dataRoot, connection(programRoot), withinScope,
        { sql: store.sql, assertInstanceAuthority: database.assertInstanceAuthority })
    },
  }
}

export async function createPlatformPersistence(scope: () => WorkspaceScope) {
  const [
    { createFeedbackStore }, { evaluationDatabase }, { recentEvaluationRuns }, instanceDatabase,
    { appendAuditEvent }, rawStore, { trainingRequestRepository },
  ] = await Promise.all([
    import('@harness-engineering-platform/hep-persistence-postgres/feedback-store'),
    import('@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'),
    import('@harness-engineering-platform/hep-persistence-postgres/evaluation-runs'),
    import('@harness-engineering-platform/hep-persistence-postgres/instance-database'),
    import('@harness-engineering-platform/hep-persistence-postgres/audit'),
    import('@harness-engineering-platform/hep-persistence-postgres/postgres-store'),
    import('@harness-engineering-platform/hep-persistence-postgres/training-requests'),
  ])
  const { databaseUrlFile } = rawStore
  const contractStore = { sql: rawStore.sql, createStore: rawStore.createStore, readDatabaseUrl: rawStore.readDatabaseUrl, appendAuditEvent }
  const pool = createReadPool(rawStore)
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
    instances: instancePersistence(currentScope, pool.use, rawStore, instanceDatabase),
    feedback() {
      const { dataRoot, programRoot } = currentScope()
      const file = evaluationDatabase(programRoot)
      if (!file) return undefined
      return createFeedbackStore(dataRoot, file, (credential, action) => {
        currentScope()
        return pool.use(credential, action)
      })
    },
    engineeringOperations() {
      const { dataRoot, programRoot } = currentScope()
      return engineeringRepository(dataRoot, requiredConnection(databaseUrlFile(programRoot)), (file, query) => {
        currentScope()
        return pool.use(file, query)
      }, rawStore)
    },
    trainingRequests() {
      const { dataRoot, programRoot } = currentScope()
      return trainingRequestRepository(dataRoot, requiredConnection(databaseUrlFile(programRoot)), (file, query) => {
        currentScope()
        return pool.use(file, query)
      })
    },
    mcpContracts(policy: McpCatalogPolicy) {
      const { dataRoot, programRoot } = currentScope()
      const file = databaseUrlFile(programRoot)
      if (!file) return undefined
      return createMcpContractStore(dataRoot, file, (currentFile, query) => {
        currentScope()
        return pool.use(currentFile, query)
      }, { ...contractStore, policy })
    },
    async saveMcpRegistry<Value, Result>(revision: string, value: Value,
      loadWriter: (programRoot: string) => Promise<McpRegistryWriter<Value, Result>>): Promise<Result> {
      const { dataRoot, programRoot } = currentScope()
      const file = databaseUrlFile(programRoot)
      if (!dataRoot || !file) throw new Error('缺少本工作区 MCP PostgreSQL 连接文件')
      const connection = rawStore.readDatabaseUrl(file)
      const writeRegistry = await loadWriter(programRoot)
      const current = currentScope()
      if (current.dataRoot !== dataRoot || current.programRoot !== programRoot
        || databaseUrlFile(programRoot) !== file || rawStore.readDatabaseUrl(file) !== connection) {
        throw new Error('MCP 登记的工作区或 PostgreSQL 连接已变化')
      }
      return writeRegistry(dataRoot, file, revision, value)
    },
  }
  return { service, close: pool.close }
}

export type PlatformPersistence = Awaited<ReturnType<typeof createPlatformPersistence>>['service']
