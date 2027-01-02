import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { isolatedWorkspace, overrideProgramRoot } from '../../../../../../tests/support/testkit.mts'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { evaluationRunArtifacts, readEvaluationArtifact } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-artifacts'
import { reconcileEvaluation, saveSealedEvaluation } from '@harness-engineering-platform/hep-evaluation/postgres-maintenance'
import { evaluationInventory, recentEvaluationRuns } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-runs'
import { saveSealedEvaluation as sealEvaluation } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-sealing'
import { readEvaluationRun } from '@harness-engineering-platform/hep-evaluation/evaluation-files'
import { setEnvironment } from '../../../../../host/hep-context/contracts/environment.ts'
import { compareRunViews, createRunDownloadHandler, listRunFiles, readCaseEvidence, readRunIndex, readRunReport, readRunSummary,
  readRunView, recentRuns } from '../../../../../host/hep-evaluation/src/runs.ts'
import { workspaceIdentity } from '../../../../../host/hep-context/contracts/workspace.ts'

const { sql } = createRequire(new URL('../package.json', import.meta.url))('kysely')
const program = fileURLToPath(new URL('../../../../../../', import.meta.url))
const run = 'run-10000000-0000-4000-8000-000000000001'
const next = 'run-10000000-0000-4000-8000-000000000002'
const source = 'business:weather-fixture'
const sha = value => createHash('sha256').update(value).digest('hex')
const blockLegacyEvaluation = `import { registerHooks } from 'node:module'
  registerHooks({ load(url, context, next) {
    if (url.endsWith('/packages/tooling/hep-deploy/platform-support/store/evaluation.mts') || url.endsWith('/packages/tooling/hep-deploy/platform-support/store/evaluation-source.mts')) {
      throw Error('当前评测入口加载了旧模块 ' + url)
    }
    return next(url, context)
  } })`
const currentEvaluationNodeOptions = [process.env.NODE_OPTIONS, '--import=data:text/javascript,' + encodeURIComponent(blockLegacyEvaluation)]
  .filter(Boolean).join(' ')
const loadProgramSources = `import { registerProgramPluginSources } from ${JSON.stringify(new URL('../../../../../../tests/support/program-plugin-sources.mjs', import.meta.url).href)}
  registerProgramPluginSources(new URL(${JSON.stringify(new URL('../../../../../../', import.meta.url).href)}))`
const sourceEvaluationNodeOptions = currentEvaluationNodeOptions + ' --import=data:text/javascript,' + encodeURIComponent(loadProgramSources)

const ownerPackage = 'packages/host/hep-persistence-postgres'
async function installEvaluationOwner(root) {
  const installed = join(root, ownerPackage), source = join(program, ownerPackage)
  await mkdir(installed, { recursive: true })
  await cp(join(source, 'contracts'), join(installed, 'contracts'), { recursive: true })
  await cp(join(source, 'resources'), join(installed, 'resources'), { recursive: true })
  await copyFile(join(source, 'package.json'), join(installed, 'package.json'))
  await symlink(join(source, 'node_modules'), join(installed, 'node_modules'), 'dir')
  return name => import(pathToFileURL(join(installed, `contracts/evaluation-${name}.ts`)).href)
}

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
  return spawnSync(join(program, 'packages/tooling/hep-deploy/platform-support/hep'), [...args, '--data-root', data, '--json'], {
    cwd: program, env: { ...process.env, ...env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program }, encoding: 'utf8', timeout: 20000,
  })
}

test('旧 Run 目录保持原样，评测对账使用 PostgreSQL', async t => {
  const { data, env } = isolatedWorkspace(t, 'hep-evaluation-retired-')
  const directory = join(data, 'evolution/runs', run)
  await writeRun(directory, run)
  const before = await readFile(join(directory, 'report.md'))
  const removed = call(['data', 'migrate-domain', 'evaluation', '--apply'], data,
    { ...env, NODE_OPTIONS: currentEvaluationNodeOptions })
  assert.notEqual(removed.status, 0)
  assert.deepEqual(await readFile(join(directory, 'report.md')), before)
  await assert.rejects(readFile(join(data, '.hep/state', 'artifacts')), { code: 'ENOENT' })
})

test('最近 Run 在 PostgreSQL 权威启用且连接文件缺失时不回退旧记录', async t => {
  const { data, program: installed } = isolatedWorkspace(t, 'hep-recent-runs-pg-required-')
  await writeRun(join(data, 'evolution/runs', run), run)
  await installEvaluationOwner(installed)
  await symlink(join(program, 'runtime'), join(installed, 'runtime'))
  t.after(overrideProgramRoot(installed))
  const read = () => recentRuns(data, ['weather-fixture'], new AbortController().signal)
  assert.deepEqual((await read()).map(item => item.id), [run])
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + join(installed, 'missing-url'), 'HEP_EVALUATION_PG_ENABLED=true'] })
  await assert.rejects(read, /数据库凭据须为权限 0600 的 PostgreSQL 连接文件/)
})

