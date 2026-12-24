import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createFeedbackHandler } from '../../../../packages/host/hep-feedback/src/feedback.ts'
import { activateFreshDatabase } from '../fresh-database.mts'
import { initializeDeploymentInstanceState } from '../state.mts'
import { loadEnvironment, setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { reconcileBusinessAuthority } from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { evaluationDatabase } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'
import { createFeedbackStore } from '@harness-engineering-platform/hep-persistence-postgres/feedback-store'
import { hasInstances } from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { businessEdit } from '@harness-engineering-platform/hep-assets/source'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)
const { sql } = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))('kysely')
const image = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
const imageAvailable = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0
const hash = content => createHash('sha256').update(content).digest('hex')

test('离线首次安装按权威顺序激活空数据库，评测反馈可以读写', { skip: !imageAvailable, timeout: 90_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-fresh-pg-'))
  const prefix = join(root, 'program'), data = join(root, 'data')
  const workspaceId = 'workspace-' + crypto.randomUUID()
  mkdirSync(data)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  mkdirSync(join(data, 'config'))
  const externalRegistry = join(data, 'config/external-instances.json')
  const externalAgent = { id: 'zz-test-external', name: '外接测试助手' }
  writeFileSync(externalRegistry, JSON.stringify({ schemaVersion: 1, agents: [externalAgent], instances: [] }))
  initializeDeploymentInstanceState(data)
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

  const otherWorkspace = 'workspace-' + crypto.randomUUID()
  const admin = createStore(readDatabaseUrl(local.adminUrlFile))
  try {
    await sql`insert into hep.workspaces (id, root, host) values (${otherWorkspace}, ${join(root, 'other-data')}, 'fixture-other-host')`.execute(admin)
    assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'registered-workspace' })
    assert.equal(evaluationDatabase(prefix), undefined)
    await sql`delete from hep.workspaces where id = ${otherWorkspace}`.execute(admin)
  } finally { await admin.destroy() }

  const cli = fileURLToPath(new URL('../fresh-database.mts', import.meta.url))
  const result = spawnSync(process.execPath, [cli, prefix, data, selectedImage], { encoding: 'utf8', timeout: 80_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(readFileSync(externalRegistry, 'utf8')), {
    schemaVersion: 1, agents: [externalAgent], instances: [], requests: [],
  })
  const domains = ['instances', 'business-control', 'evaluation']
  assert.deepEqual(JSON.parse(result.stdout), { status: 'activated', domains })
  const config = loadEnvironment({ root: prefix })
  assert.equal(config.HEP_INSTANCE_PG_ENABLED.value, true)
  assert.equal(config.HEP_BUSINESS_CONTROL_PG_ENABLED.value, true)
  assert.equal(config.HEP_EVALUATION_PG_ENABLED.value, true)
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'registered-workspace' })
  const database = evaluationDatabase(prefix)
  assert.equal(database, local.appUrlFile)
  assert.equal(await hasInstances(data, database), false)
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
    assert.equal(await hasInstances(data, database), true)
    const turns = [{ id: input.message_id, inputs: [], replies: [], tools: [] }]
    const trace = { body: '{}', sha256: 'sha256:' + 'a'.repeat(64) }
    const { feedback: older } = await feedback.receive({ ...input, idempotency_key: 'older', turn_evidence: turns, note: '原始反馈' }, trace)
    const { feedback: newer } = await feedback.receive({ ...input, idempotency_key: 'newer', turn_evidence: turns })
    await sql`update hep.feedback_records set state = 'retryable' where id in (${receipt.feedback.id}, ${older.id})`.execute(db)
    assert.equal((await feedback.markPendingReview(receipt.feedback.id)).state, 'retryable')
    for (const [record, caseId] of [[older, 'U-FIXTURE-1'], [newer, 'U-FIXTURE-2']]) {
      assert.equal((await feedback.markPendingReview(record.id)).state, 'pending-review')
      const intent = { caseId, kind: 'evidence', baseSha256: 'a'.repeat(64), previewSha256: 'a'.repeat(64), inputSha256: trace.sha256 }
      assert.deepEqual(await feedback.applyCase(record.id, intent, async (_row, persist) => ({ ok: await persist() })), { ok: true })
    }
    // 旧版本承认的证据关联没有纳入意图，仍能按原键读回并保护。
    await sql`update hep.feedback_records set case_inclusion = null where id = ${older.id}`.execute(db)
    assert.equal(await feedback.caseInclusion(older.id, input.agent_id), undefined)
    const { feedback: unlinked } = await feedback.receive({ ...input, idempotency_key: 'unlinked' })
    const list = options => feedback.list({ agent_id: input.agent_id, instance_id: input.instance_id, ...options })
    assert.deepEqual((await list({ case_association: 'linked', limit: 1 })).map(row => row.id), [newer.id])
    assert.deepEqual((await list({ case_association: 'linked', after: newer.id, limit: 1 })).map(row => row.id), [older.id])
    assert.deepEqual((await list({ case_association: 'unlinked' })).map(row => row.id), [unlinked.id, receipt.feedback.id])
    assert.deepEqual((await list({ case_association: 'unlinked', state: 'missing' })).map(row => row.id), [unlinked.id])

    await sql`update hep.instances set status = 'deleted', deleted_at = now() where id = 'instance-fixture'`.execute(db)
    assert.equal(await hasInstances(data, database), false)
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

    const { agent } = createBusinessRepository(data, { id: input.agent_id })
    const file = join(agent, 'evaluation.md')
    const initial = '# 业务评测\n\n## 基础\n\n#### U-FIXTURE-001 原用例\n\n**用户输入**\n\n> 核对台账\n\n**预期**\n\n返回条目数。\n'
    writeFileSync(file, initial)
    const { feedback: pending } = await feedback.receive({ ...input, idempotency_key: 'recover-durable-inclusion', turn_evidence: turns })
    let writes = 0
    let interrupt = 'before-write'
    const { createCaseManagementHandler } = await import('../../../host/hep-evaluation/src/cases.ts')
    const cases = createCaseManagementHandler(data, {
      checkFeedbackSource: async (id, agentId, sourceDigest) => {
        const row = await feedback.get(id)
        return row?.agent_id === agentId && row.source_digest === sourceDigest && row.state === 'pending-review'
      },
      checkFeedbackInclusion: async (id, agentId, caseId, before, after) => {
        const intent = await feedback.caseInclusion(id, agentId)
        return intent?.kind === 'created' && intent.caseId === caseId && intent.baseSha256 === before && intent.previewSha256 === after
      },
      applyEvaluation: async (experiment, content, before, signal) => {
        const committed = await feedback.caseInclusion(pending.id, input.agent_id)
        assert.equal(committed.previewSha256, hash(content))
        assert.equal(committed.baseSha256, before)
        if (interrupt === 'before-write') {
          interrupt = 'after-write'
          throw new Error('纳入意图提交后、用例写入前断线')
        }
        await businessEdit(data, experiment, [{ path: 'evaluation.md', content, expected_sha256: before }], false, signal)
        writes++
      },
    })
    const handlerFor = store => createFeedbackHandler(store, async (...args) => {
      const result = await cases(...args)
      if (args[0] === 'cases/create' && result.ok && interrupt === 'after-write') {
        interrupt = undefined
        throw new Error('用例写入后连接中断')
      }
      return result
    })
    const invoke = (handler, endpoint, payload) => handler(endpoint, payload, new AbortController().signal, { principal: { kind: 'owner' } })
    const first = handlerFor(feedback)
    const context = await invoke(first, 'feedback/candidate-context', { feedback_id: pending.id })
    assert.equal(context.ok, true, JSON.stringify(context))
    const draft = { ...context.value.draft, title: '回查台账来源', inputs: ['核对固定示例表格'], conditions: '示例表格固定为一行。',
      expected_behavior: '逐项核对来源。', expected_sha256: context.value.sha256 }
    const requested = { feedback_id: pending.id, source_digest: input.source_digest, draft }
    const preview = await invoke(first, 'feedback/candidate-preview', requested)
    assert.equal(preview.ok, true, JSON.stringify(preview))
    const confirm = { ...requested, confirm: true, expected_preview_sha256: preview.value.sha256 }
    const bypass = await cases('cases/create', { ...draft, expected_behavior: '复测条件\n\n示例表格固定为一行。\n\n预期行为\n\n逐项核对来源。',
      experiment_id: input.source_id, source_feedback_id: pending.id, source_feedback_digest: input.source_digest,
      expected_preview_sha256: preview.value.sha256 }, new AbortController().signal)
    assert.match(bypass.error.message, /原反馈确认/)
    assert.equal(readFileSync(file, 'utf8'), initial)

    const interruptedBeforeWrite = await invoke(first, 'feedback/candidate-apply', confirm)
    assert.equal(interruptedBeforeWrite.error.code, 'feedback_store_failed')
    assert.ok(await feedback.caseInclusion(pending.id, input.agent_id))
    assert.equal(readFileSync(file, 'utf8'), initial)
    assert.equal((await invoke(first, 'feedback/candidate-recover', { feedback_id: pending.id })).value.recovered, false)
    const changedIntent = { ...confirm, draft: { ...confirm.draft, title: '换成另外一个草稿' } }
    assert.equal((await invoke(first, 'feedback/candidate-apply', changedIntent)).error.code, 'conflict')
    assert.equal(readFileSync(file, 'utf8'), initial)
    const restarted = handlerFor(createFeedbackStore(data, database))
    const interruptedAfterWrite = await invoke(restarted, 'feedback/candidate-apply', confirm)
    assert.equal(interruptedAfterWrite.error.code, 'feedback_store_failed')
    assert.equal(hash(readFileSync(file, 'utf8')), preview.value.sha256)
    assert.equal((await feedback.get(pending.id)).state, 'pending-review')
    assert.equal(await feedback.remove(pending.id, checkCase), 'in-flight')
    assert.equal(await feedback.reject(pending.id), undefined)
    const receipts = await Promise.all([invoke(first, 'feedback/candidate-apply', confirm),
      invoke(restarted, 'feedback/candidate-recover', { feedback_id: pending.id })])
    assert.ok(receipts.every(value => value.ok && value.value.recovered && value.value.written === false), JSON.stringify(receipts))
    assert.equal(writes, 1)
    const applied = await feedback.get(pending.id)
    assert.equal(applied.state, 'accepted')
    assert.equal(applied.applied_case_id, draft.case_id)
    assert.equal(hash(readFileSync(file, 'utf8')), preview.value.sha256)
    const changedFile = readFileSync(file, 'utf8').replace('返回条目数。', '返回条目数和日期。')
    writeFileSync(file, changedFile)
    assert.equal((await invoke(restarted, 'feedback/candidate-recover', { feedback_id: pending.id })).error.code, 'conflict')
    assert.equal(readFileSync(file, 'utf8'), changedFile)
  } finally { await db.destroy() }
  const archives = join(data, '.hep/state/backups/postgres')
  const [backup] = readdirSync(archives)
  assert.deepEqual(readdirSync(join(archives, backup)).sort(), domains.flatMap(domain => [domain + '.dump', domain + '.dump.sha256']).sort())
  setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + join(root, 'external.url')] })
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'external-database' })
})
