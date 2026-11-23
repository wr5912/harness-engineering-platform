import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isolatedWorkspace } from '../../testkit/index.mts'
import { createStore, readDatabaseUrl } from '../../store/store.mts'
import { evaluationInventory, evaluationRunArtifacts, readEvaluationArtifact, saveSealedEvaluation } from '../../store/evaluation.mts'
import { setEnvironment } from '../../env/config.mts'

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

const dbFile = process.env.HEP_TEST_EVALUATION_POSTGRES_FILE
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
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + dbFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
  const execute = (...args) => call([...args, '--url-file', dbFile], data, env)
  const plan = JSON.parse(execute('data', 'migrate-domain', 'evaluation', '--dry-run').stdout)
  const apply = () => execute('data', 'migrate-domain', 'evaluation', '--apply', '--source-digest', plan.source_digest)
  const first = apply()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).status, 'imported')
  assert.equal(JSON.parse(apply().stdout).status, 'unchanged')
  assert.match(record().stderr, /尚未完成迁移和对账/)
  const reconcile = () => execute('data', 'reconcile', 'evaluation')
  const db = createStore(readDatabaseUrl(dbFile))
  t.after(() => db.destroy())
  const row = (await sql`select id from hep.runs where run_key = ${run}`.execute(db)).rows[0]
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
  const activate = () => execute('data', 'migrate-domain', 'evaluation', '--activate', '--source-digest', plan.source_digest)
  assert.equal(activate().status, 1)
  await sql`update hep.runs set status = 'completed' where id = ${row.id}`.execute(db)
  assert.equal(reconcile().status, 0)
  const activation = activate()
  assert.equal(activation.status, 0, activation.stderr)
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
  await mkdir(join(installed, 'platform/plugin'), { recursive: true })
  await symlink(join(program, 'platform/plugin/node_modules'), join(installed, 'platform/plugin/node_modules'))
  await symlink(join(program, 'platform/store'), join(installed, 'platform/store'))
  await symlink(join(program, 'runtime'), join(installed, 'runtime'))
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + dbFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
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
  const otherImport = call(['data', 'migrate-domain', 'evaluation', '--apply', '--source-digest', JSON.parse(otherPlan.stdout).source_digest,
    '--url-file', dbFile], other.data, other.env)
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