const dbFile = process.env.HEP_TEST_EVALUATION_POSTGRES_FILE
const appFile = process.env.HEP_TEST_EVALUATION_APPLICATION_FILE ?? dbFile
const pgImage = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'

test('实际 Node 封存入口按同一工作区归属、暂存复核和原子回执恢复', { skip: !dbFile }, async t => {
  const { root, data, program: installed, env } = isolatedWorkspace(t, 'hep-eval-seal-pg-')
  await mkdir(join(installed, 'packages/tooling/hep-deploy/platform-support/plugin'), { recursive: true })
  await symlink(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(installed, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
  const workspace = workspaceIdentity(data)
  const db = createStore(readDatabaseUrl(dbFile))
  t.after(() => db.destroy())
  await sql`insert into hep.workspaces(id, root, host) values (${workspace.id}, ${data}, ${hostname()})`.execute(db)
  await sql`insert into hep.domain_imports(workspace_id, domain, source_digest, row_count, activated_at)
    values (${workspace.id}, 'evaluation', ${'0'.repeat(64)}, 0, now())`.execute(db)

  const staging = join(data, '.hep/state/evaluation-staging', run)
  await writeRun(staging, run)
  const observation = 'evidence/WEATHER-01/observation.txt'
  const evidence = join(staging, observation), original = await readFile(evidence)
  const foreign = join(root, 'foreign'), foreignStaging = join(foreign, '.hep/state/evaluation-staging', run)
  await writeRun(foreignStaging, run)
  await writeFile(join(foreign, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace.id }))
  await assert.rejects(sealEvaluation(data, appFile, foreignStaging, run, readEvaluationRun), /只允许提交本工作区/)

  const cli = join(program, 'apps/cli/evaluation-io.mts')
  const invoke = dataRoot => new Promise(resolve => {
    execFile(process.execPath, [cli, 'seal', '--data-root', dataRoot, '--run', run],
      { env: { ...process.env, ...env, NODE_OPTIONS: currentEvaluationNodeOptions }, timeout: 15_000 },
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }))
  })
  const refused = await invoke(foreign)
  assert.equal(refused.status, 1)
  assert.equal(refused.stdout, '')
  assert.match(refused.stderr, /归属不一致/)
  await assert.rejects(readFile(join(foreign, '.hep/state/artifacts')), { code: 'ENOENT' })

  let read = 0
  await assert.rejects(sealEvaluation(data, appFile, staging, run, (path, id) => {
    if (++read === 2) writeFileSync(evidence, '合成证据已变化\n')
    return readEvaluationRun(path, id)
  }), /封存后暂存文件发生变化，事务已撤销/)
  assert.equal(read, 2)
  assert.deepEqual(await evaluationInventory(data, appFile), [])
  const stored = join(data, '.hep/state/artifacts/evaluation', workspace.id, sha(original))
  assert.deepEqual(await readFile(stored), original)
  await writeFile(evidence, original)

  const attempts = await Promise.all([invoke(data), invoke(data)])
  for (const result of attempts) assert.equal(result.status, 0, result.stderr)
  const receipts = attempts.map(result => JSON.parse(result.stdout))
  assert.ok(receipts.every(result => result.run_id === run))
  assert.deepEqual(receipts.map(result => result.status).sort(), ['sealed', 'unchanged'])
  const rows = await evaluationRunArtifacts(data, appFile, run)
  const archived = rows.find(item => item.path === observation)
  assert.deepEqual(await readEvaluationArtifact(data, archived), original)
  await writeFile(evidence, '重复提交的证据已变化\n')
  const conflict = await invoke(data)
  assert.equal(conflict.status, 1)
  assert.equal(conflict.stdout, '')
  assert.match(conflict.stderr, /已封存且内容不同/)
  assert.deepEqual(await readEvaluationArtifact(data, archived), original)
})

