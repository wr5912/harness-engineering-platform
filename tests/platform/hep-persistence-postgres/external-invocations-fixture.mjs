import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
const hash = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex')

export async function verifyExternalInvocations(adminFile, appFile) {
  const root = mkdtempSync(join(tmpdir(), 'hep-external-runtime-'))
  const db = createStore(readDatabaseUrl(adminFile))
  try {
    const schema = await sql`select to_regclass('hep.external_invocations') as name`.execute(db)
    assert.ok(schema.rows[0].name, '缺少 create 和 prompt 共用回执表')
    const { readExternalInvocationStatus, readExternalSessionBinding, runExternalInvocation } =
      await import('@harness-engineering-platform/hep-persistence-postgres/external-invocations')
    const workspace = 'workspace-' + basename(root)
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
    await db.transaction().execute(async transaction => {
      await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${root}, ${hostname()})`.execute(transaction)
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at, external_access_imported)
        values (${workspace}, 'business-control', ${'c'.repeat(64)}, 0, now(), true)`.execute(transaction)
    })
    const scope = { instanceId: 'external-weather', subjectId: 'weather-owner', bindingDigest: 'a'.repeat(64) }
    const call = (request, dispatch) => runExternalInvocation(root, appFile, { ...scope, ...request }, dispatch)
    const existing = (requestId, scopeChange = {}) => readExternalInvocationStatus(root, appFile, { ...scope, ...scopeChange, requestId })
    const sessionBinding = (id, scopeChange = {}) => readExternalSessionBinding(root, appFile, { ...scope, ...scopeChange }, id)
    const create = { requestId: 'session-create-1', operation: 'session:create', requestDigest: hash('weather-create') }
    const created = await call(create, ({ markDispatched }) => {
      markDispatched()
      return { stage: 'responded', upstreamSessionId: 'weather-native' }
    })
    assert.equal(created.stage, 'responded')
    const sessionId = created.sessionId
    const knownBinding = await sessionBinding(sessionId)
    assert.deepEqual({ ...knownBinding, createdAt: undefined }, { ...scope, id: sessionId, nativeId: 'weather-native', createdAt: undefined })
    assert.equal(await sessionBinding(sessionId, { subjectId: 'wrong-subject' }), undefined)
    assert.equal(await sessionBinding(sessionId, { bindingDigest: 'd'.repeat(64) }), undefined)
    const prompt = { requestId: 'weather-prompt', operation: 'session:prompt', sessionId, requestDigest: hash('weather-prompt'),
      messageId: 'message-anchor', conversationDigest: hash('weather-conversation') }
    const ready = Promise.withResolvers(), release = Promise.withResolvers()
    const active = call(prompt, async ({ markDispatched, session, messageId }) => {
      assert.equal(session.nativeId, 'weather-native')
      assert.equal(messageId, 'message-anchor')
      markDispatched()
      ready.resolve()
      await release.promise
      return { stage: 'accepted', upstreamSessionId: 'weather-native' }
    })
    const noDispatch = () => assert.fail('已登记的请求不能重新派发')
    await Promise.race([ready.promise, active])
    try {
      const status = await existing(prompt.requestId)
      assert.equal(status.state, 'dispatching')
      assert.equal(status.messageId, prompt.messageId)
      assert.equal(status.conversationDigest, prompt.conversationDigest)
      assert.deepEqual(await call(prompt, noDispatch), { requestId: prompt.requestId, stage: 'unknown', sessionId })
    } finally {
      release.resolve()
      await active
    }
    assert.deepEqual(await call(prompt, noDispatch), { requestId: prompt.requestId, stage: 'accepted', sessionId, upstreamSessionId: 'weather-native' })
    const accepted = await existing(prompt.requestId)
    assert.equal(accepted.operation, 'session:prompt')
    assert.equal(accepted.state, 'accepted')
    assert.equal(accepted.messageId, prompt.messageId)
    assert.equal(accepted.sessionId, sessionId)
    await assert.rejects(existing(prompt.requestId, { subjectId: 'wrong-subject' }), { code: 'request_conflict' })
    await assert.rejects(existing(prompt.requestId, { bindingDigest: 'd'.repeat(64) }), { code: 'configuration_changed' })
    await assert.rejects(call({ ...create, requestId: prompt.requestId, requestDigest: prompt.requestDigest }, noDispatch), { code: 'request_conflict' })

    const lost = { ...prompt, requestId: 'weather-lost', messageId: 'unknown-message' }
    assert.deepEqual(await call(lost, ({ markDispatched }) => { markDispatched(); throw new Error('固定天气丢响应') }),
      { requestId: lost.requestId, stage: 'unknown', sessionId })
    assert.equal((await existing(lost.requestId)).state, 'unknown')
    assert.equal((await existing(lost.requestId)).messageId, 'unknown-message')
    assert.deepEqual(await call(lost, noDispatch), { requestId: lost.requestId, stage: 'unknown', sessionId })
    assert.deepEqual(await sessionBinding(sessionId), knownBinding)

    const archived = { ...knownBinding, id: 'external-session-archived', nativeId: 'archived-weather' }
    const legacy = { id: 'old-weather-prompt', instanceId: scope.instanceId, subjectId: scope.subjectId, bindingDigest: scope.bindingDigest,
      digest: hash([scope.instanceId, scope.subjectId, 'session:prompt', archived.id, '历史天气']), state: 'accepted',
      sessionId: archived.id, upstreamSessionId: archived.nativeId, messageId: 'old-message-anchor' }
    for (const [kind, payload] of [['external-session', archived], ['external-invocation', legacy]]) {
      await sql`insert into hep.business_control_archive (workspace_id, row_kind, legacy_id, legacy_instance_name, payload)
        values (${workspace}, ${kind}, ${payload.id}, ${scope.instanceId}, ${JSON.stringify(payload)}::jsonb)`.execute(db)
    }
    assert.equal(await sessionBinding(archived.id), undefined)
    assert.equal(await existing(legacy.id), undefined)
    await assert.rejects(call({ ...prompt, requestId: legacy.id, requestDigest: legacy.digest, sessionId: archived.id,
      input: '历史天气', conversationDigest: undefined }, noDispatch), { code: 'session_forbidden' })
    const retained = await sql`select payload from hep.business_control_archive
      where workspace_id = ${workspace} order by row_kind desc`.execute(db)
    assert.deepEqual(retained.rows.map(row => row.payload), [archived, legacy])
  } finally {
    await db.destroy()
    rmSync(root, { recursive: true, force: true })
  }
}
