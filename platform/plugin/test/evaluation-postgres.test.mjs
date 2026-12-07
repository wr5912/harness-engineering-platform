import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import { chmod, copyFile, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { isolatedWorkspace, overrideProgramRoot } from '../../testkit/index.mts'
import { createStore, readDatabaseUrl } from '../../store/store.mts'
import { evaluationInventory, evaluationRunArtifacts, readEvaluationArtifact, recentEvaluationRuns, saveSealedEvaluation } from '../../store/evaluation.mts'
import { setEnvironment } from '../../env/config.mts'
import { recentRuns } from '../src/dashboard.ts'
import { workspaceIdentity } from '../src/workspace.ts'
import { activateInstanceDatabase, importInstances, planInstanceImport } from '../../store/instances.mts'
import { activateBusinessControl, importBusinessControl, planBusinessControlImport, refreshBusinessProjection } from '../../store/business-control.mts'

const { sql } = createRequire(new URL('../package.json', import.meta.url))('kysely')
const program = fileURLToPath(new URL('../../../', import.meta.url))
const run = 'run-10000000-0000-4000-8000-000000000001'
const next = 'run-10000000-0000-4000-8000-000000000002'
const source = 'business:weather-fixture'
const sha = value => createHash('sha256').update(value).digest('hex')

async function writeRun(directory, id) {
  await mkdir(join(directory, 'evidence/WEATHER-01'), { recursive: true })
  const result = JSON.stringify({ run_id: id, trial_id: 'attempt-1', input_id: 'WEATHER-01', execution_status: 'completed',
    verdict: 'passed', score: 0.95, observation: '固定天气样例返回晴天', evidence_ref: 'evidence/WEATHER-01/observation.txt' }) + '\n'
  const summary = JSON.stringify({ run_id: id, trial_count: 1, effective_verdict: 'passed' })
  const report = '# 天气样例\n\n晴天。\n'
  const manifest = { run_id: id, source_id: source, agent_id: 'weather-fixture', status: 'completed',
    created_at: '2026-11-22T11:15:00Z', finished_at: '2026-11-22T11:16:00Z', evaluation_ref: 'evaluation.md',
    results_sha256: sha(result), summary_sha256: sha(summary), report_sha256: sha(report) }
  const files = {
    'run.yaml': Object.entries(manifest).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n') + '\n',
    'results.jsonl': result,
    'inputs.lock.json': JSON.stringify({ run_id: id, source_id: source, evaluation_cases: [{ case_id: 'WEATHER-01' }], source_ref: 'git:' + 'a'.repeat(40) }),
    'summary.json': summary,
    'report.md': report,
    'evidence/WEATHER-01/observation.txt': '晴天\n',
  }
  for (const [path, data] of Object.entries(files)) await writeFile(join(directory, path), data)
  return manifest
}

function call(args, data, env) {
  return spawnSync(join(program, 'platform/hep'), [...args, '--data-root', data, '--json'], {
    cwd: program, env: { ...process.env, ...env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program }, encoding: 'utf8', timeout: 20000,
  })
}

test('评测域公共预览核对冻结摘要和 Run 身份，失败时不写入数据工作区', async t => {
  const { data, env } = isolatedWorkspace(t, 'hep-evaluation-plan-')
  const directory = join(data, 'evolution/runs', run)
  await writeRun(directory, run)
  const runPreview = () => call(['data', 'migrate-domain', 'evaluation', '--dry-run'], data, env)
  const preview = runPreview()
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  assert.equal(plan.runs.length, 1)
  assert.equal(plan.runs[0].cases, 1)
  assert.equal(plan.runs[0].artifacts, 6)
  assert.equal(JSON.parse(runPreview().stdout).source_digest, plan.source_digest)
  await writeFile(join(directory, 'report.md'), '摘要已变化')
  const invalid = runPreview()
  assert.equal(invalid.status, 1, invalid.stderr)
  assert.match(JSON.parse(invalid.stdout).issues[0].reason, /report\.md.*SHA256/)
  await assert.rejects(readFile(join(data, '.local', 'artifacts')), { code: 'ENOENT' })
})

test('最近 Run 在 PostgreSQL 权威启用且连接文件缺失时不回退旧记录', async t => {
  const { data, program: installed } = isolatedWorkspace(t, 'hep-recent-runs-pg-required-')
  await writeRun(join(data, 'evolution/runs', run), run)
  await mkdir(join(installed, 'platform'))
  await symlink(join(program, 'platform/store'), join(installed, 'platform/store'))
  await symlink(join(program, 'runtime'), join(installed, 'runtime'))
  const previous = process.env.HEP_ROOT
  process.env.HEP_ROOT = installed
  t.after(() => { if (previous === undefined) delete process.env.HEP_ROOT; else process.env.HEP_ROOT = previous })
  const read = () => recentRuns(data, ['weather-fixture'], new AbortController().signal)
  assert.deepEqual((await read()).map(item => item.id), [run])
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + join(installed, 'missing-url'), 'HEP_EVALUATION_PG_ENABLED=true'] })
  await assert.rejects(read, /数据库凭据须为权限 0600 的 PostgreSQL 连接文件/)
})