test('归档只从选定程序读取，当前归档缺件、缺声明或位于异根时拒绝', async t => {
  const { root, data } = isolatedWorkspace(t, 'hep-eval-archive-owner-')
  const { archivedEvaluationArtifacts } = await import('../../../../../host/hep-evaluation/src/run-owner.ts')
  const file = 'report.md'
  const layouts = ['legacy', 'recent-only', 'missing-archive', 'undeclared-archive', 'foreign-archive', 'current',
    'current-missing-registration', 'current-missing-archive']
  for (const layout of layouts) {
    const program = join(root, layout)
    const old = join(program, 'packages/tooling/hep-deploy/platform-support/store'), current = join(program, 'packages/host/hep-persistence-postgres')
    const credential = join(program, 'fixture.url')
    const registration = `export const evaluationDatabase = root => root === ${JSON.stringify(program)} ? ${JSON.stringify(credential)} : undefined
      export const evaluationStaging = data => data + '/staging'`
    await mkdir(old, { recursive: true })
    await writeFile(join(old, 'evaluation-registration.mts'), registration)
    await writeFile(join(old, 'evaluation.mts'), `export async function evaluationRunArtifacts(root, credential, id) {
      if (root !== ${JSON.stringify(data)} || credential !== ${JSON.stringify(credential)} || id !== ${JSON.stringify(run)}) throw Error('unexpected archive scope')
      return [{ path: ${JSON.stringify(file)} }]
    }
    export const readEvaluationArtifact = async () => Buffer.from(${JSON.stringify(layout)})`)
    if (layout.startsWith('current-missing')) {
      const context = join(program, 'packages/host/hep-context/contracts')
      await mkdir(context, { recursive: true })
      await writeFile(join(context, 'program-io.ts'), 'export {}')
    }
    if (layout !== 'legacy' && layout !== 'current-missing-registration') {
      await mkdir(join(current, 'contracts'), { recursive: true })
      const exports = { './evaluation-registration': './contracts/evaluation-registration.ts',
        './evaluation-runs': './contracts/evaluation-runs.ts',
        ...(['missing-archive', 'foreign-archive', 'current'].includes(layout)
          ? { './evaluation-artifacts': './contracts/evaluation-artifacts.ts' } : {}) }
      await writeFile(join(current, 'package.json'), JSON.stringify({ type: 'module', exports }))
      await writeFile(join(current, 'contracts/evaluation-registration.ts'), registration)
      const archive = join(current, 'contracts/evaluation-artifacts.ts')
      const contents = await readFile(join(old, 'evaluation.mts'), 'utf8')
      if (layout === 'undeclared-archive' || layout === 'current') await writeFile(archive, contents)
      if (layout === 'current') await writeFile(join(old, 'evaluation.mts'), "throw Error('当前归档不应读取旧入口')")
      if (layout === 'foreign-archive') {
        const outside = join(root, 'other-program-archive.ts')
        await writeFile(outside, contents)
        await symlink(outside, archive)
      }
    }
    const restore = overrideProgramRoot(program)
    try {
      if (['missing-archive', 'undeclared-archive', 'foreign-archive', 'current-missing-archive'].includes(layout)) {
        await assert.rejects(archivedEvaluationArtifacts(data, run), /evaluation-artifacts/,
          `应当拒绝归档布局 ${layout}`)
      } else if (layout === 'current-missing-registration') {
        await assert.rejects(archivedEvaluationArtifacts(data, run), /evaluation-registration/)
      } else {
        const result = await archivedEvaluationArtifacts(data, run)
        assert.deepEqual(result.paths, [file])
        assert.equal((await result.read(file)).toString(), layout)
        assert.equal(await result.read('unknown.md'), undefined)
      }
    } finally { restore() }
  }
})

