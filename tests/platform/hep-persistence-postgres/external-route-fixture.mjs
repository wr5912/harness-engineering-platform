import { linkPlatformFixtureModules } from '../../support/testkit.mts'
import { installCatalogFixture } from '../../support/mcp-catalog.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { activateBusinessControl, importBusinessControl, planBusinessControlPostgresImport, reconcileBusinessAuthority }
  from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { backfillExternalBusinessControl } from '@harness-engineering-platform/hep-persistence-postgres/external-backfill'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { backupDatabase } from '@harness-engineering-platform/hep-deploy/postgres-archive'
import { AgentAccessService, createExternalAccessHandler, createExternalInstancesHandler } from '@harness-engineering-platform/hep-instances/instance-access'
import { loadExternalPostgresAuthority } from '../../../packages/host/hep-instances/src/external/postgres-authority.ts'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'
import { restoreAuthoritativePostgres } from '@harness-engineering-platform/hep-deploy/postgres-projections'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { verifyExternalSaves } from './external-save-fixture.mjs'
import { installPostgresContracts } from '../../support/postgres-program-contracts.mjs'

const require = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const { sql } = require('kysely')
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const runFile = promisify(execFile)
const { refreshBusinessProjection } = await loadBusinessAuthorityStore(fileURLToPath(new URL('../../../', import.meta.url)))