const dbFile = process.env.HEP_TEST_EVALUATION_POSTGRES_FILE
const appFile = process.env.HEP_TEST_EVALUATION_APPLICATION_FILE ?? dbFile
const pgImage = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'

test('评测原生读取同一归档与未封存暂存，忽略旧目录及未提交终态', { skip: !dbFile }, async t => {
  const { data, program: installed } = isolatedWorkspace(t, 'hep-eval-read-pg-')
  t.after(overrideProgramRoot(installed))
  await mkdir(join(installed, 'platform'))
  await symlink(join(program, 'platform/store'), join(installed, 'platform/store'))
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
  const workspace = workspaceIdentity(data)
  const db = createStore(readDatabaseUrl(dbFile))
  t.after(() => db.destroy())
  // 构造本测试工作区的已激活域；迁移、备份与对账由下方独立场景验收。
  await sql`insert into hep.workspaces(id, root, host) values (${workspace.id}, ${data}, ${hostname()})`.execute(db)
  await sql`insert into hep.domain_imports(workspace_id, domain, source_digest, row_count, activated_at)
    values (${workspace.id}, 'evaluation', ${'0'.repeat(64)}, 0, now())`.execute(db)
  const { readCaseEvidence } = await import('../src/agents/run-record.ts')
  const { readRunView, compareRunViews } = await import('../src/agents/run-view.ts')
  const { readRunIndex, readRunSummary } = await import('../src/agents/run-index.ts')
  const staged = id => join(data, '.local/evaluation-staging', id)
  const caseId = 'WEATHER-01', file = 'checks.json'
  const path = dir => join(dir, 'evidence', caseId, file)
  const archived = staged(run)
  const sealed = await writeRun(archived, run)
  const analysis = '{"scenes":[]}'
  async function freezeAnalysis(directory, manifest) {
    await writeFile(join(directory, 'analysis.json'), analysis)
    await writeFile(join(directory, 'run.yaml'), Object.entries({ ...manifest, analysis_sha256: sha(analysis) })
      .map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n') + '\n')
  }
  await freezeAnalysis(archived, sealed)
  await writeFile(join(archived, 'evidence', caseId, 'trace.jsonl'), '{"event":{"createdAt":1000}}\n' + 'x'.repeat(128 * 1024))
  await writeFile(path(archived), '{"origin":"archived","token":"fixture-secret"}')
  assert.equal((await saveSealedEvaluation(data, appFile, archived, run)).status, 'sealed')
  await writeFile(path(archived), '{"origin":"staging-copy"}')
  const pending = staged(next)
  await writeRun(pending, next)
  await writeFile(join(pending, 'run.yaml'), 'run_id: ' + next + '\nstatus: running\nsource_id: ' + source + '\nagent_id: weather-fixture\n')
  await writeFile(path(pending), '{"origin":"running"}')
  const hidden = 'run-10000000-0000-4000-8000-000000000003'
  await writeRun(staged(hidden), hidden)
  await writeRun(join(data, 'evolution/runs', hidden), hidden)
  const evidence = id => readCaseEvidence(data, id, caseId, file)
  assert.deepEqual(JSON.parse((await evidence(run)).content), { origin: 'archived', token: '[REDACTED]' })
  assert.equal(JSON.parse((await evidence(next)).content).origin, 'running')
  await assert.rejects(evidence(hidden), error => error.code === 'run_read_failed')
  const list = await readRunIndex(data, 'weather-fixture')
  assert.deepEqual(list.experiments[0].runs.map(row => [row.run_id, row.effective_verdict]), [[run, 'passed'], [next, null]])
  assert.deepEqual(list.errors, [])
  const facts = await readRunSummary(data, run, 0)
  assert.equal(facts.status, sealed.status)
  assert.equal(facts.case_counts.passed, 1)
  assert.deepEqual(facts.cases, [{ case_id: caseId, verdict: 'passed' }])
  assert.equal((await readRunSummary(data, next, 0)).effective_verdict, null)
  await assert.rejects(readRunSummary(data, hidden, 0), error => error.code === 'run_read_failed')
  const view = await readRunView(data, run, caseId)
  assert.deepEqual(view.cases[0].frozen, { case_id: caseId })
  assert.equal(view.cases[0].evidence[0].present, true)
  assert.equal(view.cases[0].session_created_at, '1970-01-01T00:00:01+00:00')
  assert.equal((await readRunView(data, next)).manifest.status, 'running')
  await assert.rejects(compareRunViews(data, run, next), error => error.details?.reason === '对照 Run 必须已封存')
  await freezeAnalysis(pending, await writeRun(pending, next))
  await saveSealedEvaluation(data, appFile, pending, next)
  const pair = await compareRunViews(data, run, next)
  assert.deepEqual([pair.left_run, pair.right_run], [run, next])
  assert.equal(pair.cases[0].frozen_contract_same, true)
  await assert.rejects(readRunView(data, hidden), error => error.code === 'run_read_failed')
  // 即使归档登记损坏，同 ID 暂存仍不能重新取得权威。
  await writeFile(join(archived, 'run.yaml'), 'run_id: ' + run + '\nstatus: running\nsource_id: ' + source + '\nagent_id: weather-fixture\n')
  await sql`delete from hep.evaluation_run_files where run_id = ${workspace.id + ':' + run}`.execute(db)
  const damaged = await readRunIndex(data, 'weather-fixture')
  assert.deepEqual(damaged.experiments[0].runs.map(row => row.run_id), [next])
  assert.deepEqual(damaged.errors.map(row => row.run_id), [run])
  await assert.rejects(evidence(run), /已封存 Run 缺少证据登记/)
})

async function predecessorReceipts(data, installed) {
  await mkdir(join(installed, 'platform/plugin'), { recursive: true })
  await symlink(join(program, 'platform/plugin/node_modules'), join(installed, 'platform/plugin/node_modules'))
  const instances = planInstanceImport(data)
  assert.equal((await importInstances(data, appFile, instances.source_digest)).status, 'imported')
  assert.equal((await activateInstanceDatabase(data, appFile, instances.source_digest)).status, 'activated')
  const control = await planBusinessControlImport(data, appFile)
  assert.equal((await importBusinessControl(data, appFile, control.source_digest)).status, 'imported')
  assert.equal((await activateBusinessControl(data, appFile, control.source_digest)).status, 'activated')
  await refreshBusinessProjection(data, appFile)
  setEnvironment({ root: installed, entries: ['HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true'] })
  return workspaceIdentity(data)
}

function archiveFor(data, env, path) {
  const result = call(['db', 'backup', '--file', path, '--url-file', dbFile, '--postgres-image', pgImage], data, env)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

async function runAfterSourceChanges(db, workspace, subcommand, data, env, installed, arguments_, evidence) {
  let pending
  await db.transaction().execute(async transaction => {
    const lock = workspace.id + ':import:evaluation'
    const { rows: [holder] } = await sql`select pg_backend_pid() as pid, pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
    pending = new Promise(resolve => {
      execFile(process.execPath, [join(program, 'platform/hep.mts'), 'data', 'migrate-domain', 'evaluation',
        subcommand, ...arguments_, '--root', installed, '--data-root', data, '--url-file', appFile, '--json'],
      { env: { ...process.env, ...env }, timeout: 20000 }, (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }))
    })
    let waiting = false
    for (let attempt = 0; attempt < 150 && !waiting; attempt++) {
      const { rows } = await sql`select pid from pg_stat_activity where wait_event_type = 'Lock'
        and ${holder.pid} = any(pg_blocking_pids(pid)) and query like '%pg_advisory_xact_lock%'`.execute(db)
      waiting = rows.length > 0
      if (!waiting) await delay(20)
    }
    assert.equal(waiting, true, '评测写入应等待原导入锁')
    await writeFile(evidence.path, evidence.value)
  })
  return pending
}

test('隔离 PG 评测域导入幂等、对账拒绝篡改并读取 Decision 和原始证据', { skip: !dbFile }, async t => {
  const { data, env, program: installed } = isolatedWorkspace(t, 'hep-evaluation-pg-')
  const directory = join(data, 'evolution/runs', run)
  await writeRun(directory, run)
  const decision = { decision_id: 'weather-release', run_ids: [run], conclusion: { verdict: 'passed' } }
  await mkdir(join(data, 'evolution/decisions'))
  await writeFile(join(data, 'evolution/decisions/weather-release.json'), JSON.stringify(decision))
  const input = join(installed, 'decision-input.json')
  const currentDecision = { decision_id: 'weather-follow-up', run_ids: [next], conclusion: { verdict: 'passed' } }
  await writeFile(input, JSON.stringify(currentDecision))
  const record = () => call(['eval', 'record-decision', input, '--root', installed], data, env)
  assert.match(record().stderr, /尚未启用/)
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
  const execute = (...args) => call([...args, '--url-file', appFile, '--root', installed], data, env)
  const db = createStore(readDatabaseUrl(dbFile))
  t.after(() => db.destroy())
  const plan = JSON.parse(execute('data', 'migrate-domain', 'evaluation', '--dry-run').stdout)
  const reviewed = ['--source-digest', plan.source_digest]
  const migrate = (...args) => execute('data', 'migrate-domain', 'evaluation', ...args, ...reviewed)
  assert.match(migrate('--apply').stderr, /--backup-file/)
  assert.match(migrate('--activate').stderr, /--backup-file/)
  const stale = archiveFor(data, env, join(installed, 'before-predecessors.dump'))
  assert.match(migrate('--apply', '--backup-file', stale.archive).stderr, /前序域 instances 尚未激活/)
  const workspace = await predecessorReceipts(data, installed)
  assert.match(migrate('--apply', '--backup-file', stale.archive).stderr, /备份开始时尚未确认/)
  const backup = archiveFor(data, env, join(installed, 'reviewed.dump'))
  const differentBackup = archiveFor(data, env, join(installed, 'different.dump'))
  const proof = ['--backup-file', backup.archive]
  const before = await runAfterSourceChanges(db, workspace, '--apply', data, env, installed, [...reviewed, ...proof],
    { path: join(directory, 'report.md'), value: '等待锁期间源变化' })
  assert.equal(before.status, 1, before.stdout)
  assert.match(before.stderr, /旧文件已变化/)
  assert.equal((await sql`select run_key from hep.runs where workspace_id = ${workspace.id}`.execute(db)).rows.length, 0)
  await writeFile(join(directory, 'report.md'), '# 天气样例\n\n晴天。\n')
  const apply = () => migrate('--apply', ...proof)
  const first = apply()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).status, 'imported')
  assert.equal(JSON.parse(first.stdout).backup_sha256, backup.sha256)
  assert.equal(JSON.parse(apply().stdout).status, 'unchanged')
  assert.match(record().stderr, /尚未完成迁移和对账/)
  const reconcile = () => execute('data', 'reconcile', 'evaluation')
  const audit = () => sql`select outcome, detail->>'backup_audit_id' as backup from hep.audit_events
    where object_kind = 'evaluation-domain' and detail->>'workspaceId' = ${workspace.id} order by at,id`.execute(db)
  const originalAudit = (await audit()).rows
  assert.deepEqual(originalAudit, [{ outcome: 'imported', backup: JSON.parse(first.stdout).backup_audit_id }])
  // 模拟旧实现留下了完整暂存和导入登记，但尚没有两阶段备份回执。
  await sql`delete from hep.audit_events where object_kind = 'evaluation-domain' and detail->>'workspaceId' = ${workspace.id}`.execute(db)
  assert.match(migrate('--activate', ...proof).stderr, /缺少正式导入证据/)
  const row = (await sql`select id from hep.runs where workspace_id = ${workspace.id} and run_key = ${run}`.execute(db)).rows[0]
  assert.ok(row.id)
  assert.equal((await sql`select score from hep.run_cases where run_id = ${row.id}`.execute(db)).rows[0].score, 0.95)
  const links = await sql`delete from hep.run_case_artifacts where run_id = ${row.id} returning case_id, attempt, artifact_id`.execute(db)
  assert.equal(links.rows.length, 1)
  assert.match(reconcile().stdout, /Case 证据索引关联不符/)
  const link = links.rows[0]
  await sql`insert into hep.run_case_artifacts (run_id, case_id, attempt, artifact_id)
    values (${row.id}, ${link.case_id}, ${link.attempt}, ${link.artifact_id})`.execute(db)
  await sql`update hep.runs set status = 'failed' where id = ${row.id}`.execute(db)
  assert.equal(reconcile().status, 1)
  assert.match(reconcile().stdout, /Run 结构化字段与来源不符/)
  assert.match(apply().stderr, /数据库、来源或证据对账失败/)
  assert.deepEqual((await audit()).rows, [])
  await sql`update hep.runs set status = 'completed' where id = ${row.id}`.execute(db)
  assert.equal(reconcile().status, 0)
  const adopted = apply()
  assert.equal(adopted.status, 0, adopted.stderr)
  assert.deepEqual((await audit()).rows, [{ ...originalAudit[0], outcome: 'adopted' }])
  assert.match(migrate('--activate', '--backup-file', differentBackup.archive).stderr, /同一份备份/)
  const savedArchive = join(installed, 'copied-review.dump')
  await copyFile(backup.archive, savedArchive)
  await copyFile(backup.archive + '.sha256', savedArchive + '.sha256')
  const activate = () => migrate('--activate', '--backup-file', savedArchive)
  const artifactEntry = (await sql`select artifacts.rel_path from hep.artifacts artifacts
    join hep.evaluation_run_files files on files.artifact_id = artifacts.id
    where files.run_id = ${row.id} and files.path = 'evidence/WEATHER-01/observation.txt'`.execute(db)).rows[0]
  const stagedPath = join(data, '.local', 'artifacts', artifactEntry.rel_path)
  await chmod(stagedPath, 0o600)
  const blocked = await runAfterSourceChanges(db, workspace, '--activate', data, env, installed,
    [...reviewed, '--backup-file', savedArchive], { path: stagedPath, value: '雨天\n' })
  assert.match(blocked.stderr, /数据库、来源或证据对账失败/)
  assert.deepEqual((await audit()).rows, [{ ...originalAudit[0], outcome: 'adopted' }])
  await writeFile(stagedPath, '晴天\n')
  await chmod(stagedPath, 0o400)
  const activation = activate()
  assert.equal(activation.status, 0, activation.stderr)
  assert.equal(JSON.parse(activation.stdout).backup_audit_id, originalAudit[0].backup)
  assert.deepEqual((await audit()).rows, ['adopted', 'activated'].map(outcome => ({ ...originalAudit[0], outcome })))
  assert.deepEqual(JSON.parse(execute('eval', 'export-decision', 'weather-release').stdout), decision)
  const artifacts = await evaluationRunArtifacts(data, dbFile, run)
  const evidence = artifacts.find(item => item.path.endsWith('/observation.txt'))
  assert.equal((await readEvaluationArtifact(data, evidence)).toString('utf8'), '晴天\n')
  const path = join(data, '.local', 'artifacts', evidence.rel_path)
  await writeFile(path, '雨天\n', { flag: 'w' }).catch(async error => {
    if (error.code !== 'EACCES') throw error
    await import('node:fs/promises').then(fs => fs.chmod(path, 0o600))
    await writeFile(path, '雨天\n')
  })
  await assert.rejects(readEvaluationArtifact(data, evidence), /SHA256/)
  assert.equal(reconcile().status, 1)
  await writeFile(path, '晴天\n')
  const staging = join(data, '.local', 'evaluation-staging', next)
  await writeRun(staging, next)
  assert.equal((await saveSealedEvaluation(data, dbFile, staging, next)).status, 'sealed')
  assert.equal((await saveSealedEvaluation(data, dbFile, staging, next)).status, 'unchanged')
  assert.equal(reconcile().status, 0)
  await symlink(join(program, 'platform/store'), join(installed, 'platform/store'))
  await symlink(join(program, 'runtime'), join(installed, 'runtime'))
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
  const python = (...args) => spawnSync('/usr/bin/python3.10', [join(program, 'runtime/adapters/dsh-container/run_record.py'),
    '--repo', data, ...args], { cwd: data, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 })
  const previous = process.env.HEP_ROOT
  process.env.HEP_ROOT = installed
  t.after(() => { if (previous === undefined) delete process.env.HEP_ROOT; else process.env.HEP_ROOT = previous })
  const { createRunDownloadHandler, listRunFiles, readRunReport } = await import('../src/agents/run-files.ts')
  await writeFile(join(directory, 'report.md'), '旧目录的数据已变化')
  assert.match((await readRunReport(data, run)).content, /天气样例/)
  assert.equal((await listRunFiles(data, run)).sealed, true)
  const archive = await createRunDownloadHandler(data)(new Request('http://127.0.0.1/?kind=archive&run_id=' + run))
  assert.equal(archive.status, 200)
  assert.equal((await archive.arrayBuffer()).byteLength > 200, true)
  await writeFile(join(directory, 'report.md'), '# 天气样例\n\n晴天。\n')
  const detail = python('show', '--run', run)
  assert.equal(detail.status, 0, detail.stderr)
  assert.equal(JSON.parse(detail.stdout).manifest.run_id, run)
  const overview = python('overview')
  assert.equal(overview.status, 0, overview.stderr)
  assert.ok(JSON.parse(overview.stdout).agents[0].experiments[0].runs.some(item => item.run_id === run))
  const pending = 'run-20000000-0000-4000-8000-000000000004'
  const unrecorded = 'run-20000000-0000-4000-8000-000000000005'
  for (const [id, status] of [[pending, 'running'], [unrecorded, 'cancelled']]) {
    const directory = join(data, '.local/evaluation-staging', id)
    const manifest = { ...await writeRun(directory, id), status, created_at: '2026-11-23T00:00:00Z' }
    await writeFile(join(directory, 'run.yaml'), Object.entries(manifest).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n') + '\n')
  }
  const recent = await recentRuns(data, ['weather-fixture'], new AbortController().signal)
  assert.deepEqual(recent.map(item => [item.id, item.experiment_id, item.status, item.effective_verdict]),
    [[pending, source, 'running', null], [run, source, 'completed', 'passed'], [next, source, 'completed', 'passed']])
  assert.deepEqual((await recentEvaluationRuns(data, appFile, ['weather-fixture'], 1)).map(item => item.id), [run])
  assert.deepEqual(await recentEvaluationRuns(data, appFile, ['unrelated-agent'], 8), [])
  for (const id of [pending, unrecorded]) await rm(join(data, '.local/evaluation-staging', id), { recursive: true })
  const third = 'run-10000000-0000-4000-8000-000000000003'
  await writeRun(join(data, '.local', 'evaluation-staging', third), third)
  const saved = python('finalize', '--run', third, '--status', 'completed')
  assert.equal(saved.status, 0, saved.stderr)
  assert.equal((await listRunFiles(data, third)).sealed, true)
  assert.deepEqual((await evaluationInventory(data, dbFile)).map(item => item.id), [run, next, third])
  const recorded = record()
  assert.equal(recorded.status, 0, recorded.stderr)
  assert.deepEqual(JSON.parse(recorded.stdout), { status: 'recorded', decision_id: currentDecision.decision_id, run_ids: [next] })
  assert.equal(JSON.parse(record().stdout).status, 'unchanged')
  assert.deepEqual(JSON.parse(execute('eval', 'export-decision', currentDecision.decision_id).stdout), currentDecision)
  await assert.rejects(readFile(join(data, 'evolution/decisions/weather-follow-up.json')), { code: 'ENOENT' })
  await writeFile(input, JSON.stringify({ ...currentDecision, conclusion: { verdict: 'failed' } }))
  assert.match(record().stderr, /已登记且内容不同/)
  const other = isolatedWorkspace(t, 'hep-evaluation-other-')
  const foreignRun = 'run-10000000-0000-4000-8000-000000000004'
  await writeRun(join(other.data, 'evolution/runs', foreignRun), foreignRun)
  const otherPlan = call(['data', 'migrate-domain', 'evaluation', '--dry-run'], other.data, other.env)
  assert.equal(otherPlan.status, 0, otherPlan.stderr)
  await predecessorReceipts(other.data, other.program)
  const foreignBackup = archiveFor(other.data, other.env, join(other.program, 'other-review.dump'))
  const otherMigrate = archive => call(['data', 'migrate-domain', 'evaluation', '--apply', '--source-digest', JSON.parse(otherPlan.stdout).source_digest,
    '--root', other.program, '--backup-file', archive, '--url-file', appFile], other.data, other.env)
  assert.match(otherMigrate(backup.archive).stderr, /没有本工作区对应的成功备份/)
  const otherImport = otherMigrate(foreignBackup.archive)
  assert.equal(otherImport.status, 0, otherImport.stderr)
  await writeFile(input, JSON.stringify({ ...currentDecision, decision_id: 'not-recorded', run_ids: [foreignRun] }))
  assert.match(record().stderr, /未封存或不属于当前工作区/)
  assert.equal(execute('eval', 'export-decision', 'not-recorded').status, 1)
  await mkdir(join(data, 'mcp'))
  await writeFile(join(data, 'mcp/manager.json'), '{}')
  await writeFile(join(data, 'mcp/validate_catalog.py'), 'print(\'{"compositions":[],"registered_count":0,"published_count":0,"draft_count":0,"unregistered_count":0}\')\n')
  const doctor = () => spawnSync(process.execPath, [join(program, 'platform/hep.mts'), 'data', 'doctor', '--data-root', data, '--json'],
    { cwd: data, env: { ...process.env, ...env, HEP_PYTHON: '/usr/bin/python3.10' }, encoding: 'utf8', timeout: 20000 })
  const healthy = doctor()
  assert.equal(healthy.status, 0, healthy.stderr || healthy.stdout)
  assert.equal(JSON.parse(healthy.stdout).value.evaluation.active, true)
  const changed = await sql`update hep.decisions set conclusion = '{"conclusion":"synthetic mismatch"}'::jsonb
    where decision_key = ${decision.decision_id} and workspace_id = (select workspace_id from hep.runs where id = ${row.id})`.execute(db)
  assert.equal(changed.numAffectedRows, 1n)
  assert.match(reconcile().stdout, /Decision 结论、导出提交或 Run 关联不符/)
  await sql`update hep.decisions set conclusion = ${JSON.stringify(decision)}::jsonb
    where decision_key = ${decision.decision_id} and workspace_id = (select workspace_id from hep.runs where id = ${row.id})`.execute(db)
  assert.equal(reconcile().status, 0)
  const legacy = join(data, 'evolution'), archived = join(data, '.local', 'archived-evaluation')
  await mkdir(archived)
  await rename(join(legacy, 'runs'), join(archived, 'runs'))
  assert.equal(reconcile().status, 1, '只归档其中一种旧输入时继续检查原始迁移摘要')
  await rename(join(legacy, 'decisions'), join(archived, 'decisions'))
  const afterArchive = reconcile()
  assert.equal(afterArchive.status, 0, afterArchive.stderr || afterArchive.stdout)
  const stored = JSON.parse(afterArchive.stdout)
  assert.equal(stored.legacy_source, 'absent')
  assert.deepEqual([stored.runs, stored.decisions, stored.artifacts], [3, 2, 18])
  const replay = activate()
  assert.equal(replay.status, 0, replay.stderr)
  assert.equal(JSON.parse(replay.stdout).legacy_source, 'absent')
  assert.deepEqual((await audit()).rows, ['adopted', 'activated'].map(outcome => ({ ...originalAudit[0], outcome })))
  const archivedDoctor = doctor()
  assert.equal(archivedDoctor.status, 0, archivedDoctor.stderr || archivedDoctor.stdout)
  assert.equal(JSON.parse(archivedDoctor.stdout).value.evaluation.legacy_source, 'absent')
  assert.match((await readRunReport(data, run)).content, /天气样例/)
  assert.deepEqual(JSON.parse(execute('eval', 'export-decision', 'weather-release').stdout), decision)

  await writeFile(path, '雨天\n')
  assert.match(reconcile().stdout, /评测证据文件 SHA256 不符/)
  assert.equal(doctor().status, 1)
  await writeFile(path, '晴天\n')
  await sql`delete from hep.run_case_artifacts where run_id = ${row.id}`.execute(db)
  assert.match(reconcile().stdout, /Case 证据索引关联不符/)
  await sql`insert into hep.run_case_artifacts (run_id, case_id, attempt, artifact_id)
    values (${row.id}, ${link.case_id}, ${link.attempt}, ${link.artifact_id})`.execute(db)
  await sql`delete from hep.decision_runs where decision_id = (select id from hep.decisions
    where decision_key = ${decision.decision_id} and workspace_id = (select workspace_id from hep.runs where id = ${row.id}))`.execute(db)
  assert.match(reconcile().stdout, /Decision 结论、导出提交或 Run 关联不符/)
  await sql`insert into hep.decision_runs (decision_id, run_id) select id, ${row.id} from hep.decisions
    where decision_key = ${decision.decision_id} and workspace_id = (select workspace_id from hep.runs where id = ${row.id})`.execute(db)
  assert.equal(reconcile().status, 0)
  await rename(join(archived, 'runs'), join(legacy, 'runs'))
  await rename(join(archived, 'decisions'), join(legacy, 'decisions'))
  const unavailable = join(installed, '.closed.url')
  await writeFile(unavailable, 'postgresql://fixture:fixture@127.0.0.1:1/postgres\n', { mode: 0o600 })
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + unavailable] })
  await assert.rejects(readRunReport(data, run))
  assert.equal(python('show', '--run', run).status, 1)
  assert.equal(record().status, 1)
  await assert.rejects(readFile(join(data, 'evolution/decisions/not-recorded.json')), { code: 'ENOENT' })
  assert.equal(JSON.parse(doctor().stdout).error.code, 'postgres_unavailable')
})