test('评测原生读取同一归档与未封存暂存，忽略旧目录及未提交终态', { skip: !dbFile }, async t => {
  const { root, data, program: installed } = isolatedWorkspace(t, 'hep-eval-read-pg-')
  t.after(overrideProgramRoot(installed))
  const importInstalled = await installEvaluationOwner(installed)
  setEnvironment({ root: installed, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
  const workspace = workspaceIdentity(data)
  const db = createStore(readDatabaseUrl(dbFile))
  t.after(() => db.destroy())
  // 为这个隔离工作区登记评测域。
  await sql`insert into hep.workspaces(id, root, host) values (${workspace.id}, ${data}, ${hostname()})`.execute(db)
  const { evaluationRunOwner } = await import('../../../../../host/hep-evaluation/src/run-owner.ts')
  const owner = await evaluationRunOwner()
  assert.equal(owner.program, installed)
  const reads = await owner.loadRuns()
  const legacy = await import('../../store/evaluation.mts')
  assert.equal(reads.recentEvaluationRuns, (await importInstalled('runs')).recentEvaluationRuns)
  assert.equal(legacy.recentEvaluationRuns, recentEvaluationRuns)
  assert.equal(legacy.evaluationInventory, evaluationInventory)
  await assert.rejects(reads.recentEvaluationRuns(data, appFile, ['weather-fixture'], 1), /尚未完成迁移和对账/)
  await sql`insert into hep.domain_imports(workspace_id, domain, source_digest, row_count, activated_at)
    values (${workspace.id}, 'evaluation', ${'0'.repeat(64)}, 0, now())`.execute(db)
  const foreign = join(root, 'foreign')
  await mkdir(foreign)
  await writeFile(join(foreign, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace.id }))
  await assert.rejects(reads.evaluationInventory(foreign, appFile), /归属不一致/)
  const staged = id => join(data, '.hep/state/evaluation-staging', id)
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
  assert.deepEqual((await reads.recentEvaluationRuns(data, appFile, ['weather-fixture'], 1)).map(item => item.id), [run])
  assert.deepEqual((await reads.evaluationInventory(data, appFile)).map(item => item.id), [run])

  const archiveProgram = join(root, 'current-archive')
  const importArchive = await installEvaluationOwner(archiveProgram)
  setEnvironment({ root: archiveProgram, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_EVALUATION_PG_ENABLED=true'] })
  const restoreProgram = overrideProgramRoot(archiveProgram)
  try {
    const { archivedEvaluationArtifacts } = await import('../../../../../host/hep-evaluation/src/run-owner.ts')
    const { openRunFiles, listRunIndexFiles } = await import('../../../../../host/hep-evaluation/src/run-files.ts')
    const api = await (await evaluationRunOwner()).loadArtifacts()
    const selected = await importArchive('artifacts')
    assert.equal(api.evaluationRunArtifacts, selected.evaluationRunArtifacts)
    assert.equal(api.readEvaluationArtifact, selected.readEvaluationArtifact)
    await assert.rejects(api.evaluationRunArtifacts(foreign, appFile, run), /归属不一致/)
    const trace = 'evidence/' + caseId + '/trace.jsonl'
    const rows = await api.evaluationRunArtifacts(data, appFile, run)
    const row = rows.find(item => item.path === trace)
    const archive = await archivedEvaluationArtifacts(data, run)
    const reader = await openRunFiles(data, run)
    assert.deepEqual((await listRunIndexFiles(data)).map(item => item.id), [run])
    assert.equal((await reader.firstLine(trace)).toString(), '{"event":{"createdAt":1000}}')
    assert.equal((await api.sampleEvaluationArtifact(data, row)).length, 8192)
    await assert.rejects(api.readEvaluationArtifact(data, row, Number(row.bytes) - 1), /超出读取上限/)
    await assert.rejects(api.readEvaluationArtifact(data, { ...row, rel_path: 'other-artifact' }), /登记路径无效/)
    await assert.rejects(archive.read(trace, AbortSignal.abort()), { name: 'AbortError' })
    const content = await archive.read(trace)
    const stored = join(data, '.hep/state/artifacts', row.rel_path)
    await chmod(stored, 0o600)
    try {
      const changed = Buffer.from(content)
      changed[changed.length - 1] = 121
      await writeFile(stored, changed)
      await assert.rejects(reader.firstLine(trace), /SHA256/)
    } finally {
      await writeFile(stored, content)
      await chmod(stored, 0o400)
    }
  } finally { restoreProgram() }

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
  const decision = { decision_id: 'fixture-decision', run_ids: [run, next], conclusion: '已复核引用的两个 Run' }
  const declaration = join(root, 'decision.json')
  await writeFile(declaration, JSON.stringify(decision))
  const recorded = call(['eval', 'record-decision', declaration, '--root', installed], data, {})
  assert.equal(recorded.status, 0, recorded.stderr)
  const exported = call(['eval', 'export-decision', decision.decision_id, '--url-file', appFile], data, {})
  assert.equal(exported.status, 0, exported.stderr)
  assert.deepEqual(JSON.parse(exported.stdout), decision)
  const pair = await compareRunViews(data, run, next)
  assert.deepEqual([pair.left_run, pair.right_run], [run, next])
  assert.equal(pair.cases[0].frozen_contract_same, true)
  await assert.rejects(readRunView(data, hidden), error => error.code === 'run_read_failed')
  const reconciliation = await reconcileEvaluation(data, appFile)
  assert.equal(reconciliation.active, true)
  assert.equal(reconciliation.runs, 2)
  assert.equal(reconciliation.decisions, 1)
  assert.deepEqual(reconciliation.issues, [])
  // 即使归档登记损坏，同 ID 暂存仍不能重新取得权威。
  await writeFile(join(archived, 'run.yaml'), 'run_id: ' + run + '\nstatus: running\nsource_id: ' + source + '\nagent_id: weather-fixture\n')
  await sql`delete from hep.evaluation_run_files where run_id = ${workspace.id + ':' + run}`.execute(db)
  const damaged = await readRunIndex(data, 'weather-fixture')
  assert.deepEqual(damaged.experiments[0].runs.map(row => row.run_id), [next])
  assert.deepEqual(damaged.errors.map(row => row.run_id), [run])
  await assert.rejects(evidence(run), /已封存 Run 缺少证据登记/)
  assert.equal((await reconcileEvaluation(data, appFile)).issues[0].path, 'evolution/runs/' + run)
})
