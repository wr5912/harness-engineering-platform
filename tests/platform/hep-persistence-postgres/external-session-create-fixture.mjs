import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createStore, inspectStore, migrateStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')

export async function verifyExternalSessionCreate(adminFile, appFile) {
  const root = mkdtempSync(join(tmpdir(), 'hep-external-create-'))
  const db = createStore(readDatabaseUrl(adminFile))
  try {
    await migrateStore(adminFile)
    assert.equal((await inspectStore(appFile)).state, 'ready')
    const schema = await sql`select to_regclass('hep.external_invocations') as name`.execute(db)
    assert.ok(schema.rows[0].name, '缺少外接会话创建回执表')
    const { runExternalInvocation } = await import('@harness-engineering-platform/hep-persistence-postgres/external-invocations')
    const runExternalSessionCreate = (data, file, request, dispatch) => runExternalInvocation(data, file,
      { ...request, operation: 'session:create' }, async ({ markDispatched }) =>
        ({ stage: 'responded', upstreamSessionId: await dispatch(markDispatched) }))

    const dataRoot = (name, activate = true) => {
      const id = 'workspace-' + basename(root) + '-' + name
      const path = join(root, name)
      mkdirSync(path)
      writeFileSync(join(path, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
      return db.transaction().execute(async transaction => {
        await sql`insert into hep.workspaces (id, root, host) values (${id}, ${path}, ${hostname()})`.execute(transaction)
        if (activate) await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at, external_access_imported)
          values (${id}, 'business-control', ${'c'.repeat(64)}, 0, now(), true)`.execute(transaction)
        return { id, path }
      })
    }
    const { id, path } = await dataRoot('first')
    const run = (request, dispatch) => runExternalSessionCreate(path, appFile, request, dispatch)
    const request = { requestId: 'weather-create', instanceId: 'external-weather', subjectId: 'fixture-owner',
      bindingDigest: 'a'.repeat(64), requestDigest: 'b'.repeat(64) }
    const persisted = requestId => sql`select state, session_id, native_session_id from hep.external_invocations
      where workspace_id = ${id} and request_id = ${requestId}`.execute(db).then(result => result.rows[0])
    const mustNotDispatch = () => assert.fail('同一请求不应再次派发')
    const upstream = 'weather-native-session'
    const dispatchGate = Promise.withResolvers()
    const dispatchStarted = Promise.withResolvers()
    const ongoing = run(request, async markDispatched => {
      markDispatched()
      dispatchStarted.resolve()
      await dispatchGate.promise
      return upstream
    })
    await Promise.race([dispatchStarted.promise, ongoing])
    let first
    try {
      assert.deepEqual(await persisted(request.requestId), { state: 'dispatching', session_id: null, native_session_id: null })
      assert.deepEqual(await run(request, mustNotDispatch), { requestId: request.requestId, stage: 'unknown' })
    } finally {
      dispatchGate.resolve()
      first = await ongoing
    }
    assert.equal(first.stage, 'responded')
    assert.match(first.sessionId, /^external-session-/)
    assert.equal(first.upstreamSessionId, upstream)
    assert.deepEqual(await run(request, mustNotDispatch), first)
    assert.deepEqual(await persisted(request.requestId), { state: 'responded', session_id: first.sessionId, native_session_id: upstream })
    for (const changed of [{ subjectId: 'other-subject' }, { instanceId: 'other-weather' }, { requestDigest: 'd'.repeat(64) }]) {
      await assert.rejects(run({ ...request, ...changed }, mustNotDispatch), { code: 'request_conflict' })
    }
    await assert.rejects(run({ ...request, bindingDigest: 'c'.repeat(64) }, mustNotDispatch), { code: 'configuration_changed' })

    const lost = { ...request, requestId: 'weather-lost' }
    const uncertain = await run(lost, markDispatched => {
      markDispatched()
      throw new Error('固定天气响应丢失')
    })
    assert.deepEqual(uncertain, { requestId: lost.requestId, stage: 'unknown' })
    assert.deepEqual(await run(lost, mustNotDispatch), uncertain)
    assert.deepEqual(await persisted(lost.requestId), { state: 'unknown', session_id: null, native_session_id: null })

    const canceled = { ...request, requestId: 'weather-before-dispatch' }
    await assert.rejects(run(canceled, () => { throw new Error('派发前配置变化') }), /派发前配置变化/)
    assert.equal(await persisted(canceled.requestId), undefined)
    assert.equal((await run(canceled, markDispatched => { markDispatched(); return upstream })).stage, 'responded')

    const invalid = { ...request, requestId: 'weather-bad-response' }
    assert.equal((await run(invalid, markDispatched => { markDispatched(); return '' })).stage, 'unknown')
    assert.deepEqual(await persisted(invalid.requestId), { state: 'unknown', session_id: null, native_session_id: null })

    const settlementFailure = { ...request, requestId: 'weather-settlement-failed' }
    try {
      assert.equal((await run(settlementFailure, async markDispatched => {
        markDispatched()
        await sql`revoke update on hep.external_invocations from hep_app`.execute(db)
        return upstream
      })).stage, 'unknown')
      assert.deepEqual(await persisted(settlementFailure.requestId),
        { state: 'dispatching', session_id: null, native_session_id: null })
    } finally {
      await sql`grant update on hep.external_invocations to hep_app`.execute(db)
    }
    assert.equal((await run(settlementFailure, mustNotDispatch)).stage, 'unknown')

    const other = await dataRoot('other')
    assert.equal((await runExternalSessionCreate(other.path, appFile, request, markDispatched => {
      markDispatched()
      return upstream
    })).stage, 'responded')
    const inactive = await dataRoot('inactive', false)
    await assert.rejects(runExternalSessionCreate(inactive.path, appFile, request, mustNotDispatch), /尚未激活/)
  } finally {
    await db.destroy()
    rmSync(root, { recursive: true, force: true })
  }
}
