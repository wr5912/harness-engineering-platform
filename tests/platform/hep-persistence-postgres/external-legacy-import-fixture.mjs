import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { backupWorkspaceDatabase } from '@harness-engineering-platform/hep-deploy/postgres-archive'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export async function verifyExternalLegacyImport(adminFile, appFile, image) {
  const root = mkdtempSync(join(tmpdir(), 'hep-legacy-external-'))
  const db = createStore(readDatabaseUrl(adminFile))
  try {
    const workspace = 'workspace-' + basename(root)
    const local = join(root, '.hep/state/external-instances')
    mkdirSync(local, { recursive: true })
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
    await db.transaction().execute(async transaction => {
      await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${root}, ${hostname()})`.execute(transaction)
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
        values (${workspace}, 'instances', ${'b'.repeat(64)}, 0, now())`.execute(transaction)
    })
    const source = join(local, 'sessions.json')
    const instanceId = 'external-weather', subjectId = 'weather-owner', bindingDigest = 'a'.repeat(64)
    const bound = { id: 'external-session-weather', instanceId, subjectId, nativeId: 'weather-native',
      bindingDigest, createdAt: '2026-11-23T00:00:00.000Z' }
    const make = (id, operation, state, extras = {}) => ({ id, instanceId, subjectId, bindingDigest,
      digest: digest([instanceId, subjectId, operation, extras.sessionId, extras.input, ...(extras.conversationDigest ? [extras.conversationDigest] : [])]),
      state, ...Object.fromEntries(Object.entries(extras).filter(([key]) => key !== 'input')) })
    const sessionFields = { sessionId: bound.id, upstreamSessionId: bound.nativeId }
    const create = make('plain-weather-request', 'session:create', 'responded', { upstreamSessionId: bound.nativeId })
    create.sessionId = bound.id
    const prompt = make('history-opaque-prompt', 'session:prompt', 'accepted', { ...sessionFields, input: '天气摘要',
      conversationDigest: 'c'.repeat(64), messageId: 'weather-message' })
    const response = make('history-second-opaque', 'session:prompt', 'responded', { ...sessionFields, input: '再读天气摘要' })
    const lost = make('weather-response-lost', 'session:create', 'unknown')
    const interrupted = make('weather-pending', 'session:create', 'dispatching')
    const oldUnbound = { ...make('history-old-unbound', 'session:create', 'unknown'), bindingDigest: undefined }
    const oldBound = { ...prompt, id: 'history-verified-via-session', bindingDigest: undefined }
    const snapshot = { schemaVersion: 1, sessions: [bound], requests: [create, prompt, response, lost, interrupted, oldUnbound, oldBound] }
    const bytes = JSON.stringify(snapshot, null, 2) + '\n'
    const command = (...args) => {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url)),
        'data', 'migrate-domain', 'business-control', '--data-root', root, '--json', ...args], {
        env: { ...process.env, HEP_ROOT: root }, timeout: 8000, encoding: 'utf8',
      })
      return { rc: result.status, data: result.stdout && JSON.parse(result.stdout), stderr: result.stderr }
    }
    const managedOnly = command('--dry-run')
    assert.equal(managedOnly.rc, 0, managedOnly.stderr)
    assert.equal(managedOnly.data.source_digest, createHash('sha256').update('').digest('hex'))
    writeFileSync(source, bytes)
    const dry = command('--dry-run', '--url-file', appFile)
    assert.equal(dry.rc, 0, dry.stderr)
    assert.deepEqual([dry.data.external_sessions, dry.data.external_invocations], [1, 7], '预览没有覆盖旧外接会话及调用')
    assert.equal(command('--dry-run').data.source_digest, dry.data.source_digest)
    const receiptRows = () => sql`select row_kind, legacy_id, payload from hep.business_control_archive
      where workspace_id = ${workspace} order by row_kind, legacy_id`.execute(db).then(result => result.rows)
    const backup = await backupWorkspaceDatabase(root, adminFile, join(root, 'before-import.dump'), image)
    const proof = ['--source-digest', dry.data.source_digest, '--url-file', appFile,
      '--instance-binding-digest', dry.data.instance_binding_digest, '--backup-file', backup.archive]

    writeFileSync(source, bytes + '\n')
    const stale = command('--apply', ...proof)
    assert.equal(stale.rc, 1)
    assert.match(stale.stderr, /来源快照已变化/)
    assert.deepEqual(await receiptRows(), [])
    writeFileSync(source, JSON.stringify({ ...snapshot, requests: [create, create] }))
    const duplicate = command('--dry-run')
    assert.equal(duplicate.rc, 1)
    assert.match(duplicate.stderr, /重复/)
    writeFileSync(source, bytes)
    setEnvironment({ root, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
    const apply = () => command('--apply', ...proof)
    const activate = () => command('--activate', ...proof)
    const applied = apply()
    assert.equal(applied.rc, 0, applied.stderr)
    assert.equal(applied.data.status, 'imported')
    assert.equal(apply().data.status, 'unchanged')
    const compared = await receiptRows()
    const expected = [
      ...snapshot.requests.map(payload => ({ row_kind: 'external-invocation', legacy_id: payload.id, payload })),
      { row_kind: 'external-session', legacy_id: bound.id, payload: bound },
    ].sort((left, right) => left.legacy_id.localeCompare(right.legacy_id))
    assert.deepEqual(compared.sort((left, right) => left.legacy_id.localeCompare(right.legacy_id)), JSON.parse(JSON.stringify(expected)))
    assert.ok(compared.filter(row => row.row_kind === 'external-invocation').every(row => !Object.hasOwn(row.payload, 'operation')))
    assert.equal(readFileSync(source, 'utf8'), bytes)

    await sql`update hep.business_control_archive set payload = payload || '{"state":"unknown"}'::jsonb
      where workspace_id = ${workspace} and row_kind = 'external-invocation' and legacy_id = ${create.id}`.execute(db)
    const drift = activate()
    assert.equal(drift.rc, 1)
    assert.match(drift.stderr, /激活前发生变化/)
    await sql`update hep.business_control_archive set payload = ${JSON.stringify(create)}::jsonb
      where workspace_id = ${workspace} and row_kind = 'external-invocation' and legacy_id = ${create.id}`.execute(db)
    const activated = activate()
    assert.equal(activated.rc, 0, activated.stderr)
    assert.equal(activated.data.row_count, 8)
    renameSync(source, source + '.frozen')

    const { readExternalInvocationStatus, runExternalInvocation } =
      await import('@harness-engineering-platform/hep-persistence-postgres/external-invocations')
    const request = row => ({ requestId: row.id, instanceId, subjectId, bindingDigest, requestDigest: row.digest })
    const read = (row, extra) => readExternalInvocationStatus(root, appFile, { ...request(row), ...extra })
    for (const row of [create, prompt, response, lost, interrupted]) {
      assert.deepEqual(await read(row), row)
      assert.deepEqual(await read(row), row)
    }
    await assert.rejects(read(prompt, { subjectId: 'another-weather-user' }), { code: 'request_conflict' })
    await assert.rejects(read(prompt, { bindingDigest: 'd'.repeat(64) }), { code: 'configuration_changed' })
    await assert.rejects(read(oldUnbound), { code: 'configuration_changed' })
    assert.deepEqual(await read(oldBound), JSON.parse(JSON.stringify(oldBound)))
    await assert.rejects(read(oldBound, { bindingDigest: 'd'.repeat(64) }), { code: 'configuration_changed' })
    await assert.rejects(read(prompt, { requestDigest: create.digest }), { code: 'request_conflict' })
    const mustNotDispatch = () => assert.fail('已导入的请求不应重新派发')
    const run = (row, extra) => runExternalInvocation(root, appFile, { ...request(row), ...extra, operation: 'session:create' }, mustNotDispatch)
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await run(create), { requestId: create.id, stage: 'responded', ...sessionFields })
      for (const row of [lost, interrupted]) assert.deepEqual(await run(row), { requestId: row.id, stage: 'unknown' })
    }
    await assert.rejects(run(prompt), { code: 'request_conflict' })
    await assert.rejects(run(response), { code: 'request_conflict' })
    await assert.rejects(run(response, { requestDigest: create.digest }), { code: 'request_conflict' })
    const count = await sql`select count(*)::integer as size from hep.external_invocations where workspace_id = ${workspace}`.execute(db)
    assert.equal(count.rows[0].size, 0)
  } finally {
    await db.destroy()
    rmSync(root, { recursive: true, force: true })
  }
}
