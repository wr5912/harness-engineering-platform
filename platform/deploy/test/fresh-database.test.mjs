import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { activateFreshDatabase } from '../fresh-database.mts'
import { loadEnvironment, setEnvironment } from '../../env/config.mts'
import { reconcileBusinessAuthority } from '../../store/business-control.mts'
import { corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '../../store/core.mts'
import { evaluationDatabase } from '../../store/evaluation-registration.mts'
import { createFeedbackStore } from '../../store/feedback.mts'
import { createStore, readDatabaseUrl } from '../../store/store.mts'

const { sql } = createRequire(new URL('../../plugin/package.json', import.meta.url))('kysely')
const image = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
const imageAvailable = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0

test('离线首次安装按权威顺序激活空数据库，评测反馈可以读写', { skip: !imageAvailable, timeout: 90_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-fresh-pg-'))
  const prefix = join(root, 'program'), data = join(root, 'data')
  const workspaceId = 'workspace-' + crypto.randomUUID()
  mkdirSync(data)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const local = corePostgresPaths(data)
  const selectedImage = corePostgresImage(local, image)
  t.after(() => {
    try {
      purgeCorePostgres(local, selectedImage)
      assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  assert.equal((await initializeCorePostgres(prefix, data, selectedImage)).status.state, 'ready')

  // 包中已有 Run 文件时，保留旧源和平台权威配置，由正式迁移命令显式处理。
  const legacy = join(data, 'evolution/runs/legacy-run')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'run.json'), '{}')
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'legacy-files' })
  assert.equal(evaluationDatabase(prefix), undefined)
  rmSync(legacy, { recursive: true })

  const cli = fileURLToPath(new URL('../fresh-database.mts', import.meta.url))
  const result = spawnSync(process.execPath, [cli, prefix, data, selectedImage], { encoding: 'utf8', timeout: 80_000 })
  assert.equal(result.status, 0, result.stderr)
  const domains = ['instances', 'business-control', 'evaluation']
  assert.deepEqual(JSON.parse(result.stdout), { status: 'activated', domains })
  const config = loadEnvironment({ root: prefix })
  assert.equal(config.HEP_INSTANCE_PG_ENABLED.value, true)
  assert.equal(config.HEP_BUSINESS_CONTROL_PG_ENABLED.value, true)
  assert.equal(config.HEP_EVALUATION_PG_ENABLED.value, true)
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'registered-workspace' })
  const database = evaluationDatabase(prefix)
  assert.equal(database, local.appUrlFile)
  assert.deepEqual((await reconcileBusinessAuthority(data, database)).issues, [])
  const feedback = createFeedbackStore(data, database)
  assert.deepEqual(await feedback.list(), [])
  const input = {
    idempotency_key: 'local-fixture', agent_id: 'zz-test-example', source_id: 'business:zz-test-example', source_digest: 'sha256:' + 'b'.repeat(64),
    instance_id: 'zz-test-fixture', runtime_generation: 'generation-fixture', session_id: 'session-fixture', message_id: 'reply-fixture',
    selected_turn_ids: ['reply-fixture'], rating: 'positive', native_version: '1',
  }
  const receipt = await feedback.receive(input)
  assert.equal(receipt.status, 'received')
  assert.deepEqual((await feedback.list()).map(entry => entry.id), [receipt.feedback.id])

  const db = createStore(readDatabaseUrl(database))
  try {
    const { rows } = await sql`select domain, row_count from hep.domain_imports
      where workspace_id = ${workspaceId} and activated_at is not null order by activated_at`.execute(db)
    assert.deepEqual(rows.map(row => row.domain), domains)
    assert.ok(rows.every(row => Number(row.row_count) === 0))
    await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status)
      values ('instance-fixture', ${workspaceId}, ${input.instance_id}, ${input.agent_id}, 'explicit', 'running')`.execute(db)
    const turns = [{ id: input.message_id, inputs: [], replies: [], tools: [] }]
    const trace = { body: '{}', sha256: 'sha256:' + 'a'.repeat(64) }
    const { feedback: older } = await feedback.receive({ ...input, idempotency_key: 'older', turn_evidence: turns, note: '原始反馈' }, trace)
    const { feedback: newer } = await feedback.receive({ ...input, idempotency_key: 'newer', turn_evidence: turns })
    await sql`update hep.feedback_records set state = 'retryable' where id in (${receipt.feedback.id}, ${older.id})`.execute(db)
    assert.equal((await feedback.markPendingReview(receipt.feedback.id)).state, 'retryable')
    for (const [record, caseId] of [[older, 'U-FIXTURE-1'], [newer, 'U-FIXTURE-2']]) {
      assert.equal((await feedback.markPendingReview(record.id)).state, 'pending-review')
      assert.deepEqual(await feedback.applyCase(record.id, caseId, async () => ({ ok: true }), 'evidence'), { ok: true })
    }
    const { feedback: unlinked } = await feedback.receive({ ...input, idempotency_key: 'unlinked' })
    const list = options => feedback.list({ agent_id: input.agent_id, instance_id: input.instance_id, ...options })
    assert.deepEqual((await list({ case_association: 'linked', limit: 1 })).map(row => row.id), [newer.id])
    assert.deepEqual((await list({ case_association: 'linked', after: newer.id, limit: 1 })).map(row => row.id), [older.id])
    assert.deepEqual((await list({ case_association: 'unlinked' })).map(row => row.id), [unlinked.id, receipt.feedback.id])
    assert.deepEqual((await list({ case_association: 'unlinked', state: 'missing' })).map(row => row.id), [unlinked.id])

    await sql`update hep.instances set status = 'deleted', deleted_at = now() where id = 'instance-fixture'`.execute(db)
    const archived = await feedback.get(older.id)
    assert.equal(archived.note, '原始反馈')
    assert.deepEqual(archived.turn_evidence, turns)
    assert.equal(archived.applied_case_id, 'U-FIXTURE-1')
    assert.deepEqual(await feedback.trace(older.id), trace)

    const removableInput = { ...input, idempotency_key: 'removable', note: '待删除反馈', turn_evidence: turns }
    const { feedback: removable } = await feedback.receive(removableInput, trace)
    const checkCase = async () => {}
    assert.equal(await feedback.remove(older.id, checkCase), 'linked')
    await assert.rejects(feedback.remove(removable.id, async () => { throw new Error('用例已写入') }), /用例已写入/)
    assert.equal(await feedback.remove(removable.id, checkCase), 'deleted')
    assert.equal(await feedback.remove(removable.id, checkCase), 'missing')
    assert.equal(await feedback.get(removable.id), undefined)
    assert.equal(await feedback.trace(removable.id), undefined)
    assert.deepEqual((await list({ after: removable.id })).map(row => row.id), [unlinked.id, newer.id, older.id, receipt.feedback.id])
    const replay = await feedback.receive(removableInput, trace)
    assert.equal(replay.status, 'duplicate')
    assert.equal(replay.feedback.id, removable.id)
    assert.equal(replay.feedback.note, undefined)
    assert.equal(replay.feedback.turn_evidence, undefined)
    assert.equal(await feedback.get(removable.id), undefined)
  } finally { await db.destroy() }
  const archives = join(data, '.hep/state/backups/postgres')
  const [backup] = readdirSync(archives)
  assert.deepEqual(readdirSync(join(archives, backup)).sort(), domains.flatMap(domain => [domain + '.dump', domain + '.dump.sha256']).sort())
  setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + join(root, 'external.url')] })
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'external-database' })
})
