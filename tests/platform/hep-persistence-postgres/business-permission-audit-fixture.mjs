import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { workspaceLocalPath } from '../../../packages/host/hep-context/contracts/paths.ts'
import { permissionAuditEventKey } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { managerSources } from '../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { platformPluginTypeSources } from '../../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { installPostgresContracts } from '../../support/postgres-program-contracts.mjs'

const require = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const { sql } = require('kysely')
const { build } = require('esbuild')

export async function verifyBusinessPermissionAudit(admin, appFile) {
  const root = mkdtempSync(join(tmpdir(), 'hep-permission-audit-'))
  const program = join(root, 'program')
  const savedRoot = process.env.HEP_ROOT
  const workspace = 'workspace-' + basename(root)
  const binding = { workspaceId: workspace, agentId: 'fixture-weather', instanceId: 'weather-test',
    runtimeGeneration: 'generation-a', sourceDigest: 'sha256:' + 'a'.repeat(64) }
  const time = '2026-11-24T00:00:00.123Z'
  const subject = { kind: 'human', id: 'weather-observer', identitySource: 'fixture-identity' }
  const session = { ...binding, sessionId: 'weather-session', subject, subjectId: subject.id, createdAt: time,
    identity: { evidence: { externalSubject: subject.id, issuer: subject.identitySource, verifiedAt: time } } }
  const event = { id: 'fixed-weather-terminal', at: time, action: 'read', outcome: 'completed', restrictionVersion: 1,
    sessionId: session.sessionId, subjectId: subject.id, requestId: 'fixture-weather-request', operationId: 'weather-report',
    sourceDigest: binding.sourceDigest,
    scope: { workspaceId: workspace, agentId: binding.agentId, instanceId: binding.instanceId,
      runtimeGeneration: binding.runtimeGeneration, sessionId: session.sessionId, subjectId: subject.id },
    reason: 'fixture-detail-kept-out', authorization: { source: 'third-party', decision: 'allow', reason: 'fixture-provider-kept-out' } }
  const rows = async () => (await sql`select object_kind, actor, detail from hep.audit_events
    where detail->>'workspaceId' = ${workspace} order by id`.execute(admin)).rows
  try {
    installPostgresContracts(program, ['./business-authority-store', './business-permission-audit'])
    process.env.HEP_ROOT = program
    const connection = file => setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true',
      'HEP_BUSINESS_CONTROL_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + file] })
    connection(appFile)
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
    await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${root}, ${hostname()})`.execute(admin)
    const activate = domain => sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${workspace}, ${domain}, ${'a'.repeat(64)}, 0, now())`.execute(admin)
    await activate('instances')
    await activate('business-control')
    await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
      values (${workspace + '-instance'}, ${workspace}, ${binding.instanceId}, ${binding.agentId}, 'managed', 'running',
        ${JSON.stringify({ business_control: { runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest } })}::jsonb)`.execute(admin)
    const bundle = join(root, 'bundle')
    mkdirSync(bundle)
    symlinkSync(fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin', import.meta.url)), join(root, 'plugin'), 'dir')
    const output = join(bundle, 'core.mjs')
    const controlSource = platformPluginTypeSources(fileURLToPath(new URL('../../../', import.meta.url)))['@harness-engineering-platform/hep-business-control/runtime-control'][0]
    await build({ entryPoints: [controlSource],
      outfile: output, bundle: true, platform: 'node', format: 'esm', plugins: [managerSources] })
    const { BusinessControl } = await import(pathToFileURL(output))
    const control = new BusinessControl(root)
    control.registerInstance(binding)
    const observation = events => ({ binding, sessions: [session], riskFacts: [], events })
    const pending = { id: '011bc23d-4f01-4a3e-bf12-01cd23ef4567', count: 1, index: 0,
      observation: observation([{ ...event, id: 'awaiting-audit-authority' }]) }
    assert.deepEqual(await control.importReplicaBatch(binding, pending, true), { id: pending.id, index: 0, complete: true })
    assert.deepEqual(await rows(), [])
    await activate('audit')
    const { sourceDigest: _unknown, ...unmarked } = event
    assert.equal(await control.importSignedReplicaState(binding, observation([{ ...unmarked, id: 'prior-runtime-unmarked' }])), undefined)
    assert.ok(control.status().events.some(value => value.id === 'prior-runtime-unmarked'))
    assert.deepEqual(await rows(), [])

    await assert.rejects(control.importSignedReplicaState(binding, observation([{ ...event, subjectId: 'different-person' }])),
      { code: 'replica_event_invalid' })
    control.importReplicaState(binding, observation([{ ...event, id: 'shared-token-observation' }]))
    const mixed = { id: 'ef56cd34-1234-4321-abcd-ab12cd34ef56', count: 2, index: 0, observation: observation([event]) }
    assert.deepEqual(await control.importReplicaBatch(binding, mixed), { id: mixed.id, index: 0, complete: false })
    await assert.rejects(async () => control.importReplicaBatch(binding, { ...mixed, index: 1 }, true), { code: 'replica_batch_conflict' })
    const secondPart = { ...mixed, index: 1, observation: { ...observation([]), sessions: [] } }
    assert.deepEqual(await control.importReplicaBatch(binding, secondPart), { id: mixed.id, index: 1, complete: true })
    assert.deepEqual(await rows(), [])
    const batch = { id: 'ab12cd34-1234-4321-abcd-ab12cd34ef56', count: 1, index: 0,
      observation: observation([event, { ...event, id: 'lifecycle-only', action: 'session-observed' }]) }
    const observationsPath = workspaceLocalPath(root, 'platform-service', 'business-control.observations.json')
    const readModel = readFileSync(observationsPath)
    const missing = join(root, 'no-database.url')
    writeFileSync(missing, 'postgresql://hep_fixture@localhost/postgres?host=' + join(root, 'absent') + '\n', { mode: 0o600 })
    connection(missing)
    await assert.rejects(control.importReplicaBatch(binding, batch, true), { code: 'postgres_unavailable' })
    assert.deepEqual(readFileSync(observationsPath), readModel)
    assert.deepEqual(await rows(), [])
    connection(appFile)
    const receipt = { id: batch.id, index: 0, complete: true, auditEventIds: [event.id] }
    assert.deepEqual(await control.importReplicaBatch(binding, batch, true), receipt)
    assert.deepEqual(await control.importReplicaBatch(binding, batch, true), receipt)
    const newProcess = new BusinessControl(root)
    const retry = { ...batch, id: 'ac12cd34-1234-4321-abcd-ab12cd34ef56' }
    assert.deepEqual(await newProcess.importReplicaBatch(binding, retry, true), { ...receipt, id: retry.id })
    const [stored] = await rows()
    assert.deepEqual(stored, { object_kind: 'business-permission', actor: subject.id, detail: {
      workspaceId: workspace, agentId: binding.agentId, instanceId: binding.instanceId, runtimeGeneration: binding.runtimeGeneration,
      sessionId: session.sessionId, operationId: event.operationId, restrictionVersion: 1,
      authorization: { source: 'third-party', decision: 'allow' },
    } })
    await assert.rejects(control.importSignedReplicaState(binding, observation([{ ...event, outcome: 'denied' }])),
      { code: 'replica_audit_conflict' })
    assert.equal((await rows()).length, 1)
    await assert.rejects(control.importSignedReplicaState(binding, observation([event, event])), { code: 'replica_event_invalid' })
    const blocked = { ...event, id: 'fixture-unpersisted-weather' }
    const storedKey = permissionAuditEventKey(workspace, blocked.id)
    await sql.raw(`create function hep.hep_fixture_skip_audit() returns trigger language plpgsql as $$ begin
      if NEW.id = '${storedKey}' then return null; end if; return NEW; end; $$`).execute(admin)
    try {
      await sql`create trigger hep_fixture_skip_audit before insert on hep.audit_events
        for each row execute function hep.hep_fixture_skip_audit()`.execute(admin)
      const fresh = { ...event, id: 'audit-rollback-with-missing-row' }
      await assert.rejects(control.importSignedReplicaState(binding, observation([fresh, blocked])),
        { code: 'replica_audit_conflict' })
      assert.equal((await rows()).length, 1, '未持久化任一事件时整批回滚')
    } finally {
      await sql`drop trigger if exists hep_fixture_skip_audit on hep.audit_events`.execute(admin)
      await sql`drop function hep.hep_fixture_skip_audit()`.execute(admin)
    }
    const older = { ...event, id: 'prior-legacy-weather' }
    await sql`insert into hep.audit_events (id, at, actor, action, object_kind, object_id, request_id, outcome, detail)
      values (${permissionAuditEventKey(workspace, older.id)}, ${time}::timestamptz, ${subject.id}, ${older.action}, 'business-control',
        ${older.id}, ${older.requestId}, ${older.outcome}, ${JSON.stringify({ workspaceId: workspace, legacy: older })}::jsonb)`.execute(admin)
    await assert.rejects(control.importSignedReplicaState(binding, observation([older])), { code: 'replica_audit_conflict' })
    assert.equal((await rows()).length, 2)
    await assert.rejects(control.importSignedReplicaState(binding, observation([{ ...older,
      authorization: { ...older.authorization, decision: 'deny' } }])), { code: 'replica_audit_conflict' })
    await sql`update hep.instances set payload = jsonb_set(payload, '{business_control,runtime_generation}', '"generation-b"')
      where workspace_id = ${workspace}`.execute(admin)
    await assert.rejects(control.importSignedReplicaState(binding, observation([{ ...event, id: 'retired-generation' }])),
      { code: 'replica_audit_conflict' })
    assert.equal((await rows()).length, 2)
  } finally {
    if (savedRoot === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = savedRoot
    rmSync(root, { recursive: true, force: true })
  }
}