export async function verifyExternalRoute(adminFile, appFile, postgresImage) {
  const root = mkdtempSync(join(tmpdir(), 'hep-external-route-'))
  const install = join(root, 'program')
  const programBefore = process.env.HEP_ROOT
  const nativeFetch = globalThis.fetch
  const admin = createStore(readDatabaseUrl(adminFile))
  const signal = AbortSignal.timeout(60000)
  let server, handler
  try {
    installPostgresContracts(install, ['./external-management', './external-invocations', './business-authority-store', './instance-database'])
    process.env.HEP_ROOT = install
    const setConnection = file => setEnvironment({ root: install, entries: ['HEP_INSTANCE_PG_ENABLED=true',
      'HEP_BUSINESS_CONTROL_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + file] })
    setConnection(appFile)
    await linkPlatformFixtureModules(root)
    const instanceId = 'weather-runtime'
    const endpoint = 'https://weather.invalid'
    const bindingDigest = digest({ framework: 'opencode', endpoint, selector: '', credentialRef: '', credentialDigest: '' })
    const importedVerify = { id: instanceId, requestId: 'weather-legacy-verify', revision: 'legacy-weather-revision' }
    const legacyReceipts = [
      { id: importedVerify.requestId, digest: digest(['verify', importedVerify]), instanceId },
      ...Array.from({ length: 5 }, (_, i) => ({ id: 'weather-legacy-' + i, digest: digest(['old-weather', i]), instanceId })),
    ]
    const policy = { instanceId, subjects: ['platform-owner', 'weather-reader'], actions: ['agent:access', 'session:create', 'session:prompt', 'session:read', 'session:events'], enabled: true }
    const legacyAudit = { id: 'weather-archived-audit', at: new Date().toISOString(), instanceId, subjectId: 'platform-owner',
      requestId: 'weather-archived-audit-request', operation: 'session:read', stage: 'responded', result: 'allow' }
    const createWorkspace = async name => {
      const data = join(root, name), workspace = 'workspace-' + basename(root) + '-' + name
      const directory = join(data, '.hep/state/external-instances')
      mkdirSync(directory, { recursive: true })
      const recordsDirectory = join(directory, 'records')
      mkdirSync(recordsDirectory)
      const auditFile = join(recordsDirectory, legacyAudit.at.slice(0, 10) + '.jsonl')
      writeFileSync(auditFile, JSON.stringify(legacyAudit) + '\n')
      mkdirSync(join(data, 'config'))
      writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
      writeFileSync(join(data, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], externalInstances: [policy],
        agentAccess: { schemaVersion: 1, issuer: 'https://weather-authority.invalid', grants: [{ instanceId, resourceId: 'weather-report', scopes: ['weather:read'], enabled: true, version: 1 }],
          resources: [{ id: 'weather-report', audience: 'urn:fixture:weather', endpoint, tools: [{ name: 'get_weather', scope: 'weather:read', method: 'GET', path: '/weather/report' }] }] } }))
      writeFileSync(join(data, 'config/external-instances.json'), JSON.stringify({ schemaVersion: 1, requests: legacyReceipts,
        agents: [{ id: 'weather-agent', name: '天气', system: '固定天气', owner: 'fixture' }],
        instances: [{ id: instanceId, agentId: 'weather-agent', name: '天气', framework: 'opencode', endpoint,
          managementMode: 'externally-managed', usageMode: 'shared', state: 'registered', revision: 1, bindingDigest,
          createdAt: '2026-11-23T00:00:00Z', updatedAt: '2026-11-23T00:00:00Z',
          entryState: 'enabled', verification: { ok: true, bindingDigest, adapterVersion: 'fixture', observedAt: '2026-11-23T00:00:00Z', checks: [] },
          activation: { bindingDigest, policyDigest: digest(policy), activatedAt: '2026-11-23T00:00:00Z' } }] }))
      await admin.transaction().execute(async transaction => {
        await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${data}, ${hostname()})`.execute(transaction)
        await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
          values (${workspace}, 'instances', ${'a'.repeat(64)}, 0, now())`.execute(transaction)
      })
      return { data, workspace, file: join(directory, 'sessions.json'), auditFile }
    }
    const live = await createWorkspace('new'), old = await createWorkspace('prior')
    const abandoned = { id: 'external-session-decoy', instanceId, subjectId: 'platform-owner', nativeId: 'decoy-weather',
      bindingDigest, createdAt: '2026-11-23T00:00:00Z' }
    const decoy = JSON.stringify({ schemaVersion: 1, sessions: [abandoned],
      requests: [{ id: 'weather-direct', instanceId, subjectId: 'platform-owner', bindingDigest, state: 'responded',
        digest: digest([instanceId, 'platform-owner', 'session:create', null, null]), sessionId: abandoned.id, upstreamSessionId: abandoned.nativeId }] })
    const preflight = await planBusinessControlPostgresImport(live.data, appFile)
    assert.deepEqual([preflight.external_registrations, preflight.external_management_receipts, preflight.external_audit_records], [1, 6, 1])
    await importBusinessControl(live.data, appFile, preflight.source_digest)
    await activateBusinessControl(live.data, appFile, preflight.source_digest)
    const selected = await loadExternalPostgresAuthority(install, 'external-management')
    const { readExternalRegistrations } = await import('@harness-engineering-platform/hep-persistence-postgres/external-management')
    assert.equal(selected.store.readExternalRegistrations, readExternalRegistrations)
    assert.deepEqual((await selected.store.readExternalRegistrations(live.data, selected.url, instanceId)).map(row => row.id), [instanceId])
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${old.workspace}, 'business-control', ${'a'.repeat(64)}, 0, now())`.execute(admin)
    await sql`insert into hep.business_control_epochs (workspace_id, restriction_version) values (${old.workspace}, 0)`.execute(admin)
    await refreshBusinessProjection(old.data, appFile)
    const beforeBackfill = await reconcileBusinessAuthority(old.data, appFile)
    assert.deepEqual(beforeBackfill.external, { access_imported: false, management_imported: false, audit_imported: false,
      save_intents: { pending: 0, conflict: 0 } })
    assert.equal(beforeBackfill.issues.length, 3, '一致的业务投影不能掩盖三类未迁入的外接记录')
    const reconcileCommand = () => runFile(process.execPath, [fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url)),
      'data', 'reconcile', 'business-control', '--data-root', old.data, '--url-file', appFile])
    await assert.rejects(reconcileCommand(), error => {
      assert.equal(error.code, 1)
      assert.deepEqual(JSON.parse(error.stdout), beforeBackfill)
      return true
    })
    writeFileSync(live.file, decoy)
    writeFileSync(old.file, decoy)
    const forgedAudit = { ...legacyAudit, id: 'weather-file-only-audit', requestId: 'weather-file-only-request' }
    const frozenSource = JSON.stringify(legacyAudit) + '\n' + JSON.stringify(forgedAudit) + '\n'
    writeFileSync(live.auditFile, frozenSource)

    const rpc = createExternalInstancesHandler(live.data)
    const rpcOld = createExternalInstancesHandler(old.data)
    const owner = { principal: { kind: 'owner' } }
    const call = (action, args) => rpc(action, { id: instanceId, ...args }, signal, owner)
    const upstream = [], messages = new Map()
    let nextSession = 0, pending
    globalThis.fetch = async (address, options) => {
      const url = new URL(address)
      if (url.hostname === '127.0.0.1') return nativeFetch(address, options)
      assert.equal(url.origin, endpoint)
      const method = options.method, path = url.pathname
      upstream.push({ method, path })
      if (method === 'GET' && path === '/api/info') return Response.json({ version: '2.0.0', pid: 1 })
      if (method === 'GET' && path === '/api/session') return Response.json({ data: [] })
      if (method === 'GET' && path === '/weather/report') return Response.json({ forecast: '固定天气晴' })
      if (method === 'POST' && path === '/api/session') {
        const session = 'weather-native-' + ++nextSession
        messages.set(session, [])
        if (pending) { pending.started.resolve(); await pending.gate.promise }
        return Response.json({ data: { id: session } })
      }
      const session = path.split('/')[3]
      if (method === 'POST' && path.endsWith('/prompt')) {
        const body = JSON.parse(options.body), rows = messages.get(session)
        assert.ok(rows)
        const id = body.id ?? 'weather-direct-message'
        rows.push({ id, type: 'user', time: { created: 1 } },
          { id: 'weather-answer-' + rows.length, type: 'assistant', finish: 'stop', time: { completed: 2 },
            content: [{ type: 'text', text: '固定天气晴' }] },
          { id: 'weather-completed-' + rows.length, type: 'idle', outcome: 'succeeded', time: { created: 3 } })
        if (body.text === '固定天气丢响应') throw new Error('固定天气丢响应')
        return Response.json({ data: { id } })
      }
      if (method === 'GET' && path.endsWith('/message')) return Response.json({ data: [...messages.get(session)].reverse() })
      if (method === 'GET' && (path.endsWith('/permission') || path.endsWith('/form') || path === '/api/session/active')) return Response.json({ data: [] })
      if (method === 'GET' && path === '/api/event') return new Response(
        'data: {"data":{"sessionID":"decoy-weather","text":"不可见固定事件"}}\n\ndata: {"data":{"sessionID":"weather-native-1","text":"固定天气事件"}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
      assert.fail('未声明的固定天气请求')
    }
    const subject = { subjectId: 'platform-owner', source: 'fixture', expiresAt: new Date(Date.now() + 60000).toISOString() }
    handler = createExternalAccessHandler(live.data, { authenticate: async req => ({
      ...subject, subjectId: req.headers['x-weather-subject'] === 'other' ? 'weather-reader' : subject.subjectId,
    }) })
    server = createServer((req, res) => { void handler(req, res) })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const gateway = 'http://127.0.0.1:' + server.address().port + '/api/external-instances/v1/' + instanceId
    const http = (operation, input, subject) => nativeFetch(gateway + operation, { signal,
      ...(input ? { method: 'POST', headers: { 'content-type': 'application/json', 'x-weather-subject': subject ?? 'owner' }, body: JSON.stringify(input) }
        : { headers: { 'x-weather-subject': subject ?? 'owner' } }) })
    const post = input => http('/invoke', input)
    const sends = () => upstream.filter(row => row.method === 'POST').length

    const missingCutover = await rpcOld('invoke', { id: instanceId, operation: 'session:create', requestId: 'weather-direct' }, signal, owner)
    assert.equal(missingCutover.error?.code, 'external_migration_required', '旧业务权威缺少外接迁移时没有关门')
    await sql`update hep.domain_imports set external_access_imported = true where workspace_id = ${old.workspace} and domain = 'business-control'`.execute(admin)
    assert.equal((await rpcOld('list', {}, signal, owner)).error?.code, 'external_management_migration_required')
    await sql`update hep.domain_imports set external_access_imported = true, external_management_imported = true
      where workspace_id = ${old.workspace} and domain = 'business-control'`.execute(admin)
    assert.equal((await rpcOld('list', {}, signal, owner)).error?.code, 'external_audit_migration_required')
    await sql`update hep.domain_imports set external_access_imported = false, external_management_imported = false
      where workspace_id = ${old.workspace} and domain = 'business-control'`.execute(admin)
    const { backfillExternalBusinessControl: publicBackfill } = await import('@harness-engineering-platform/hep-persistence-postgres/external-backfill')
    assert.equal(publicBackfill, backfillExternalBusinessControl)
    const backfillCommand = async options => {
      const cli = fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/hep', import.meta.url))
      const args = ['data', 'migrate-domain', 'business-control', '--backfill-external',
        '--root', install, '--data-root', old.data, '--url-file', appFile, '--json', ...options]
      return JSON.parse((await runFile(cli, args)).stdout)
    }
    const backfill = await backfillCommand([])
    assert.deepEqual(backfill, await publicBackfill(old.data, appFile))
    assert.equal(backfill.status, 'planned')
    assert.deepEqual([backfill.external_sessions, backfill.external_invocations, backfill.external_registrations,
      backfill.external_management_receipts, backfill.external_audit_records], [1, 1, 1, 6, 1])
    await assert.rejects(backfillExternalBusinessControl(old.data, appFile, '0'.repeat(64)), /来源已变化/)
    await sql`insert into hep.business_control_archive (workspace_id, row_kind, legacy_id, legacy_instance_name, payload)
      values (${old.workspace}, 'external-session', ${abandoned.id}, ${instanceId}, '{}'::jsonb)`.execute(admin)
    await assert.rejects(backfillExternalBusinessControl(old.data, appFile, backfill.source_digest), /归档与冻结来源不一致/)
    await sql`update hep.business_control_archive set payload = ${JSON.stringify(abandoned)}::jsonb
      where workspace_id = ${old.workspace} and row_kind = 'external-session' and legacy_id = ${abandoned.id}`.execute(admin)
    assert.equal((await backfillCommand(['--apply', '--source-digest', backfill.source_digest])).status, 'imported')
    const afterBackfill = await reconcileBusinessAuthority(old.data, appFile)
    assert.deepEqual(afterBackfill.external, { access_imported: true, management_imported: true, audit_imported: true,
      save_intents: { pending: 0, conflict: 0 } })
    assert.deepEqual(afterBackfill.issues, [])
    assert.deepEqual(JSON.parse((await reconcileCommand()).stdout), afterBackfill)
    assert.equal((await backfillExternalBusinessControl(old.data, appFile, backfill.source_digest)).status, 'unchanged')
    const { rows: [oldReceipt] } = await sql`select source_digest, row_count from hep.domain_imports
      where workspace_id = ${old.workspace} and domain = 'business-control'`.execute(admin)
    assert.deepEqual(oldReceipt, { source_digest: 'a'.repeat(64), row_count: 0 })
    assert.equal((await rpcOld('list', {}, signal, owner)).value?.instances.length, 1)
    assert.equal((await call('request', { requestId: legacyAudit.requestId })).value?.found, true)
    assert.equal((await call('request', { requestId: forgedAudit.requestId })).value?.found, false)
    const migrated = (await sql`select request_id as id, input_digest as digest, instance_id as "instanceId"
      from hep.external_management_receipts where workspace_id = ${live.workspace} order by request_id`.execute(admin)).rows
    assert.deepEqual(migrated, [...legacyReceipts].sort((a, b) => a.id.localeCompare(b.id)))
    assert.equal((await call('verify', importedVerify)).ok, true)
    assert.equal((await call('verify', { ...importedVerify, revision: 'changed' })).error?.code, 'conflict')
    assert.equal(upstream.length, 0, '重放旧验证回执不得再次调探测')
    assert.equal(sends(), 0)
    const create = { operation: 'session:create', requestId: 'weather-direct' }
    const first = await post(create)
    assert.equal(first.status, 200)
    const created = await first.json()
    assert.equal(created.value.data.id, 'weather-native-1')
    assert.notEqual(created.sessionId, abandoned.id)
    const replay = await (await post(create)).json()
    assert.equal(replay.sessionId, created.sessionId)
    assert.equal(Object.hasOwn(replay, 'value'), false)
    assert.equal(sends(), 1)
    const directRead = await post({ operation: 'session:read', sessionId: created.sessionId, requestId: 'weather-read' })
    assert.equal(directRead.status, 200)
    assert.equal((await directRead.json()).upstreamSessionId, 'weather-native-1')
    const forbidden = await http('/invoke', { operation: 'session:read', sessionId: created.sessionId, requestId: 'weather-other' }, 'other')
    assert.equal(forbidden.status, 403)
    const decoyRead = await post({ operation: 'session:read', sessionId: abandoned.id, requestId: 'weather-decoy' })
    assert.equal(decoyRead.status, 403)
    const directPrompt = { operation: 'session:prompt', sessionId: created.sessionId, requestId: 'weather-direct-prompt', input: '固定天气' }
    const prompted = await post(directPrompt)
    assert.equal(prompted.status, 202)
    assert.equal((await prompted.json()).value.data.id, 'weather-direct-message')
    assert.equal(Object.hasOwn(await (await post(directPrompt)).json(), 'value'), false)

    const sent = await call('conversation/send', { requestId: 'weather-message', sessionId: created.sessionId, input: '固定天气' })
    assert.equal(sent.value?.status, 'completed')
    assert.equal(sent.value.messages[0].text, '固定天气晴')
    const lost = await call('conversation/send', { requestId: 'weather-lost', sessionId: created.sessionId, input: '固定天气丢响应' })
    assert.equal(lost.value?.status, 'completed')
    const read = await call('conversation/status', { requestId: 'weather-lost' })
    assert.equal(read.value?.status, 'completed')
    assert.equal((await call('conversation/send', { requestId: 'weather-lost', sessionId: created.sessionId, input: '固定天气丢响应' })).value?.status, 'completed')
    assert.equal(sends(), 4)
    const nested = await call('conversation/send', { requestId: 'weather-nested', input: '固定天气' })
    assert.equal(nested.value?.status, 'completed')
    assert.equal((await call('conversation/status', { requestId: 'weather-nested' })).value?.status, 'completed')
    assert.equal(sends(), 6)
    const events = await http('/events?sessionId=' + created.sessionId)
    assert.equal(events.status, 200)
    const frames = await events.text()
    assert.match(frames, /固定天气事件/)
    assert.doesNotMatch(frames, /不可见固定事件/)

    pending = { started: Promise.withResolvers(), gate: Promise.withResolvers() }
    const underway = post({ ...create, requestId: 'weather-inflight' })
    await Promise.race([pending.started.promise, underway])
    try {
      const inflight = await post({ ...create, requestId: 'weather-inflight' })
      assert.equal(inflight.status, 502)
      assert.equal((await inflight.json()).stage, 'unknown')
      assert.equal(sends(), 7)
    } finally {
      pending.gate.resolve()
      assert.equal((await underway).status, 200)
      pending = undefined
    }

    const configPath = join(live.data, 'config/external-instances.json'), originalConfig = readFileSync(configPath)
    const config = JSON.parse(originalConfig), moved = config.instances[0]
    moved.selector = '/fixed-weather-next'
    const movedBinding = digest({ framework: 'opencode', endpoint, selector: moved.selector, credentialRef: '', credentialDigest: '' })
    moved.bindingDigest = moved.verification.bindingDigest = moved.activation.bindingDigest = movedBinding
    writeFileSync(configPath, JSON.stringify(config))
    try {
      assert.equal((await http('/events?sessionId=' + created.sessionId)).status, 403)
      assert.equal((await call('conversation/status', { requestId: 'weather-lost' })).error?.code, 'entry_disabled')
      assert.equal(sends(), 7)
    } finally {
      writeFileSync(configPath, originalConfig)
    }
    const { rows: [target] } = await sql`select datname, datconnlimit from pg_database where datname = current_database()`.execute(admin)
    await sql`alter database ${sql.id(target.datname)} connection limit 0`.execute(admin)
    try {
      const down = await post(create)
      assert.equal(down.status, 503)
      assert.equal((await down.json()).error, 'postgres_unavailable')
      assert.equal((await http('/events?sessionId=' + created.sessionId)).status, 503)
      assert.equal((await call('conversation/status', { requestId: 'weather-lost' })).error?.code, 'postgres_unavailable')
      assert.equal((await call('disable', { requestId: 'weather-down', revision: 'unchanged' })).error?.code, 'postgres_unavailable')
      assert.equal(sends(), 7)
    } finally {
      await sql`alter database ${sql.id(target.datname)} connection limit ${sql.lit(target.datconnlimit)}`.execute(admin)
    }
    assert.equal((await (await post(create)).json()).sessionId, created.sessionId)
    assert.equal(sends(), 7)
    const { rows } = await sql`select request_id, state from hep.external_invocations where workspace_id = ${live.workspace} order by request_id`.execute(admin)
    assert.equal(rows.length, 7)
    assert.equal(rows.find(row => row.request_id === 'weather-lost').state, 'unknown')
    const currentRevision = async () => (await call('list', {})).value.revision
    const machine = new AgentAccessService(live.data)
    const verify = { revision: await currentRevision(), requestId: 'weather-verify' }
    const verified = await call('verify', verify)
    assert.equal(verified.value?.instance.verification?.ok, true, JSON.stringify(verified))
    assert.equal(verified.value.instance.entryState, 'pending')
    const afterVerify = upstream.length
    assert.equal((await call('verify', verify)).ok, true)
    assert.equal(upstream.length, afterVerify, '重放新验证回执不得再次调探测')
    assert.equal((await call('enable', { revision: verify.revision, requestId: 'weather-stale' })).error?.code, 'conflict')
    const enable = { revision: await currentRevision(), requestId: 'weather-enable' }
    assert.equal((await call('enable', enable)).value?.instance.entryState, 'enabled')
    assert.equal((await http('/status')).status, 200)
    const identity = await machine.createCredential(instanceId)
    const token = (await machine.issue(identity.credential.clientId, identity.secret, 'urn:fixture:weather', ['weather:read'])).access_token
    assert.equal((await machine.dispatch(token, 'weather-report', 'get_weather', {}, signal)).isError, false)
    const disable = { revision: await currentRevision(), requestId: 'weather-disable' }
    await sql`revoke insert on hep.audit_events from hep_app`.execute(admin)
    try { assert.equal((await call('disable', disable)).error?.code, 'postgres_unavailable') }
    finally { await sql`grant insert on hep.audit_events to hep_app`.execute(admin) }
    assert.equal(await currentRevision(), disable.revision, '审计失败须回滚运行态与回执')
    assert.equal((await call('request', disable)).value?.found, false)
    assert.equal((await call('disable', disable)).value?.instance.entryState, 'disabled')
    assert.equal((await http('/status')).status, 403)
    await machine.verify(token, 'weather-report')
    const remove = { revision: await currentRevision(), requestId: 'weather-remove' }
    assert.equal((await call('remove', remove)).value?.instance.state, 'removed')
    assert.equal((await call('remove', remove)).value?.instance.state, 'removed')
    assert.equal((await call('request', remove)).value?.detail.instance.state, 'removed')
    assert.equal((await call('list', {})).value?.instances.length, 0)
    await assert.rejects(machine.verify(token, 'weather-report'), { code: 'invalid_instance' })
    assert.equal((await call('save', { requestId: 'weather-new-declaration' })).error?.code, 'conflict')
    const records = (await call('records', {})).value.records
    const managementEvents = records.filter(row => row.stage === 'management')
    assert.deepEqual(managementEvents.map(row => row.operation).sort(), ['disable', 'enable', 'remove', 'verify'])
    assert.ok(records.some(row => row.id === legacyAudit.id && row.stage === 'responded'))
    assert.ok(records.some(row => row.requestId === 'weather-lost' && row.stage === 'unknown'))
    assert.ok(records.some(row => row.operation === 'session:events' && row.stage === 'dispatching'))
    assert.ok(records.every(row => row.id !== forgedAudit.id))
    assert.equal(sends(), 7)
    assert.equal(readFileSync(live.file, 'utf8'), decoy)
    assert.equal(readFileSync(old.file, 'utf8'), decoy)
    assert.equal(readFileSync(live.auditFile, 'utf8'), frozenSource)
    assert.deepEqual(readFileSync(configPath), originalConfig)
    const editable = await createWorkspace('editable')
    const editablePlan = await planBusinessControlPostgresImport(editable.data, appFile)
    await importBusinessControl(editable.data, appFile, editablePlan.source_digest)
    await activateBusinessControl(editable.data, appFile, editablePlan.source_digest)
    await refreshBusinessProjection(editable.data, appFile)
    await createPostgresRegistry(install).refreshInstanceGatewayProjection(editable.data, appFile)
    mkdirSync(join(editable.data, 'mcp'))
    writeFileSync(join(editable.data, 'mcp/manager.json'), '{"schemaVersion":2,"servers":[],"groups":[]}')
    installCatalogFixture(editable.data)
    const dataCommand = async (...args) => {
      const command = [fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url)), 'data', ...args, '--data-root', editable.data, '--json']
      try {
        return { status: 0, body: JSON.parse((await runFile(process.execPath, command)).stdout) }
      } catch (error) {
        if (error.code !== 1) throw error
        return { status: error.code, body: JSON.parse(error.stdout) }
      }
    }
    const editableRpc = createExternalInstancesHandler(editable.data)
    await verifyExternalSaves({ admin, root: editable.data, workspace: editable.workspace, originalId: instanceId,
      call: (action, args) => editableRpc(action, args, signal, owner), dataCommand,
      backup: () => backupDatabase(adminFile, join(root, 'pending-save.dump'), postgresImage),
      restore: archive => restoreAuthoritativePostgres(install, editable.data, adminFile, archive, postgresImage),
      readOtherWorkspace: () => reconcileBusinessAuthority(live.data, appFile) })
  } finally {
    handler?.close()
    if (server?.listening) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    globalThis.fetch = nativeFetch
    if (programBefore === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = programBefore
    await admin.destroy()
    rmSync(root, { recursive: true, force: true })
  }
}
