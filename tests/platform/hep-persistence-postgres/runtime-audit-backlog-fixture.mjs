import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUSINESS_RUNTIME_STATE_DIRECTORY } from '@harness-engineering-platform/hep-business-control/contract'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { businessPermissionAuditStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { sql } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { overrideProgramRoot } from '../../support/testkit.mts'
import { installRegistryPackages } from '../../support/postgres-program-contracts.mjs'

const cli = fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url))

export async function verifyRuntimeAuditBacklog({ admin, appFile }) {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-audit-backlog-'))
  try {
    const data = join(root, 'data'), program = join(root, 'program'), instanceRoot = join(root, 'recorded-instances')
    const id = 'workspace-audit-window-' + basename(root)
    mkdirSync(data)
    mkdirSync(program)
    installRegistryPackages(program)
    writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
    await sql`insert into hep.workspaces (id, root, host) values (${id}, ${data}, ${hostname()})`.execute(admin)
    const activate = domain => sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${id}, ${domain}, ${'a'.repeat(64)}, 0, now())`.execute(admin)
    await activate('instances')
    await activate('business-control')
    const env = { ...process.env, HEP_ROOT: program, HARNESS_INSTANCE_STATE_ROOT: instanceRoot,
      HEP_NODE: process.execPath }
    const run = expected => {
      const result = spawnSync(process.execPath, [cli, 'data', 'audit-backlog', '--root', program, '--data-root', data, '--json'],
        { encoding: 'utf8', env, timeout: 15000 })
      assert.equal(result.status, expected, result.error?.message || result.stderr || result.stdout)
      const body = JSON.parse(result.stdout)
      assert.equal(body.workspace_id, id)
      return body
    }
    const fixture = async (name, other = {}) => {
      const home = join(instanceRoot, name, 'dsh-home')
      const binding = { workspaceId: id, instanceId: name, agentId: 'fixture-agent', runtimeGeneration: 'generation-2', sourceDigest: 'sha256:current' }
      const row = { workspace_id: id, source_id: 'business:fixture-agent', asset_root: data, name, agent_id: binding.agentId,
        home_directory: home, business_control: { runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest,
          access_mode: 'authenticated', identity_mode: 'published' }, ...other }
      await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
        values (${id + '-' + name}, ${id}, ${name}, ${binding.agentId}, 'managed', 'stopped', ${JSON.stringify(row)}::jsonb)`.execute(admin)
      const file = join(home, BUSINESS_RUNTIME_STATE_DIRECTORY, 'state.json')
      const state = (events, pendingPermissionAudit, observed = binding) => {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, JSON.stringify({ schemaVersion: 1, instances: { [name]: observed }, events, pendingPermissionAudit }))
      }
      return { binding, file, state }
    }
    const event = (id, binding, generation = binding.runtimeGeneration) => ({
      id, at: '2026-11-23T00:00:00.000Z', subjectId: 'fixture-actor', sessionId: 'fixture-session', action: 'read',
      outcome: 'completed', restrictionVersion: 0, sourceDigest: binding.sourceDigest,
      scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, instanceId: binding.instanceId, runtimeGeneration: generation },
    })

    assert.equal(run(1).status, 'instance_authority_pending')
    setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + appFile] })
    assert.equal(run(0).status, 'no_registered_runtime')
    const current = await fixture('current')
    const first = event('fixture-first-event', current.binding)
    current.state([first], [])
    assert.equal(run(1).instances[0].reason, 'audit_authority_not_activated')
    await activate('audit')
    const restoreProgramRoot = overrideProgramRoot(program)
    const { store, url } = await businessPermissionAuditStore().finally(restoreProgramRoot)
    assert.equal(url, appFile)
    assert.deepEqual(await store.appendReplicaPermissionAudit(data, url, current.binding, [first]), [first.id])
    const healthy = run(0).instances[0]
    assert.deepEqual([healthy.status, healthy.postgres_matches, healthy.retained.current],
      ['current_window_drained', 1, { retained: 1, pending: 0 }])

    // 降级版可保留旧标记并产生未登记的新事件，空标记仍需核对数据库内容。
    current.state([first, event('event-after-rollback', current.binding)], [])
    const before = readFileSync(current.file)
    const audits = () => sql`select * from hep.audit_events where detail->>'workspaceId' = ${id}`.execute(admin)
    const beforeAudit = await audits()
    const rollback = run(1).instances[0]
    assert.deepEqual([rollback.status, rollback.postgres_matches, rollback.reason],
      ['unverified', 1, 'current_events_not_confirmed_in_postgres'])
    assert.deepEqual(readFileSync(current.file), before)
    assert.deepEqual(await audits(), beforeAudit)
    current.state([{ ...first, outcome: 'denied' }], [])
    assert.equal(run(1).instances[0].postgres_matches, 0, '同 ID 不同内容不算确认')
    current.state([first], [first.id])
    assert.equal(run(1).instances[0].status, 'pending', '未收到签认时保留本机待传状态')
    current.state([first])
    assert.equal(run(1).instances[0].reason, 'runtime_pending_marker_missing')
    current.state([event('fixture-stale-generation', current.binding, 'old-generation')], ['fixture-stale-generation'])
    const history = run(1).instances[0]
    assert.deepEqual(history.retained.historical, [{ runtime_generation: 'old-generation', source_digest: current.binding.sourceDigest, retained: 1, pending: 1 }])
    assert.equal(history.reason, 'prior_or_unbound_events')

    const stale = await fixture('old-binding')
    stale.state([], [], { ...stale.binding, runtimeGeneration: 'retired' })
    const unsigned = await fixture('unsigned', { business_control: { runtime_generation: 'generation-2', source_digest: 'sha256:current',
      access_mode: 'authenticated', identity_mode: 'development' } })
    unsigned.state([], [])
    await fixture('old-volume', { home_directory: null })
    await fixture('missing')
    const malformed = await fixture('malformed')
    malformed.state([], [])
    writeFileSync(malformed.file, '{')
    const orphan = await fixture('orphan-marker')
    orphan.state([], ['fixture-not-in-window'])
    const linked = await fixture('linked')
    mkdirSync(dirname(linked.file), { recursive: true })
    symlinkSync(current.file, linked.file)
    await fixture('foreign', { home_directory: dirname(current.file) })
    const report = run(1)
    const entries = Object.fromEntries(report.instances.map(row => [row.instance, row]))
    assert.equal(entries['old-binding'].reason, 'runtime_binding_not_current')
    assert.equal(entries.unsigned.transport, 'unsigned')
    assert.equal(entries.unsigned.reason, 'signed_receipt_unavailable')
    assert.equal(entries['old-volume'].reason, 'home_not_registered')
    assert.equal(entries.missing.reason, 'runtime_state_missing')
    assert.equal(entries.malformed.status, 'unreadable')
    assert.equal(entries['orphan-marker'].retained.unattributed.pending, 1)
    assert.equal(entries.linked.status, 'unreadable')
    assert.equal(entries.foreign.reason, 'home_registration_mismatch')
    assert.doesNotMatch(JSON.stringify(report), /fixture-actor|fixture-session|fixture-stale-generation|fixture-not-in-window/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
