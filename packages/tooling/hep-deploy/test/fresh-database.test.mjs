import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createFeedbackHandler } from '../../../../packages/host/hep-feedback/src/feedback.ts'
import { activateFreshDatabase, verifyInstalledDatabaseAuthority } from '../fresh-database.mts'
import { backupDatabase, backupWorkspaceDatabase } from '../postgres-archive.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { workspaceInstallDataPath } from '../workspace.mts'
import { initializeDeploymentInstanceState } from '../state.mts'
import { loadEnvironment, setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { platformInstallationGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'
import { reconcileBusinessAuthority } from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { listWorkspaceAudit, reconcileAudit, recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { gatewayProjectionPath } from '@harness-engineering-platform/hep-instances/route-projection'
import { corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { evaluationDatabase } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'
import { createFeedbackStore } from '@harness-engineering-platform/hep-persistence-postgres/feedback-store'
import { hasInstances } from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
import { createStore, migrateStore, postgresConnectionParameters, readDatabaseUrl }
  from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { businessEdit } from '@harness-engineering-platform/hep-assets/source'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)
const { sql } = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))('kysely')
const image = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
const imageAvailable = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0
const hash = content => createHash('sha256').update(content).digest('hex')
const execFileAsync = promisify(execFile)

test('离线首次安装按权威顺序激活空数据库，评测反馈可以读写', { skip: !imageAvailable, timeout: 90_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-fresh-pg-'))
  const prefix = join(root, bundlePaths.program), data = join(root, workspaceInstallDataPath(contract.splitWorkspace.version))
  const workspaceId = 'workspace-' + crypto.randomUUID()
  mkdirSync(data, { recursive: true })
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

  // 新装遇到历史 Run 或操作回执时保留文件，拒绝启用数据库。
  const legacy = join(data, 'evolution/runs/legacy-run')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'run.json'), '{}')
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'legacy-files' })
  assert.equal(evaluationDatabase(prefix), undefined)
  rmSync(legacy, { recursive: true })
  const operations = join(data, '.hep/state/instance-operations')
  const history = join(operations, crypto.randomUUID() + '.json')
  mkdirSync(operations, { recursive: true })
  writeFileSync(history, '保留归档原件')
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'legacy-files' })
  assert.equal(readFileSync(history, 'utf8'), '保留归档原件')
  rmSync(history)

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
  const domains = ['instances', 'business-control', 'evaluation', 'audit']
  assert.deepEqual(JSON.parse(result.stdout), { status: 'activated', domains })
  const config = loadEnvironment({ root: prefix })
  assert.equal(config.HEP_INSTANCE_PG_ENABLED.value, true)
  assert.equal(config.HEP_BUSINESS_CONTROL_PG_ENABLED.value, true)
  assert.equal(config.HEP_EVALUATION_PG_ENABLED.value, true)
  const backups = join(data, '.hep/state/backups/postgres')
  const previousBackups = readdirSync(backups)
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'activated', domains })
  assert.deepEqual(readdirSync(backups), previousBackups)
  const database = evaluationDatabase(prefix)
  assert.equal(database, local.appUrlFile)
  assert.equal(await hasInstances(data, database), false)
  assert.deepEqual((await reconcileBusinessAuthority(data, database)).issues, [])
  assert.equal((await reconcileAudit(data, database)).active, true)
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
      where workspace_id = ${workspaceId} and activated_at is not null order by activated_at, domain`.execute(db)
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
  const backupDirectories = readdirSync(archives)
  assert.equal(backupDirectories.length, 1)
  assert.deepEqual(readdirSync(join(archives, backupDirectories[0])).sort(), ['initial.dump', 'initial.dump.sha256'])
  await t.test('公开恢复核对归档代际、工作区和 schema，拒绝前保留运行投影', async () => {
    const entry = new URL('../postgres-projections.mts', import.meta.url)
    const tool = join(prefix, 'packages/tooling/hep-deploy')
    mkdirSync(tool, { recursive: true })
    writeFileSync(join(tool, 'package.json'), JSON.stringify({ exports: { './postgres-projections': './postgres-projections.mts' } }))
    writeFileSync(join(tool, 'postgres-projections.mts'), `export * from ${JSON.stringify(entry.href)}\n`)
    const installation = join(prefix, '.hep/state/installation.json')
    mkdirSync(dirname(installation), { recursive: true })
    const commit = 'a'.repeat(40), origin = 'https://example.invalid/fixture'
    writeFileSync(installation, JSON.stringify({ schemaVersion: 1, installationGeneration: platformInstallationGeneration,
      source: { programOrigin: origin, dataOrigin: origin }, package: { commit }, data: { workspaceId },
      workspace: { directoryLayoutVersion: contract.splitWorkspace.version,
        repositories: [['control', '.'], ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]]
          .map(([name, path]) => ({ name, path, origin, commit })) } }))
    await verifyInstalledDatabaseAuthority(prefix, data)
    assert.throws(() => setEnvironment({ root: prefix, entries: ['HEP_EVALUATION_PG_ENABLED=false'] }), /当前安装需要启用/)
    const good = await backupWorkspaceDatabase(data, local.adminUrlFile, join(archives, 'current.dump'), selectedImage)
    const after = { actor: 'local-fixture', action: 'verify', objectKind: 'postgres-fixture', objectId: 'after-backup', outcome: 'succeeded' }
    await recordWorkspaceAudit(data, database, after)
    const restoreArguments = (path, connection = local.adminUrlFile) => [
      fileURLToPath(new URL('../../../../apps/cli/hep.mts', import.meta.url)),
      'db', 'restore', '--root', prefix, '--data-root', data, '--file', path, '--url-file', connection, '--postgres-image', selectedImage, '--json',
    ]
    const runRestore = (path, connection) => spawnSync(process.execPath, restoreArguments(path, connection),
      { encoding: 'utf8', timeout: 30_000 })
    const projected = gatewayProjectionPath(data)
    const before = readFileSync(projected)
    const legacy = runRestore(join(archives, backupDirectories[0], 'initial.dump'))
    assert.equal(legacy.status, 1, legacy.stderr)
    assert.match(legacy.stderr, /安装登记|归属/)
    assert.deepEqual(readFileSync(projected), before)
    const target = createStore(readDatabaseUrl(local.adminUrlFile))
    try {
      await sql`update hep.workspaces set host = 'another-host' where id = ${workspaceId}`.execute(target)
      const foreign = backupDatabase(local.adminUrlFile, join(archives, 'another-host.dump'), selectedImage, data)
      const wrongTarget = runRestore(good.archive)
      assert.equal(wrongTarget.status, 1)
      assert.match(wrongTarget.stderr, /目标 PostgreSQL 归属/)
      await sql`update hep.workspaces set host = ${hostname()} where id = ${workspaceId}`.execute(target)
      const { rows: [oldDomain] } = await sql`select source_digest from hep.domain_imports
        where workspace_id = ${workspaceId} and domain = 'evaluation'`.execute(target)
      await sql`update hep.domain_imports set source_digest = ${'f'.repeat(64)}
        where workspace_id = ${workspaceId} and domain = 'evaluation'`.execute(target)
      await assert.rejects(verifyInstalledDatabaseAuthority(prefix, data), /域回执无法核验：evaluation/)
      await sql`update hep.domain_imports set source_digest = ${oldDomain.source_digest}
        where workspace_id = ${workspaceId} and domain = 'evaluation'`.execute(target)
      const wrongArchive = runRestore(foreign.archive)
      assert.equal(wrongArchive.status, 1)
      assert.match(wrongArchive.stderr, /备份归属与当前工作区/)
      const { rows: [old] } = await sql`select name, sha256 from hep.schema_revisions order by name limit 1`.execute(target)
      await sql`update hep.schema_revisions set sha256 = ${'f'.repeat(64)} where name = ${old.name}`.execute(target)
      const obsolete = backupDatabase(local.adminUrlFile, join(archives, 'schema-mismatch.dump'), selectedImage, data)
      await sql`update hep.schema_revisions set sha256 = ${old.sha256} where name = ${old.name}`.execute(target)
      const incompatible = runRestore(obsolete.archive)
      assert.equal(incompatible.status, 1)
      assert.match(incompatible.stderr, /schema 修订与当前程序不一致/)
    } finally { await target.destroy() }
    assert.deepEqual(readFileSync(projected), before)
    assert.equal((await listWorkspaceAudit(data, database)).some(event => event.object_id === after.objectId), true)
    const restored = runRestore(good.archive)
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(JSON.parse(restored.stdout).sha256, good.sha256)
    assert.equal((await listWorkspaceAudit(data, database)).some(event => event.object_id === after.objectId), false)
    assert.equal((await reconcileAudit(data, database)).active, true)
    assert.ok(readFileSync(projected).length > 0)

    const secondRoot = join(root, 'alternate-database')
    mkdirSync(secondRoot)
    const name = 'fixture%2Frestore'
    try {
      const admin = createStore(readDatabaseUrl(local.adminUrlFile))
      try { await sql`create database ${sql.id(name)}`.execute(admin) }
      finally { await admin.destroy() }
      const urls = [local.adminUrlFile, local.appUrlFile].map((path, index) => {
        const url = new URL(readDatabaseUrl(path))
        url.pathname = '/' + name
        const file = join(secondRoot, index + '.url')
        assert.equal(postgresConnectionParameters(url.href).database, name)
        writeFileSync(file, url.href + '\n', { mode: 0o600 })
        return file
      })
      const [ownerUrl, appUrl] = urls
      await migrateStore(ownerUrl)
      const snapshot = readFileSync(projected)
      const unconfigured = runRestore(good.archive, ownerUrl)
      assert.equal(unconfigured.status, 1)
      assert.match(unconfigured.stderr, /目标 PostgreSQL 与当前平台连接配置不一致/)
      assert.deepEqual(readFileSync(projected), snapshot)
      setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + appUrl] })
      const target = createStore(readDatabaseUrl(ownerUrl))
      const claimingWorkspace = 'workspace-' + crypto.randomUUID()
      const acquired = Promise.withResolvers(), release = Promise.withResolvers()
      const claim = target.transaction().execute(async transaction => {
        await sql`select pg_advisory_xact_lock(hashtextextended('hep:initialize-native-workspace', 0))`.execute(transaction)
        acquired.resolve()
        await release.promise
        await sql`insert into hep.workspaces (id, root, host)
          values (${claimingWorkspace}, ${secondRoot}, ${hostname()})`.execute(transaction)
      })
      let concurrentRestore
      let observed = false
      try {
        await Promise.race([acquired.promise, claim])
        concurrentRestore = execFileAsync(process.execPath, restoreArguments(good.archive, ownerUrl),
          { encoding: 'utf8', timeout: 30_000 }).then(() => undefined, error => error)
        const deadline = Date.now() + 10_000
        while (Date.now() < deadline) {
          const { rows: [worker] } = await sql`select exists (
            select 1 from pg_locks where locktype = 'advisory' and not granted
              and database = (select oid from pg_database where datname = current_database())
          ) as waiting`.execute(target)
          if (worker.waiting) {
            observed = true
            break
          }
          await delay(40)
        }
      } finally {
        release.resolve()
        try { await claim } finally { await target.destroy() }
      }
      const refusal = await concurrentRestore
      assert.ok(observed, '公开恢复应等待目标库的登记锁')
      assert.equal(refusal?.code, 1)
      assert.match(refusal.stderr, /目标 PostgreSQL 归属/)
      assert.deepEqual(readFileSync(projected), snapshot)
      const claimed = createStore(readDatabaseUrl(ownerUrl))
      try {
        const { rows } = await sql`select id from hep.workspaces`.execute(claimed)
        assert.deepEqual(rows, [{ id: claimingWorkspace }])
        await sql`delete from hep.workspaces where id = ${claimingWorkspace}`.execute(claimed)
      } finally { await claimed.destroy() }
      const recovered = runRestore(good.archive, ownerUrl)
      assert.equal(recovered.status, 0, recovered.stderr)
      assert.equal((await reconcileAudit(data, appUrl)).active, true)
      await verifyInstalledDatabaseAuthority(prefix, data)
      setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + database] })
      const detached = runRestore(good.archive, ownerUrl)
      assert.equal(detached.status, 1)
      assert.match(detached.stderr, /目标 PostgreSQL 与当前平台连接配置不一致/)
    } finally {
      setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + database] })
      const admin = createStore(readDatabaseUrl(local.adminUrlFile))
      try { await sql`drop database if exists ${sql.id(name)} with (force)`.execute(admin) }
      finally { await admin.destroy() }
    }
  })
  setEnvironment({ root: prefix, entries: ['HEP_DATABASE_URL_FILE=' + join(root, 'external.url')] })
  assert.deepEqual(await activateFreshDatabase(prefix, data, selectedImage), { status: 'requires-migration', reason: 'external-database' })
})
