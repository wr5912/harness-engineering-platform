import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.ts'
import { bankConfiguration, lockRegistry, receipt, registeredConfiguration, type McpRegistryConfiguration,
  type McpRegistryProjection, type McpRegistryProjectionReader, type McpRegistryReceipt } from './mcp-registry.ts'
import { sql, withReadStore, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type CutoverPhase = 'apply' | 'activate'
type Cutover = { archive: string; program: string }
type Source<Configuration> = { workspace: Workspace; revision: string; value: Configuration }
type MigrationSource<Configuration> = (root: string) => Source<Configuration>
type MigrationInputs<Configuration, Projection extends McpRegistryProjection> = {
  readSource: MigrationSource<Configuration>
  project: McpRegistryProjectionReader<Projection>
  verify: (value: Configuration, projected: Projection) => void
}

function checkedSource<Configuration>(workspace: Workspace, expected: string, readSource: MigrationSource<Configuration>) {
  const source = readSource(workspace.root)
  if (source.workspace.id !== workspace.id || source.workspace.root !== workspace.root || source.revision !== expected) {
    throw new Error('MCP 导入来源已变化，请重新预览')
  }
  return source
}

async function migrationEvidence(db: Store, workspace: Workspace, expected: string, phase: CutoverPhase, active: boolean, cutover: Cutover) {
  const { rows: [approval] } = await sql<{ sha256: string; audit_id: string }>`select
    detail->>'backup_sha256' as sha256, detail->>'backup_audit_id' as audit_id from hep.audit_events
    where detail->>'workspaceId' = ${workspace.id} and actor = 'local-operator' and action = 'migrate' and object_kind = 'mcp-domain'
      and object_id = ${expected} and outcome in ('imported', 'adopted') and detail ? 'backup_audit_id'
    order by at, id limit 1`.execute(db)
  if (!approval && (phase === 'activate' || active)) {
    reject('cutover_apply_required', 'MCP 缺少正式导入证据。请先用同一来源与备份执行 --apply，已激活的旧版本请使用对账或刷新投影')
  }
  const sha = backupDigest(cutover.archive)
  if (approval && approval.sha256 !== sha) reject('cutover_backup_changed', 'MCP 导入和激活必须使用同一份备份')
  const target = await readCutoverTarget(db, workspace, 'mcp', cutover.program, sha,
    { replay: active, backupAuditId: approval?.audit_id })
  return { approved: Boolean(approval), detail: { backup_sha256: sha, backup_audit_id: target.backup_audit_id } }
}

async function stageMcpConfiguration<Configuration extends McpRegistryConfiguration, Projection extends McpRegistryProjection>(
  db: Store, workspace: Workspace, expected: string, previous: McpRegistryReceipt | undefined,
  { readSource, project, verify }: MigrationInputs<Configuration, Projection>) {
  const source = checkedSource(workspace, expected, readSource)
  const services = source.value.servers.length
  if (previous && previous.row_count !== services) throw new Error('MCP 暂存服务数与复核来源不符')
  if (!previous) await bankConfiguration(db, workspace, source.value)
  verify(source.value, await registeredConfiguration(db, workspace, project))
  if (!previous) {
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
      values (${workspace.id}, 'mcp', ${expected}, ${services})`.execute(db)
  }
  return services
}

async function recordMcpPhase(db: Store, workspace: Workspace, expected: string, outcome: 'activated' | 'adopted' | 'imported',
  services: number, evidence: Awaited<ReturnType<typeof migrationEvidence>>) {
  if (outcome === 'activated') await sql`update hep.domain_imports set activated_at = now()
    where workspace_id = ${workspace.id} and domain = 'mcp'`.execute(db)
  if (outcome === 'adopted' && evidence.approved) return
  await appendAuditEvent(db, workspace.id, { actor: 'local-operator', action: 'migrate', objectKind: 'mcp-domain',
    objectId: expected, outcome, detail: { services, ...evidence.detail } })
}

export function createMcpRegistryMigration<Configuration extends McpRegistryConfiguration, Projection extends McpRegistryProjection>(
  inputs: MigrationInputs<Configuration, Projection>) {
  return async function migrateMcpRegistry(root: string, file: string, expected: string, phase: CutoverPhase, cutover: Cutover) {
    const workspace = workspaceIdentity(root)
    return withReadStore(file, db => db.transaction().execute(async transaction => {
      await lockRegistry(transaction, workspace)
      const previous = await receipt(transaction, workspace)
      if (previous && previous.source_digest !== expected) throw new Error('MCP 域已有不同来源的导入回执')
      const evidence = await migrationEvidence(transaction, workspace, expected, phase, Boolean(previous?.activated_at), cutover)
      if (!previous && evidence.approved) throw new Error('MCP 正式导入缺少对应的域回执')
      if (previous?.activated_at) return { status: phase === 'apply' ? 'unchanged' : 'activated',
        workspace_id: workspace.id, source_digest: expected,
        services: (await registeredConfiguration(transaction, workspace, inputs.project)).servers.length, ...evidence.detail }
      const services = await stageMcpConfiguration(transaction, workspace, expected, previous, inputs)
      const outcome = phase === 'activate' ? 'activated' : previous ? 'adopted' : 'imported'
      await recordMcpPhase(transaction, workspace, expected, outcome, services, evidence)
      checkedSource(workspace, expected, inputs.readSource)
      return { status: outcome === 'adopted' ? 'unchanged' : outcome,
        workspace_id: workspace.id, source_digest: expected, services, ...evidence.detail }
    }))
  }
}
