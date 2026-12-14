import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../lib/index.js'

test('评测包公开用例处理和 Run 读取制品', async () => {
  const assets = await import('@harness-engineering-platform/hep-assets/evaluation-document')
  const contract = await import('@harness-engineering-platform/hep-evaluation/contract')
  const frozenInput = await import('@harness-engineering-platform/hep-evaluation/frozen-input')
  const evaluation = await import('@harness-engineering-platform/hep-evaluation/evaluation')
  const runs = await import('@harness-engineering-platform/hep-evaluation/runs')
  assert.equal(contract.EvaluationContractError, assets.EvaluationContractError)
  assert.equal(contract.parseEvaluationDocument, assets.parseEvaluationDocument)
  const empty = { case_ids: [], catalog: [], cases: {} }
  assert.throws(() => contract.selectEvaluationCaseIds(empty, { mode: 'fast' }), assets.EvaluationContractError)
  assert.throws(() => frozenInput.selectEvaluationCases(empty, 'fast'), assets.EvaluationContractError)
  assert.equal(typeof evaluation.createEvaluationAgentsHandler, 'function')
  assert.equal(typeof runs.readRunEvidenceFile, 'function')
  assert.equal(plugin.recentRuns, runs.recentRuns)
})

test('evaluation 装载、权限边界及卸载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-evaluation-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })
  ctx.provide('platformWeb', { notify() {}, register() {} })
  ctx.provide('platformPersistence', { evaluation: {} })
  ctx.provide('connection', { fetch: { register() {} } })
  for (const token of ['webServer', 'sessionController', 'settingsController', 'credentials', 'llm']) ctx.provide(token, {})
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformEvaluation')
  assert.ok(service)
  const response = await service.feedbackCases('case/write', {}, signal, undefined)
  assert.equal(response.ok, false)
  assert.equal(response.error.code, 'forbidden')
  await fiber.dispose()
  assert.equal(ctx.get('platformEvaluation'), undefined)
})

test('原生评测使用所属包执行用例预览、持久化并读取已登记 Run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-evaluation-owner-'))
  const id = 'zz-test-evaluation-owner', source = `business:${id}`
  const repository = join(root, 'business-agents'), agent = join(repository, 'agents', id)
  const file = join(agent, 'evaluation.md')
  const original = '# 业务评测\n\n## 基础\n\n#### U-CASE-001 原用例\n\n**用户输入**\n\n> ping\n\n**预期**\n\n返回 pong。\n'
  const previous = process.env.HARNESS_BUSINESS_AGENTS_ROOT, previousProgram = process.env.HEP_ROOT
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = repository
  process.env.HEP_ROOT = root
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    if (previous === undefined) delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
    else process.env.HARNESS_BUSINESS_AGENTS_ROOT = previous
    if (previousProgram === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = previousProgram
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(agent, { recursive: true })
  await writeFile(join(repository, 'manifest.yaml'), `agents:\n- {agent_id: ${id}, path: agents/${id}, status: active}\n`)
  await writeFile(join(agent, 'harness.yaml'), `agent: {id: ${id}}\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: ${id}\n  profile_patch: dsh/managed/web.patch.yml\n`)
  await writeFile(file, original)
  execFileSync('git', ['init', '--quiet'], { cwd: repository })
  execFileSync('git', ['add', '.'], { cwd: repository })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', '初始评测资产'], { cwd: repository })
  const routes = new Map()
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })
  ctx.provide('platformWeb', { notify() {}, register(host, domain, request) {
    host.effect(() => {
      routes.set(domain, request)
      return () => routes.delete(domain)
    })
  } })
  ctx.provide('platformPersistence', { evaluation: {} })
  ctx.provide('connection', { fetch: { register() {} } })
  for (const token of ['webServer', 'sessionController', 'settingsController', 'credentials', 'llm']) ctx.provide(token, {})
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformEvaluation')
  const request = routes.get('evaluation')
  const signal = AbortSignal.timeout(10_000)
  const owner = { principal: { kind: 'owner' } }
  const listed = await request('cases/list', { agent_id: id }, signal, owner)
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.deepEqual(listed.value.cases.map(item => item.id), ['U-CASE-001'])
  const evaluationView = ctx.get('platformAssetEvaluationView')
  assert.deepEqual((await evaluationView(id, signal, source)).cases.map(item => item.id), ['U-CASE-001'])
  const draft = { experiment_id: source, expected_sha256: listed.value.sha256, case_id: 'U-CASE-002', scene: '基础', title: '第二项',
    inputs: ['核对示例状态'], expected_behavior: '返回示例状态。', fast: true }
  const preview = await request('cases/create-preview', draft, signal, owner)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.equal(preview.value.written, false)
  assert.equal(await readFile(file, 'utf8'), original)
  const saved = await request('cases/create', draft, signal, owner)
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(saved.value.written, true)
  assert.equal((await request('cases/create', draft, signal, owner)).error.code, 'conflict')
  const runId = 'run-11111111-1111-4111-8111-111111111111', run = join(root, 'evolution/runs', runId)
  await mkdir(run, { recursive: true })
  await writeFile(join(run, 'run.yaml'), `run_id: ${runId}\nagent_id: ${id}\nsource_id: ${source}\nexperiment_id: ${source}\nstatus: completed\n`)
  await writeFile(join(run, 'report.md'), '隔离 Run 报告。\n')
  const report = await request('runs/report', { run_id: runId }, signal, owner)
  assert.equal(report.ok, true, JSON.stringify(report))
  assert.equal(report.value.content, '隔离 Run 报告。\n')
  await fiber.dispose()
  assert.equal(routes.has('evaluation'), false)
  assert.equal(ctx.get('platformAssetEvaluationView'), undefined)
  assert.equal((await service.request('cases/list', { agent_id: id }, signal, owner)).error.code, 'aborted')
})
