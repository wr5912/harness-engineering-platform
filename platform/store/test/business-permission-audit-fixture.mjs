import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setEnvironment } from '../../env/config.mts'
import { legacyEventKey } from '../audit.mts'

const require = createRequire(new URL('../../plugin/package.json', import.meta.url))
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
    mkdirSync(program)
    symlinkSync(fileURLToPath(new URL('../../', import.meta.url)), join(program, 'platform'), 'dir')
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
    symlinkSync(fileURLToPath(new URL('../../plugin', import.meta.url)), join(root, 'plugin'), 'dir')
    const output = join(bundle, 'core.mjs')
    await build({ entryPoints: [fileURLToPath(new URL('../../plugin/src/business-control/core.ts', import.meta.url))],
      outfile: output, bundle: true, platform: 'node', format: 'esm' })
    const { BusinessControl } = await import(pathToFileURL(output))
    const control = new BusinessControl(root)
    control.registerInstance(binding)
    const observation = events => ({ binding, sessions: [session], riskFacts: [], events })
    await control.importSignedReplicaState(binding, observation([{ ...event, id: 'awaiting-audit-authority' }]))
    assert.deepEqual(await rows(), [])
    await activate('audit')
    const { sourceDigest: _unknown, ...unmarked } = event
    await control.importSignedReplicaState(binding, observation([{ ...unmarked, id: 'prior-runtime-unmarked' }]))
    assert.ok(control.status().events.some(value => value.id === 'prior-runtime-unmarked'))
    assert.deepEqual(await rows(), [])

    await assert.rejects(control.importSignedReplicaState(binding, observation([{ ...event, subjectId: 'different-person' }])),
      { code: 'replica_event_invalid' })
    control.importReplicaState(binding, observation([{ ...event, id: 'shared-token-observation' }]))
    const mixed = { id: 'ef56cd34-1234-4321-abcd-ab12cd34ef56', count: 2, index: 0, observation: observation([event]) }
    assert.equal(await control.importReplicaBatch(binding, mixed), false)
    await assert.rejects(async () => control.importReplicaBatch(binding, { ...mixed, index: 1 }, true), { code: 'replica_batch_conflict' })
    assert.deepEqual(await rows(), [])
    const batch = { id: 'ab12cd34-1234-4321-abcd-ab12cd34ef56', count: 1, index: 0, observation: observation([event]) }
    const observationsPath = join(root, '.local/business-control/observations.json')
    const readModel = readFileSync(observationsPath)
    const missing = join(root, 'no-database.url')
    writeFileSync(missing, 'postgresql://hep_fixture@localhost/postgres?host=' + join(root, 'absent') + '\n', { mode: 0o600 })
    connection(missing)
    await assert.rejects(control.importReplicaBatch(binding, batch, true), { code: 'postgres_unavailable' })
    assert.deepEqual(readFileSync(observationsPath), readModel)
    assert.deepEqual(await rows(), [])
    connection(appFile)
    assert.equal(await control.importReplicaBatch(binding, batch, true), true)
    assert.equal(await control.importReplicaBatch(binding, batch, true), true)
    await control.importSignedReplicaState(binding, observation([event]))
    const [stored] = await rows()
    assert.deepEqual(stored, { object_kind: 'business-permission', actor: subject.id, detail: {
      workspaceId: workspace, agentId: binding.agentId, instanceId: binding.instanceId, runtimeGeneration: binding.runtimeGeneration,
      sessionId: session.sessionId, operationId: event.operationId, restrictionVersion: 1,
      authorization: { source: 'third-party', decision: 'allow' },
    } })
    await assert.rejects(control.importSignedReplicaState(binding, observation([{ ...event, outcome: 'denied' }])),
      { code: 'replica_audit_conflict' })
    assert.equal((await rows()).length, 1)
    const older = { ...event, id: 'prior-legacy-weather' }
    await sql`insert into hep.audit_events (id, at, actor, action, object_kind, object_id, request_id, outcome, detail)
      values (${legacyEventKey(workspace, older.id)}, ${time}::timestamptz, ${subject.id}, ${older.action}, 'business-control',
        ${older.id}, ${older.requestId}, ${older.outcome}, ${JSON.stringify({ workspaceId: workspace, legacy: older })}::jsonb)`.execute(admin)
    await control.importSignedReplicaState(binding, observation([older]))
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
