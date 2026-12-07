import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { sha256File } from '../../deploy/manifest.mts'
import { load as loadYaml } from 'js-yaml'
import { isolateBusinessEnvironment } from './fixtures/business-workspace.mjs'

const repo = new URL('../../../', import.meta.url).pathname
const plugin = new URL('../', import.meta.url).pathname

async function loadServer() {
  const outdir = mkdtempSync(join(tmpdir(), 'agents-build-'))
  test.after(() => rm(outdir, { recursive: true, force: true }))
  const outfile = join(outdir, 'agents-server.mjs')
  await build({
    entryPoints: [join(plugin, 'src/agents/index.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['@deepseek-ai/dsh-client-connection'],
    plugins: [{
      name: 'store-package-origin',
      setup(builder) {
        builder.onLoad({ filter: /platform\/store\/[^/]+\.mts$/ }, ({ path }) => ({
          loader: 'ts', resolveDir: dirname(path), contents: readFileSync(path, 'utf8')
            .replaceAll("new URL('../plugin/package.json', import.meta.url)", JSON.stringify(join(plugin, 'package.json'))),
        }))
      },
    }],
  })
  // platform/env/schema.mts uses the platform package as the require anchor
  // for zod. Keep that anchor stable while the temporary bundle is imported.
  const previousProgramRoot = process.env.HARNESS_PROGRAM_ROOT
  process.env.HARNESS_PROGRAM_ROOT = repo
  try { return await import(`file://${outfile}`) }
  finally {
    if (previousProgramRoot === undefined) delete process.env.HARNESS_PROGRAM_ROOT
    else process.env.HARNESS_PROGRAM_ROOT = previousProgramRoot
  }
}

function run(cwd, command, args) {
  const result = spawnSync(command === 'python3' ? process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || command : command, args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stderr}\n${result.stdout}`)
  return result.stdout.trim()
}

function versionCli(root, action, input = {}) {
  const result = spawnSync(process.execPath, ['--experimental-transform-types', join(plugin, 'src/agents/cli.ts'), action, '--asset-root', root, '--input', '-'], {
    cwd: repo, input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, HARNESS_PROGRAM_ROOT: root, HARNESS_ASSET_ROOT: root },
  })
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
  const response = JSON.parse(result.stdout)
  assert.equal(response.ok, true)
  return response.value
}

function write(file, body) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body)
}

function copyFixtureFile(root, rel) {
  const target = join(root, rel)
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(join(repo, rel), target)
}

isolateBusinessEnvironment(test)
const fixtureRoots = new Set()
test.afterEach(async () => {
  for (const root of fixtureRoots) await rm(root, { recursive: true, force: true })
  fixtureRoots.clear()
})

function fixture({ actualProgram = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agents-fixture-'))
  fixtureRoots.add(root)
  const business = join(root, 'business-agents'), agent = join(business, 'agents/test-agent')
  if (!actualProgram) process.env.HARNESS_PROGRAM_ROOT = root
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = business
  process.env.HOME = join(root, '.fixture-home')
  process.env.XDG_CONFIG_HOME = join(root, '.fixture-config')
  process.env.HARNESS_MANAGER_DSH_HOME = join(root, '.local/platform-home')
  mkdirSync(process.env.HOME, { recursive: true })
  mkdirSync(process.env.HARNESS_MANAGER_DSH_HOME, { recursive: true })
  for (const rel of [
    'runtime/adapters/dsh-container/dsh-eval', 'runtime/adapters/dsh-container/dsh-dev',
    'runtime/adapters/dsh-container/source_contract.py', 'runtime/adapters/dsh-container/version-source.mts',
    'platform/plugin/src/agents/version-source.ts', 'platform/plugin/src/agents/business-source.ts',
    'platform/plugin/src/agents/asset-text.ts', 'platform/plugin/src/agents/asset-syntax.ts',
    'platform/plugin/src/tasks/files.ts', 'platform/plugin/src/redact.ts', 'platform/plugin/src/tasks/llm-key.ts', 'platform/plugin/src/tasks/asset-error.ts',
    'platform/paths.mts', 'platform/paths-cli.mts', 'platform/plugin/src/workspace.ts', 'platform/plugin/src/models/harness-runtime.ts', 'platform/plugin/src/version-id.ts',
    'runtime/adapters/dsh-container/workspace_paths.py', 'runtime/adapters/dsh-container/scenario_analysis.py', 'runtime/adapters/dsh-container/instance_startup.py',
    'runtime/adapters/dsh-container/run_record.py', 'runtime/adapters/dsh-container/evaluation_asset.py',
    'runtime/adapters/dsh-container/mutation-receipt.py',
    'runtime/adapters/dsh-container/mcp-fixture.mts', 'runtime/adapters/dsh-container/instance-assets.mts',
    'runtime/adapters/dsh-container/verification-home-controls/locked-bootstrap.env',
    'runtime/research/evaluation_contract.py', 'runtime/research/validate_experiment.py',
    'runtime/research/validate_repository.py', 'runtime/research/inspect_source.py',
    'runtime/adapters/dsh-container/source.lock.json',
  ]) copyFixtureFile(root, rel)
  symlinkSync(join(plugin, 'node_modules'), join(root, 'platform/plugin/node_modules'), 'dir')
  write(join(root, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: business }] }))
  write(join(root, 'config/sites.json'), JSON.stringify({ assistant: '/assistant/' }))
  write(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: `workspace-${randomUUID()}`, legacyRoots: [] }))
  write(join(business, 'manifest.yaml'), 'schema_version: 1\nagents:\n- {agent_id: test-agent, path: agents/test-agent, status: active}\n')
  write(join(agent, 'harness.yaml'), 'schema_version: "1.0"\nagent: {id: test-agent, name: test}\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: test-agent\n  preset_file: test-agent/preset.yml\n  profile_patch: dsh/managed/test-agent.patch.yml\ncredential_environment_keys: []\n')
  write(join(agent, 'evaluation.md'), '# Evaluation\n\n## 基础\n\n#### U-CASE-001 基础\n**评估档位：** `fast`\n\n**用户输入**\n> ping\n\n**预期**\n返回 pong。\n')
  write(join(agent, 'roles/analyst/AGENTS.md'), '# Analyst\n')
  write(join(agent, 'dsh/workspace/input.txt'), 'workspace\n')
  write(join(agent, 'dsh/workspace/AGENTS.md'), '# 固定测试身份\n')
  copyFileSync(join(root, 'runtime/adapters/dsh-container/verification-home-controls/locked-bootstrap.env'), join(agent, 'dsh/workspace/.env'))
  write(join(agent, 'dsh/managed/test-agent.patch.yml'), '[]\n')
  write(join(agent, 'dsh/presets/test-agent/preset.yml'), 'name: test\ndescription: 固定业务说明\n')
  write(join(agent, 'dsh/presets/test-agent/agent.cordis.yml'), '[]\n')
  write(join(agent, 'RuntimeHOME/session.txt'), 'must not copy\n')
  write(join(agent, 'history/log.txt'), 'must not copy\n')
  for (const directory of [business, root]) {
    write(join(directory, '.gitignore'), 'node_modules/\n__pycache__/\n.local/\n.fixture-home/\n.fixture-config/\nbusiness-agents/\n')
    run(directory, 'git', ['init', '-b', 'main'])
    run(directory, 'git', ['config', 'user.email', 'test@example.invalid'])
    run(directory, 'git', ['config', 'user.name', 'Test'])
    run(directory, 'git', ['config', 'core.hooksPath', '/dev/null'])
    run(directory, 'git', ['config', 'commit.gpgSign', 'false'])
    run(directory, 'git', ['add', '.'])
    run(directory, 'git', ['commit', '-m', 'fixture'])
  }
  const commit = run(business, 'git', ['rev-parse', 'HEAD'])
  return { root, business, agent, commit }
}

function snapshot(root) {
  const files = {}
  function visit(directory) {
    for (const name of readdirSync(directory).sort()) {
      if (['.git', 'node_modules', '__pycache__'].includes(name)) continue
      const file = join(directory, name), path = file.slice(root.length + 1), stat = fs.lstatSync(file)
      if (stat.isSymbolicLink()) files[path] = ['link', readlinkSync(file)]
      else if (stat.isDirectory()) { files[path] = ['directory']; visit(file) }
      else files[path] = [stat.mode & 0o777, createHash('sha256').update(readFileSync(file)).digest('hex')]
    }
  }
  visit(root)
  return files
}

async function assertRetired(endpoints, payload) {
  const { createAgentsHandler } = await loadServer(), fx = fixture()
  const handler = createAgentsHandler(fx.root), before = snapshot(fx.root)
  const statuses = [run(fx.root, 'git', ['status', '--porcelain']), run(fx.business, 'git', ['status', '--porcelain'])]
  for (const endpoint of endpoints) {
    const result = await handler(endpoint, payload, new AbortController().signal)
    assert.equal(result.ok, false, endpoint)
    assert.equal(result.error.code, 'retired', endpoint)
    assert.match(result.error.message, /business-agents.*Git tag/)
    assert.deepEqual(snapshot(fx.root), before, `${endpoint} 不得写入资产或状态`)
  }
  assert.deepEqual([run(fx.root, 'git', ['status', '--porcelain']), run(fx.business, 'git', ['status', '--porcelain'])], statuses)
  return { fx, handler }
}

async function writeFailure(target, execute) {
  const original = fs.renameSync
  let injected = false
  fs.renameSync = (source, destination) => {
    if (destination === target && !injected) { injected = true; throw Object.assign(new Error('fixture write denied'), {code: 'EACCES'}) }
    return original(source, destination)
  }
  syncBuiltinESMExports()
  try { await execute(); assert.equal(injected, true, '必须到达实际文件写入边界') }
  finally { fs.renameSync = original; syncBuiltinESMExports() }
}

async function rpc(handler, endpoint, payload = {}) {
  const result = await handler(endpoint, payload, new AbortController().signal)
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message} ${JSON.stringify(result.error.details ?? {})}`)
  return result.value
}

test('评测 RPC 封闭独立评测选择及私有工作区证据读取', async () => {
  const { createAgentsHandler } = await loadServer(), { root } = fixture()
  const handler = createAgentsHandler(root)
  await assert.rejects(rpc(handler, 'eval/preview', {
    source: 'business:test-agent', independent_evaluation: 'a'.repeat(64),
  }), /forbidden.*专用私有工作区/)
  const path = join(root, 'workspace.json'), descriptor = JSON.parse(readFileSync(path, 'utf8'))
  write(path, JSON.stringify({ ...descriptor, privateEvaluation: { origin_workspace_id: 'workspace-origin' } }))
  for (const endpoint of ['runs/show', 'runs/files', 'runs/evidence', 'datasets/source', 'eval/preview']) {
    await assert.rejects(rpc(handler, endpoint), /forbidden.*证据读取/)
  }
})

// 隔离模型与CLI执行结果，真实写入本次控制器需要核对的Run提交文件。
function evaluationScript(body) {
  return [
    'import json,os,sys,pathlib',
    '_fixture_run=None',
    '_fixture_state="planned"',
    'def _fixture_commit(state,instance_stopped=True):',
    ' global _fixture_state',
    ' _fixture_state=state',
    ' if _fixture_run:',
    '  manifest={"schema_version":"2.0","run_id":_fixture_id,"experiment_id":_fixture_experiment,"agent_id":"test-agent","source_id":_fixture_source,"kind":"research","baseline_ref":"none:first-business-run","evaluation_ref":"agents/test-agent/evaluation.md","status":state,"created_at":"2026-11-04T00:00:00Z"}',
    '  temporary=_fixture_run/".run.yaml.tmp"',
    '  temporary.write_text("".join(key+": "+json.dumps(value)+"\\n" for key,value in manifest.items()))',
    '  temporary.replace(_fixture_run/"run.yaml")',
    '  execution=_fixture_run/"execution.json"',
    '  if execution.exists():',
    '   value=json.loads(execution.read_text());value.update(status=state,instance_stopped=instance_stopped)',
    '   temporary=_fixture_run/".execution.json.tmp";temporary.write_text(json.dumps(value));temporary.replace(execution)',
    'if "--dry-run" not in sys.argv:',
    ' _fixture_id=sys.argv[sys.argv.index("--run-id")+1]',
    ' _fixture_source=sys.argv[sys.argv.index("--source")+1]',
    ' _fixture_experiment=_fixture_source',
    ' _fixture_run=pathlib.Path.cwd()/"evolution/runs"/_fixture_id',
    ' _fixture_run.mkdir(parents=True,exist_ok=False)',
    ' _fixture_cases=[sys.argv[index+1] for index,argument in enumerate(sys.argv) if argument=="--case"] or ["U-CASE-001"]',
    ' _fixture_inputs={"schema_version":"2.0","run_id":_fixture_id,"source_id":_fixture_source,"evaluation_cases":[{"case_id":case,"inputs":["ping"],"expected_behavior":"返回 pong。"} for case in _fixture_cases]}',
    ' for key,flag in [("source_ref","--source-ref"),("evaluation_source","--evaluation-source")]:',
    '  if flag in sys.argv: _fixture_inputs[key]=sys.argv[sys.argv.index(flag)+1]',
    ' (_fixture_run/"inputs.lock.json").write_text(json.dumps(_fixture_inputs))',
    ' _fixture_commit("planned")',
    ' (_fixture_run/"execution.json").write_text(json.dumps({"run_id":_fixture_id,"pid":os.getpid(),"status":"running"}))',
    ' print("Research Run: "+_fixture_id,file=sys.stderr,flush=True)',
    'try:',
    ` exec(${JSON.stringify(body)},globals())`,
    'except SystemExit as error:',
    ' if _fixture_run and _fixture_state=="planned": _fixture_commit("failed" if error.code else "completed")',
    ' raise',
    'except BaseException:',
    ' if _fixture_run: _fixture_commit("failed")',
    ' raise',
    'else:',
    ' if _fixture_run: _fixture_commit("completed")',
  ].join('\n')
}

async function startEvaluation(handler, payload) {
  const preview = await rpc(handler, 'eval/preview', payload)
  return rpc(handler, 'eval/start', { ...payload, run_id: preview.run_id })
}

async function waitForJob(handler, runId) {
  for (let index = 0; index < 20; index += 1) {
    const status = await rpc(handler, 'eval/status', { run_id: runId })
    if (['completed', 'failed', 'cancelled'].includes(status.status) && status.exit_code !== undefined && status.exit_code !== null) return status
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('job did not finish')
}

test('业务来源读取当前工作树与真实 Git tag，旧研究选择器明确不可用', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  run(fx.business, 'git', ['tag', 'release/v1'])
  const current = await rpc(handler, 'detail', { agent_id: 'test-agent' })
  assert.equal(current.source_id, 'business:test-agent')
  assert.equal(current.commit, fx.commit)
  const pinned = await rpc(handler, 'detail', { agent_id: 'test-agent', source_id: 'business:test-agent@release%2Fv1' })
  assert.equal(pinned.tag, 'release/v1')
  assert.equal(pinned.commit, fx.commit)
  for (const id of ['EXP-test-agent-001', 'EXP-test-agent-002-r0123456789ab', 'EXP-test-agent-002-random', 'business:other-agent']) {
    const result = await handler('detail', { agent_id: 'test-agent', experiment_id: id }, new AbortController().signal)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'invalid_request')
  }
})

test('目录枚举只使用业务索引，历史研究目录不成为当前来源，损坏资产按智能体报告', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  write(join(fx.root, 'evolution/experiments/EXP-test-agent-007/candidate/node_modules/cache.js'), 'ignored\n')
  write(join(fx.root, 'evolution/experiments/EXP-test-agent-008/hypothesis.md'), '# 历史研究\n')
  const listed = await rpc(handler, 'list')
  assert.deepEqual(listed.experiments.map(item => item.id), ['business:test-agent'])
  assert.equal(listed.agents[0].version_count, 0)
  assert.deepEqual(listed.source_catalog.errors, {})
  write(join(fx.agent, 'harness.yaml'), 'agent: [\n')
  const corrupt = await rpc(handler, 'list')
  assert.deepEqual(corrupt.agents, [])
  assert.equal(typeof corrupt.source_catalog.errors['test-agent'], 'string')
  assert.equal((await handler('detail', { agent_id: 'test-agent' }, new AbortController().signal)).ok, false)
})

test('身份目录仅投影已登记的当前 Harness 名称，独立于 Git 和其他资产', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture()
  const handler = createAgentsHandler(fx.root, undefined, {}, undefined, undefined, 'business')
  write(join(fx.business, 'manifest.yaml'), [
    'schema_version: 1', 'agents:',
    '- {agent_id: test-agent, path: agents/test-agent, status: active}',
    '- {agent_id: invalid, path: agents/invalid, status: active}',
    '- {agent_id: retired, path: agents/retired, status: archived}',
  ].join('\n'))
  write(join(fx.business, 'agents/invalid/harness.yaml'), 'agent: {id: wrong, name: 不匹配}\n')
  write(join(fx.business, 'agents/retired/harness.yaml'), 'agent: {id: retired, name: 已归档}\n')
  write(join(fx.root, 'evolution/experiments/EXP-test-agent-007/change.yaml'), 'agent_id: test-agent\n')
  symlinkSync(join(fx.agent, 'evaluation.md'), join(fx.agent, 'unrelated-link'))
  const previousPath = process.env.PATH
  process.env.PATH = join(fx.root, 'bin')
  try {
    const listed = await rpc(handler, 'identity')
    assert.deepEqual(listed.agents, [{ id: 'test-agent', name: 'test' }])
    assert.deepEqual(listed.source_catalog.errors, { invalid: '业务 Harness 与智能体 ID 不一致' })
    assert.equal((await handler('identity', { unexpected: true }, new AbortController().signal)).error.code, 'invalid_request')
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
})

test('智能体详情投影业务 Harness、真实 Case、Git 来源与可编辑资产', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture()
  const detail = await rpc(createAgentsHandler(fx.root), 'detail', { agent_id: 'test-agent' })
  assert.equal(detail.agent.id, 'test-agent')
  assert.equal(detail.agent.name, 'test')
  assert.equal(detail.repository, fx.business)
  assert.equal(detail.path, fx.agent)
  assert.equal(detail.experiment.id, 'business:test-agent')
  assert.equal(detail.evaluation.cases[0].id, 'U-CASE-001')
  assert.ok(detail.editable_files.includes('agents/test-agent/harness.yaml'))
  assert.ok(detail.editable_files.includes('agents/test-agent/roles/analyst/AGENTS.md'))
  assert.equal(detail.baseline.ref, `git:${fx.commit}`)
  assert.match(detail.candidate_sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(detail.verification.runs, [])
})

test('智能体描述来自所选业务工作树或 tag，Skill 发现不冒充运行装载', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture()
  const file = join(fx.agent, 'harness.yaml')
  write(file, readFileSync(file, 'utf8').replace('name: test}', 'name: 当前业务, notes: 当前补充说明}'))
  write(join(fx.agent, 'dsh/presets/test-agent/preset.yml'), 'description: 业务资产说明\n')
  write(join(fx.agent, 'dsh/workspace/.agents/skills/check-state/SKILL.md'), '---\nname: 状态核对\ndescription: 查询当前状态\n---\n\n# 状态核对\n')
  run(fx.business, 'git', ['add', '.']); run(fx.business, 'git', ['commit', '-m', '业务描述'])
  run(fx.business, 'git', ['tag', 'described'])
  const handler = createAgentsHandler(fx.root)
  const description = await rpc(handler, 'description', { agent_id: 'test-agent' })
  assert.equal(description.source.experimentId, 'business:test-agent')
  assert.equal(description.name, '当前业务'); assert.equal(description.description, '业务资产说明'); assert.equal(description.notes, '当前补充说明')
  assert.deepEqual(description.skills, [{ skillId: 'check-state', skillName: '状态核对', skillDescription: '查询当前状态', verification: 'discovered' }])
  write(file, readFileSync(file, 'utf8').replace('当前补充说明', '工作树新说明'))
  const current = await rpc(handler, 'description', { agent_id: 'test-agent' })
  const pinned = await rpc(handler, 'description', { agent_id: 'test-agent', source_id: 'business:test-agent@described' })
  assert.equal(current.notes, '工作树新说明'); assert.equal(pinned.notes, '当前补充说明')
  const mismatched = await handler('description', { agent_id: 'other-agent', source_id: 'business:test-agent' }, new AbortController().signal)
  assert.equal(mismatched.ok, false); assert.equal(mismatched.error.code, 'invalid_source')
})

test("停用研究入口：m/f 治理允许最新代两种角色编辑、历史只读派生，同号复制且仅明确处置后升代", async () => {
  await assertRetired(["create", "new"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "m/f 治理允许最新代两种角色编辑、历史只读派生，同号复制且仅明确处置后升代" })
})

test("停用研究入口：当前代及历史代的重复 m 均明确报冲突，阻止创建、编辑和融合；其他 Agent 的同号 m 不冲突", async () => {
  await assertRetired(["create", "fusion/preview"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "当前代及历史代的重复 m 均明确报冲突，阻止创建、编辑和融合；其他 Agent 的同号 m 不冲突" })
})

test("停用研究入口：m/f 融合实际写入同号现有 m、拒绝空采纳及过期 CAS，并以 m 自身 Run 独立完成", async () => {
  await assertRetired(["fusion/preview", "decision/update", "fusion/confirm", "fusion/finalize", "fusion/verify", "create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "m/f 融合实际写入同号现有 m、拒绝空采纳及过期 CAS，并以 m 自身 Run 独立完成" })
})

test("停用研究入口：027 迁移提供精确映射与摘要 CAS，只更新当前引用，固定来源及历史 Run 原文保留", async () => {
  await assertRetired(["versions/migration-plan", "versions/migration-apply", "create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "027 迁移提供精确映射与摘要 CAS，只更新当前引用，固定来源及历史 Run 原文保留" })
})

test('退役的算力变体预览与派生拒绝写入，已登记的变体按版本摘要改名', async () => {
  const { fx, handler } = await assertRetired(['compute-variants/context', 'compute-variants/preview', 'compute-variants/create', 'create'], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent' })
  const id = 'VAR-test-agent-001', directory = join(fx.agent, 'variants', id)
  write(join(directory, 'harness.yaml'), readFileSync(join(fx.agent, 'harness.yaml')))
  run(fx.business, 'git', ['add', 'agents/test-agent/variants'])
  run(fx.business, 'git', ['commit', '-m', '固定测试变体来源'])
  const record = { schema_version: 1, id, agent_id: 'test-agent', variant_name: '读取资产', compute_tier: 'low',
    source_commit: run(fx.business, 'git', ['rev-parse', 'HEAD']), parent_commit: fx.commit }
  const file = join(directory, 'variant.json')
  write(file, JSON.stringify(record))
  const request = { agent_id: record.agent_id, variant_id: id, variant_name: '资产查询', expected_revision: sha256File(file) }
  const renamed = await rpc(handler, 'compute-variants/rename', request)
  assert.equal(renamed.revision, sha256File(file))
  assert.equal(renamed.variant_name, request.variant_name)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...record, variant_name: request.variant_name })
  await assert.rejects(rpc(handler, 'compute-variants/rename', request), /conflict:/)
})

test("停用研究入口：VAR与历史EXP变体禁止普通派生、融合主父版、融合附加来源和另一变体派生", async () => {
  await assertRetired(["create", "fusion/preview", "compute-variants/preview"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "VAR与历史EXP变体禁止普通派生、融合主父版、融合附加来源和另一变体派生" })
})

test("停用研究入口：历史EXP变体始终不进入融合来源，确认状态和Candidate变化不改变身份", async () => {
  await assertRetired(["fusion/preview"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "历史EXP变体始终不进入融合来源，确认状态和Candidate变化不改变身份" })
})

test("停用研究入口：身份迁移RPC将存量变体移出当前目录，旧详情跳转事实与Run索引保留原身份", async () => {
  await assertRetired(["compute-variants/identity-preview", "compute-variants/identity-apply"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "身份迁移RPC将存量变体移出当前目录，旧详情跳转事实与Run索引保留原身份" })
})

test("停用研究入口：特性确认使用嵌套 YAML 唯一来源，Run index 与新 Run 仍能读取，过时草稿不覆盖资产", async () => {
  await assertRetired(["features/preview", "features/apply"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "特性确认使用嵌套 YAML 唯一来源，Run index 与新 Run 仍能读取，过时草稿不覆盖资产" })
})

test("停用研究入口：融合盘点使用固定业务版本图，过滤全部变体并去掉可恢复的重复祖先", async () => {
  await assertRetired(["create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "融合盘点使用固定业务版本图，过滤全部变体并去掉可恢复的重复祖先" })
})

test("停用研究入口：固定父版不会读取后来工作树的融合声明，过时完成标记和发生变化的来源不能抑制并行能力", async () => {
  await assertRetired(["fusion/preview"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "固定父版不会读取后来工作树的融合声明，过时完成标记和发生变化的来源不能抑制并行能力" })
})

test("停用研究入口：确认前不创建，固定来源路径随 Candidate 重定位，重复确认不重建且保留融合状态与原会话", async () => {
  await assertRetired(["fusion/preview", "fusion/proposal", "fusion/confirm", "fusion/status", "fusion/finalize"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "确认前不创建，固定来源路径随 Candidate 重定位，重复确认不重建且保留融合状态与原会话" })
})

test("停用研究入口：融合方案锁定已选 Case 口径，确认前改变预期必须重新预览", async () => {
  await assertRetired(["fusion/preview", "fusion/confirm"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "融合方案锁定已选 Case 口径，确认前改变预期必须重新预览" })
})

test("停用研究入口：融合必须有封存 Run 的目标来源、资产 hash 与实际 Session 证据，模型声明不构成完成", async () => {
  await assertRetired(["fusion/preview", "fusion/confirm", "fusion/status", "fusion/verify", "fusion/finalize"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "融合必须有封存 Run 的目标来源、资产 hash 与实际 Session 证据，模型声明不构成完成" })
})

test('详情默认当前工作树，显式 tag 保持固定资产并只读', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  run(fx.business, 'git', ['tag', 'v1'])
  const file = join(fx.agent, 'harness.yaml')
  write(file, readFileSync(file, 'utf8').replace('name: test}', 'name: changed}'))
  assert.equal((await rpc(handler, 'detail', { agent_id: 'test-agent' })).name, 'changed')
  const fixed = await rpc(handler, 'detail', { agent_id: 'test-agent', experiment_id: 'business:test-agent@v1' })
  assert.equal(fixed.name, 'test'); assert.equal(fixed.dirty, false)
  assert.deepEqual(fixed.versions.map(item => item.id), ['business:test-agent@v1'])
  const asset = await rpc(handler, 'edit/read', { source_id: fixed.source_id, path: 'harness.yaml' })
  assert.equal(asset.editable, false)
  await assert.rejects(() => rpc(handler, 'edit/apply', { source_id: fixed.source_id, edits: [{path: 'harness.yaml', content: asset.content, expected_sha256: asset.sha256}] }), /read_only:/)
})

test("停用研究入口：融合确认拒绝预览后变化的 Candidate，避免沿用过期覆盖关系", async () => {
  await assertRetired(["fusion/preview", "fusion/confirm"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "融合确认拒绝预览后变化的 Candidate，避免沿用过期覆盖关系" })
})

test("停用研究入口：未变化的融合预览可创建版本，但缺少真实验证不能完成", async () => {
  await assertRetired(["fusion/preview", "fusion/confirm", "fusion/status", "fusion/finalize"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "未变化的融合预览可创建版本，但缺少真实验证不能完成" })
})

test("停用研究入口：派生只校验选定固定父版，不执行全仓、评测或当前登记表", async () => {
  await assertRetired(["create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "派生只校验选定固定父版，不执行全仓、评测或当前登记表" })
})

test("停用研究入口：同编号可创建不同随机后缀的副本，默认创建仍递增且父版不变", async () => {
  await assertRetired(["create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "同编号可创建不同随机后缀的副本，默认创建仍递增且父版不变" })
})

test("停用研究入口：非法指定编号在创建前拒绝，不留下版本目录", async () => {
  await assertRetired(["create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "非法指定编号在创建前拒绝，不留下版本目录" })
})

test("停用研究入口：父版缺少装载入口时完整清理本次目录，不触碰其他版本", async () => {
  await assertRetired(["create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "父版缺少装载入口时完整清理本次目录，不触碰其他版本" })
})

test("停用研究入口：固定父版仅凭版本声明恢复，返回选定版本校验结果", async () => {
  await assertRetired(["create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "固定父版仅凭版本声明恢复，返回选定版本校验结果" })
})

test("停用研究入口：派生版本沿用固定父版的自定义 Profile 清单路径", async () => {
  await assertRetired(["create"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "派生版本沿用固定父版的自定义 Profile 清单路径" })
})

for (const changedLock of [false, true]) test(`停用研究派生不读取${changedLock ? '已变更' : '匹配'}的依赖锁`, async () => {
  await assertRetired(['create'], { agent_id: 'test-agent', changed_lock: changedLock })
})

test('新建源码以 null 固定不存在状态，空文件并发创建后拒绝旧预览', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent', path = 'dsh/managed/workflow.ts', actual = join(fx.agent, path)
  const missing = await rpc(handler, 'edit/read', {source_id, path})
  assert.equal(missing.kind, 'missing'); assert.equal(missing.sha256, null)
  const edits = [{path, content: 'export const workflow = true\n', expected_sha256: null}]
  const preview = await rpc(handler, 'edit/preview', {source_id, edits})
  assert.equal(preview.dry_run, true); assert.equal(existsSync(actual), false)
  write(actual, '')
  await assert.rejects(() => rpc(handler, 'edit/apply', {source_id, edits}), /conflict:/)
  assert.equal(readFileSync(actual, 'utf8'), '')
  const existing = await rpc(handler, 'edit/read', {source_id, path})
  assert.equal(existing.kind, 'text')
  await rpc(handler, 'edit/apply', {source_id, edits: [{...edits[0], expected_sha256: existing.sha256}]})
  assert.equal(readFileSync(actual, 'utf8'), edits[0].content)
})

test('移动源码和更新引用同批完成，保留权限并拒绝摘要冲突、覆盖与交叉路径', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture(), experiment_id = 'business:test-agent'
  const root = fx.agent
  try {
    const handler = createAgentsHandler(fx.root)
    const path = 'dsh/managed/adapter.ts', move_to = 'dsh/managed/compute-workflow/models/adapter.ts'
    const entry = 'dsh/managed/compute-workflow/index.ts'
    write(join(root, path), 'export const ready = true\n'); chmodSync(join(root, path), 0o755)
    write(join(root, entry), "export { ready } from '../adapter.ts'\n")
    const source = await rpc(handler, 'edit/read', { experiment_id, path })
    assert.equal((await rpc(handler, 'edit/read', { experiment_id, path: move_to })).sha256, null)
    const edits = [
      { path, move_to, content: source.content, expected_sha256: source.sha256 },
      { path: entry, content: "export { ready } from './models/adapter.ts'\n", expected_sha256: (await rpc(handler, 'edit/read', { experiment_id, path: entry })).sha256 },
    ]
    const preview = await rpc(handler, 'edit/preview', { experiment_id, edits })
    assert.equal(preview.edits[0].previous_path, `agents/test-agent/${path}`)
    assert.equal(preview.edits[0].changed, true)
    assert.equal(existsSync(join(root, move_to)), false)
    await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits: [{ ...edits[0], expected_sha256: 'stale' }] }), /conflict:/)
    write(join(root, move_to), 'parallel\n')
    await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits }), /conflict:/)
    assert.equal(readFileSync(join(root, move_to), 'utf8'), 'parallel\n')
    await rm(join(root, move_to))
    await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits: [edits[0], { path: move_to, content: 'duplicate', expected_sha256: null }] }), /重复.*路径/)
    for (const destination of [path, '../outside', 'agents/other-agent/evaluation.md']) {
      await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits: [{ ...edits[0], move_to: destination }] }), /invalid_request:|path_rejected:|conflict:/)
    }
    await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits: [{ ...edits[0], move_to: 'dsh/managed/compute-workflow/models/adapter.mjs', content: 'export const =' }] }), /语法校验失败/)
    assert.equal(readFileSync(join(root, path), 'utf8'), source.content)
    const saved = await rpc(handler, 'edit/apply', { experiment_id, edits })
    assert.equal(saved.written[0].previous_path, preview.edits[0].previous_path)
    assert.equal(existsSync(join(root, path)), false)
    assert.equal(readFileSync(join(root, move_to), 'utf8'), source.content)
    assert.equal(statSync(join(root, move_to)).mode & 0o777, 0o755)
    assert.equal(readFileSync(join(root, entry), 'utf8'), edits[1].content)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('删除资产按原摘要预览并与引用同批保存，空正文保持写入语义', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture(), experiment_id = 'business:test-agent'
  const root = fx.agent
  try {
    const handler = createAgentsHandler(fx.root)
    const path = 'dsh/workspace/.agents/skills/unused/SKILL.md', entry = 'dsh/managed/skills.json'
    const binary = 'dsh/managed/unused.bin', empty = 'dsh/managed/notes.txt', bytes = Buffer.alloc(1024 * 1024 + 1, 0xff)
    write(join(root, path), '# unused\n'); write(join(root, entry), '["unused"]\n'); write(join(root, binary), bytes); write(join(root, empty), 'notes\n')
    const source = await rpc(handler, 'edit/read', { experiment_id, path })
    const metadata = await rpc(handler, 'edit/read', { experiment_id, path: binary })
    assert.equal(metadata.editable, false)
    assert.equal(metadata.sha256, createHash('sha256').update(bytes).digest('hex'))
    const edits = [{ path, content: null, expected_sha256: source.sha256 }, { path: binary, content: null, expected_sha256: metadata.sha256 },
      { path: entry, content: '[]\n', expected_sha256: (await rpc(handler, 'edit/read', { experiment_id, path: entry })).sha256 },
      { path: empty, content: '', expected_sha256: (await rpc(handler, 'edit/read', { experiment_id, path: empty })).sha256 }]
    const preview = await rpc(handler, 'edit/preview', { experiment_id, edits })
    assert.equal(preview.edits[0].deleted, true)
    assert.equal(preview.edits[0].after_sha256, null)
    assert.match(preview.edits[0].diff, /-# unused/)
    assert.equal(existsSync(join(root, path)), true, '预览不能删除文件')
    await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits: [{ ...edits[0], expected_sha256: 'stale' }] }), /conflict:/)
    for (const invalid of [
      { ...edits[0], expected_sha256: null }, { path, content: null },
      { ...edits[0], move_to: 'moved.md' }, { ...edits[0], path: 'dsh/workspace/.agents/skills/unused' },
      { ...edits[0], path: 'agents/test-agent/evaluation.md' }, { ...edits[0], path: 'decision.md' },
    ]) await assert.rejects(() => rpc(handler, 'edit/preview', { experiment_id, edits: [invalid] }), /invalid_request:|path_rejected:|conflict:/)
    const saved = await rpc(handler, 'edit/apply', { experiment_id, edits })
    assert.equal(saved.written[0].deleted, true)
    assert.equal(saved.written[1].sha256, null)
    assert.equal(existsSync(join(root, path)), false)
    assert.equal(existsSync(join(root, binary)), false)
    assert.equal(readFileSync(join(root, entry), 'utf8'), '[]\n')
    assert.equal(readFileSync(join(root, empty), 'utf8'), '')
    await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits }), /conflict:/)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('删除后同批写入失败恢复二进制原文、文件权限与引用', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent', path = 'dsh/managed/obsolete.bin', second = 'dsh/managed/readonly/entry.ts', bytes = Buffer.from([0,255,1,128])
  write(join(fx.agent, path), bytes); chmodSync(join(fx.agent, path), 0o755)
  write(join(fx.agent, second), "export const path = '../obsolete.bin'\n")
  const edits = []
  for (const row of [{path, content:null}, {path:second, content:'export const path = null\n'}]) edits.push({...row, expected_sha256:(await rpc(handler,'edit/read',{source_id,path:row.path})).sha256})
  await writeFailure(join(fx.agent, second), () => assert.rejects(() => rpc(handler,'edit/apply',{source_id,edits})))
  assert.deepEqual(readFileSync(join(fx.agent,path)), bytes)
  assert.equal(statSync(join(fx.agent,path)).mode & 0o777, 0o755)
  assert.equal(readFileSync(join(fx.agent,second),'utf8'), "export const path = '../obsolete.bin'\n")
})

test('移动后同批写入失败恢复源文件、执行位与旧引用并清理新增空目录', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent', path = 'dsh/managed/script.sh', move_to = 'dsh/managed/new-module/script.sh', second = 'dsh/managed/entry.ts'
  write(join(fx.agent,path),'#!/bin/sh\necho before\n'); chmodSync(join(fx.agent,path),0o755)
  write(join(fx.agent,second),"export const path = './script.sh'\n")
  const edits=[]
  for(const row of [{path,move_to,content:'#!/bin/sh\necho after\n'},{path:second,content:"export const path = './new-module/script.sh'\n"}]) edits.push({...row,expected_sha256:(await rpc(handler,'edit/read',{source_id,path:row.path})).sha256})
  await writeFailure(join(fx.agent,second),()=>assert.rejects(()=>rpc(handler,'edit/apply',{source_id,edits})))
  assert.equal(readFileSync(join(fx.agent,path),'utf8'),'#!/bin/sh\necho before\n')
  assert.equal(statSync(join(fx.agent,path)).mode & 0o777,0o755)
  assert.equal(existsSync(join(fx.agent,'dsh/managed/new-module')),false)
  assert.equal(readFileSync(join(fx.agent,second),'utf8'),"export const path = './script.sh'\n")
})

test('编辑保留普通文件权限和无变更权限，多文件失败恢复正文与执行位', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture(), experiment_id = 'business:test-agent'
  const base = join(fx.agent, 'dsh/managed')
  let lockedDirectory
  try {
    const handler = createAgentsHandler(fx.root)
    for (const mode of [0o755, 0o644]) {
      const path = `dsh/managed/script-${mode.toString(8)}.sh`, file = join(fx.agent, path)
      write(file, '#!/bin/sh\necho before\n'); chmodSync(file, mode)
      for (const content of ['#!/bin/sh\necho after\n', '#!/bin/sh\necho after\n']) {
        const before = await rpc(handler, 'edit/read', { experiment_id, path })
        await rpc(handler, 'edit/apply', { experiment_id, edits: [{ path, content, expected_sha256: before.sha256 }] })
        assert.equal(readFileSync(file, 'utf8'), content)
        assert.equal(statSync(file).mode & 0o777, mode)
      }
    }
    if (process.getuid?.() !== 0) {
      const first = join(base, 'script-755.sh'), second = join(base, 'readonly/second.sh')
      write(second, 'second before\n'); chmodSync(second, 0o755)
      lockedDirectory = dirname(second); chmodSync(lockedDirectory, 0o555)
      const before = readFileSync(first, 'utf8')
      await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits: [
        { path: 'dsh/managed/script-755.sh', content: 'first changed\n', expected_sha256: createHash('sha256').update(before).digest('hex') },
        { path: 'dsh/managed/readonly/second.sh', content: 'second changed\n', expected_sha256: createHash('sha256').update('second before\n').digest('hex') },
      ] }))
      assert.equal(readFileSync(first, 'utf8'), before)
      assert.equal(statSync(first).mode & 0o777, 0o755)
      assert.equal(readFileSync(second, 'utf8'), 'second before\n')
      assert.equal(statSync(second).mode & 0o777, 0o755)
    }
  } finally {
    if (lockedDirectory) chmodSync(lockedDirectory, 0o755)
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('业务 Harness 身份错配时拒绝编辑与 Case 写入，不影响其他智能体资产', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const file = join(fx.agent, 'harness.yaml'), before = readFileSync(file, 'utf8')
  const evaluation = readFileSync(join(fx.agent, 'evaluation.md'), 'utf8')
  const other = join(fx.business, 'agents/other-agent/evaluation.md'); write(other, evaluation)
  write(file, before.replace('id: test-agent', 'id: other-agent'))
  for (const [endpoint, payload] of [
    ['edit/read', {path: 'evaluation.md'}],
    ['edit/apply', {edits: [{path: 'evaluation.md', content: evaluation.replace('pong', 'changed'), expected_sha256: createHash('sha256').update(evaluation).digest('hex')}]}],
    ['cases/create-context', {}],
  ]) assert.equal((await handler(endpoint, {experiment_id: 'business:test-agent', ...payload}, new AbortController().signal)).ok, false)
  assert.equal(readFileSync(other, 'utf8'), evaluation)
  assert.equal(readFileSync(join(fx.agent, 'evaluation.md'), 'utf8'), evaluation)
  const list = await rpc(handler, 'list')
  assert.equal(typeof list.source_catalog.errors['test-agent'], 'string')
  write(file, before)
  assert.equal((await rpc(handler, 'detail', {agent_id: 'test-agent'})).experiment.id, 'business:test-agent')
})

test('编辑按原摘要预览与保存，拒绝越界路径且不改写 Run', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent', path = 'harness.yaml'
  const read = await rpc(handler, 'edit/read', {source_id, path})
  assert.equal(loadYaml(read.content).agent.id, 'test-agent')
  await assert.rejects(() => rpc(handler, 'edit/apply', {source_id, edits: [{path, content: read.content, expected_sha256: 'bad'}]}), /conflict:/)
  const content = read.content.replace('name: test}', 'name: changed}')
  const edits = [{path, content, expected_sha256: read.sha256}]
  assert.equal((await rpc(handler, 'edit/preview', {source_id, edits})).dry_run, true)
  assert.equal(readFileSync(join(fx.agent, path), 'utf8'), read.content)
  await rpc(handler, 'edit/apply', {source_id, edits})
  assert.equal(readFileSync(join(fx.agent, path), 'utf8'), content)
  for (const invalid of ['../harness.yaml', '/etc/passwd', 'a/../harness.yaml', 'a\\b', 'cache/x', 'sessions/x', '.git/config', 'nested/key.llm-api-key']) {
    assert.equal((await handler('edit/read', {source_id, path: invalid}, new AbortController().signal)).ok, false)
  }
  const outside = join(fx.root, 'outside.txt'); write(outside, 'outside\n'); symlinkSync(outside, join(fx.agent, 'link.txt'))
  assert.equal((await handler('edit/preview', {source_id, edits: [{path: 'link.txt', content: 'nope\n', expected_sha256: null}]}, new AbortController().signal)).ok, false)
  assert.equal(readFileSync(outside, 'utf8'), 'outside\n')
  const run = join(fx.root, 'evolution/runs/run-11111111-1111-4111-8111-111111111111/run.json')
  write(run, '{"status":"failed"}\n')
  const evaluation = await rpc(handler, 'edit/read', {source_id, path: 'evaluation.md'})
  await rpc(handler, 'edit/preview', {source_id, edits: [{path: evaluation.path, content: evaluation.content.replace('返回 pong。', '返回完整 pong。'), expected_sha256: evaluation.sha256}]})
  assert.equal(readFileSync(join(fx.agent, 'evaluation.md'), 'utf8'), evaluation.content)
  assert.equal(readFileSync(run, 'utf8'), '{"status":"failed"}\n')
})

test('资产目录保留嵌套结构，二进制与大文件只读，运行目录和凭据不进入列表', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent'
  write(join(fx.agent, 'dsh/workspace/.dsh/skills/nested/SKILL.md'), '# Nested\n')
  write(join(fx.agent, 'image.bin'), Buffer.from([0, 255, 1]))
  write(join(fx.agent, 'large.txt'), 'x'.repeat(2 * 1024 * 1024 + 1))
  write(join(fx.agent, 'nested/local.llm-api-key'), 'fixture-secret')
  const detail = await rpc(handler, 'detail', {agent_id: 'test-agent'})
  assert.ok(detail.files.includes('dsh/workspace/.dsh/skills/nested/SKILL.md'))
  for (const excluded of ['RuntimeHOME/session.txt', 'history/log.txt', 'nested/local.llm-api-key', 'link']) assert.equal(detail.files.includes(excluded), false)
  assert.equal((await rpc(handler, 'edit/read', {source_id, path: 'dsh/workspace'})).editable, false)
  for (const path of ['image.bin', 'large.txt']) {
    const read = await rpc(handler, 'edit/read', {source_id, path})
    assert.equal(read.editable, false); assert.equal(read.content, undefined)
    await assert.rejects(() => rpc(handler, 'edit/apply', {source_id, edits: [{path, content: 'replacement', expected_sha256: 'bad'}]}), /conflict:/)
  }
  symlinkSync(join(fx.root, 'config'), join(fx.agent, 'link'))
  assert.equal((await handler('edit/read', {source_id, path:'link/repositories.json'}, new AbortController().signal)).ok, false)
  assert.equal((await handler('detail', {agent_id:'test-agent'}, new AbortController().signal)).ok, false)
})

test('保存检查本次 YAML 草稿及 Harness 身份，失败不写入或执行 !!js', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent', path = 'harness.yaml'
  const original = await rpc(handler, 'edit/read', {source_id, path})
  for (const content of ['agent: [invalid\n', original.content.replace('id: test-agent', 'id: other-agent'), original.content+'config: !!js |\n  (() => { throw new Error("must not execute") })()\n']) {
    for (const endpoint of ['edit/preview', 'edit/apply']) assert.equal((await handler(endpoint, {source_id, edits: [{path, content, expected_sha256: original.sha256}]}, new AbortController().signal)).ok, false)
    assert.equal(readFileSync(join(fx.agent, path), 'utf8'), original.content)
  }
  await rpc(handler, 'edit/apply', {source_id, edits: [{path, content: original.content+'description: valid draft\n', expected_sha256: original.sha256}]})
  assert.match(readFileSync(join(fx.agent, path), 'utf8'), /description: valid draft/)
})

test('源码变量式凭据引用原样读写，错误语法与脱敏预览不能覆盖文件', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const handler = createAgentsHandler(fx.root), experiment_id = 'business:test-agent'
    const path = 'dsh/managed/bridge.ts'
    const file = join(fx.agent, path)
    const content = 'export const auth = (options: { token: string }) => `Bearer ${options.token}`;\n'
    write(file, content)
    const read = () => rpc(handler, 'edit/read', { experiment_id, path })
    const value = await read()
    assert.equal(value.content, content)
    assert.equal(value.sha256, createHash('sha256').update(value.content).digest('hex'))
    assert.equal(value.content_sha256, value.sha256)
    assert.equal(value.editable, true)
    const save = body => rpc(handler, 'edit/apply', { experiment_id, edits: [{ path, content: body, expected_sha256: value.sha256 }] })
    await assert.rejects(() => save('export const broken = ;'), /草稿格式无效/)
    assert.equal(readFileSync(file, 'utf8'), content)
    await save(content + '// updated\n')
    assert.equal((await read()).content, content + '// updated\n')
    write(file, "export const token = 'fixture-secret-value-1234';\n")
    const masked = await read()
    assert.equal(masked.editable, false)
    assert.equal(masked.redacted, true)
    assert.notEqual(masked.sha256, masked.content_sha256)
    await assert.rejects(() => rpc(handler, 'edit/apply', { experiment_id, edits: [{ path, content: masked.content, expected_sha256: masked.sha256 }] }), /只读预览/)
    assert.equal(readFileSync(file, 'utf8'), "export const token = 'fixture-secret-value-1234';\n")
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('声明文件可以预览和保存，语法错误仍拒绝写入', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const handler = createAgentsHandler(fx.root), experiment_id = 'business:test-agent'
    for (const extension of ['d.ts', 'd.mts', 'd.cts']) {
      const path = `dsh/managed/types.${extension}`
      const content = 'export function readWorkbook(id?: string): Promise<Record<string, unknown>>\n'
      const edits = [{ path, content, expected_sha256: null }]
      await rpc(handler, 'edit/preview', { experiment_id, edits })
      await rpc(handler, 'edit/apply', { experiment_id, edits })
      const saved = await rpc(handler, 'edit/read', { experiment_id, path })
      assert.equal(saved.content, content)
      for (const action of ['edit/preview', 'edit/apply']) {
        await assert.rejects(() => rpc(handler, action, { experiment_id, edits: [{ path, content: 'export function broken(: void\n', expected_sha256: saved.sha256 }] }), /草稿格式无效/)
      }
      assert.equal((await rpc(handler, 'edit/read', { experiment_id, path })).content, content)
    }
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('JS 草稿预览和直接保存拒绝真实 Guard 属性片段，同批资产保持原样', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const handler = createAgentsHandler(fx.root)
    const experiment_id = 'business:test-agent'
    const harness = await rpc(handler, 'edit/read', { experiment_id, path: 'harness.yaml' })
    // 真实生成失败形态：把完整 Guard 模块替换成一个对象属性片段。
    const fragment = "  assetAlerts: Object.freeze([\n    'query_asset_related_alerts_readonly',\n    'get_soc_asset_by_asset_id',\n    'list_detect_alert',\n  ]),"
    for (const extension of ['.js', '.mjs', '.cjs']) {
      const path = `dsh/managed/security-operations-guard${extension}`
      const original = extension === '.cjs' ? 'module.exports = {}\n' : 'export const guard = {}\n'
      const file = join(fx.agent, path)
      write(file, original)
      const read = await rpc(handler, 'edit/read', { experiment_id, path })
      const edits = [
        { path: 'harness.yaml', content: harness.content.replace('name: test', 'name: must-not-write'), expected_sha256: harness.sha256 },
        { path, content: fragment, expected_sha256: read.sha256 },
      ]
      for (const endpoint of ['edit/preview', 'edit/apply']) {
        const result = await handler(endpoint, { experiment_id, edits }, new AbortController().signal)
        assert.equal(result.ok, false)
        assert.equal(result.error.code, 'invalid_request')
        assert.match(result.error.message, /JavaScript 草稿语法校验失败/)
        assert.match(result.error.details.reason, /^SyntaxError:/)
        assert.equal(result.error.details.path, `agents/test-agent/${path}`)
        assert.equal(result.error.details.checker, 'node --check')
        assert.equal(JSON.stringify(result).includes('assetAlerts'), false, '错误摘要不回显源码行')
        assert.equal(readFileSync(file, 'utf8'), original)
        assert.equal((await rpc(handler, 'edit/read', { experiment_id, path: 'harness.yaml' })).content, harness.content)
      }
    }
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('JS 草稿只做语法检查，不执行顶层写入或解析未编辑 vendor 和历史模块', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const handler = createAgentsHandler(fx.root)
    const experiment_id = 'business:test-agent'
    const base = join(fx.agent, 'candidate')
    const marker = join(fx.root, 'must-not-execute')
    const untouchedVendor = join(base, 'dsh/managed/vendor/bundle.mjs')
    write(untouchedVendor, 'export const broken = ;\n')
    const vendorDigest = sha256File(untouchedVendor)
    write(join(base, 'dsh/managed/old-guard.js'), 'const broken = ;\n')
    write(join(base, 'history/old-guard.cjs'), 'const broken = ;\n')
    const edits = ['.js', '.mjs', '.cjs'].map(extension => ({
      path: `dsh/managed/checked${extension}`,
      content: extension === '.cjs'
        ? `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\nmodule.exports = {};\n`
        : `import { writeFileSync } from 'node:fs';\nimport './missing-never-resolved.mjs';\nwriteFileSync(${JSON.stringify(marker)}, 'executed');\nexport const guard = {};\n`,
      expected_sha256: null,
    }))
    const preview = await rpc(handler, 'edit/preview', { experiment_id, edits })
    assert.equal(preview.dry_run, true)
    assert.equal(existsSync(marker), false)
    for (const edit of edits) assert.equal(existsSync(join(fx.agent, edit.path)), false)
    const saved = await rpc(handler, 'edit/apply', { experiment_id, edits })
    assert.equal(saved.dry_run, false)
    assert.equal(existsSync(marker), false)
    for (const edit of edits) assert.equal(readFileSync(join(fx.agent, edit.path), 'utf8'), edit.content)
    assert.equal(sha256File(untouchedVendor), vendorDigest)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('edit apply rejects traversal, duplicate paths and concurrent same-hash writes', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const handler = createAgentsHandler(fx.root)
    await assert.rejects(() => rpc(handler, 'detail', { agent_id: '../../bad' }), /invalid_request:/)
    await assert.rejects(() => rpc(handler, 'cases/list', { agent_id: '../../bad' }), /invalid_request:/)
    await assert.rejects(() => rpc(handler, 'edit/read', { experiment_id: '../../bad', path: 'harness.yaml' }), /retired:/)
    const read = await rpc(handler, 'edit/read', { experiment_id: 'business:test-agent', path: 'harness.yaml' })
    await assert.rejects(
      () => rpc(handler, 'edit/apply', { experiment_id: 'business:test-agent', edits: [
        { path: 'harness.yaml', content: read.content, expected_sha256: read.sha256 },
        { path: 'agents/test-agent/harness.yaml', content: read.content, expected_sha256: read.sha256 },
      ] }),
      /重复.*路径/,
    )
    const first = rpc(handler, 'edit/apply', { experiment_id: 'business:test-agent', edits: [{ path: 'harness.yaml', content: read.content.replace('name: test', 'name: one'), expected_sha256: read.sha256 }] })
    const second = rpc(handler, 'edit/apply', { experiment_id: 'business:test-agent', edits: [{ path: 'harness.yaml', content: read.content.replace('name: test', 'name: two'), expected_sha256: read.sha256 }] })
    const results = await Promise.allSettled([first, second])
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
    assert.equal(results.filter(item => item.status === 'rejected' && /conflict:/.test(item.reason.message)).length, 1)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('eval preview, case list, run index and decision update use existing backend contracts', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture({ actualProgram: true })
  try {
    copyFixtureFile(fx.root, 'runtime/adapters/dsh-container/dsh-dev')
    copyFixtureFile(fx.root, 'runtime/adapters/dsh-container/runtime-model.patch.yml')
    write(join(fx.root, 'config/business-model-default.json'), JSON.stringify({
      schema_version: '1.2', default: { provider: 'deepseek-official', model: 'deepseek-flash' },
    }))
    const handler = createAgentsHandler(fx.root)
    const cases = await rpc(handler, 'cases/list', { agent_id: 'test-agent' })
    assert.deepEqual(cases.cases.map(item => item.id), ['U-CASE-001'])
    const preview = await rpc(handler, 'eval/preview', { source: 'business:test-agent', mode: 'fast', executor: 'api', review: 'none', cases: ['U-CASE-001'] })
    assert.deepEqual(preview.result.case_ids, ['U-CASE-001'])
    // 文件读取夹具拥有独立配置，避免查询研发机已登记的评测存储。
    process.env.HARNESS_PROGRAM_ROOT = fx.root
    const runId = 'run-11111111-1111-4111-8111-111111111111'
    const run = join(fx.root, 'evolution/runs', runId)
    write(join(run, 'run.yaml'), `run_id: ${runId}\nagent_id: test-agent\nsource_id: business:test-agent\nexperiment_id: business:test-agent\nstatus: completed\n`)
    write(join(run, 'summary.json'), '{"effective_verdict":"inconclusive","machine_overall_verdict":"passed"}')
    write(join(run, 'inputs.lock.json'), JSON.stringify({ evaluation_cases: [
      { case_id: 'U-CASE-001', title: '读取分页' }, { case_id: 'U-CASE-002', title: '核对总数' },
      { case_id: 'U-CASE-003', title: '生成报告' }, { case_id: 'U-CASE-004', title: '异常处理' },
    ], case_catalog: ['U-CASE-001', 'U-CASE-002', 'U-CASE-003', 'U-CASE-004'].map(case_id => ({ case_id, scene: '分页与报告完整性' })) }))
    write(join(run, 'results.jsonl'), [
      { input_id: 'U-CASE-001', verdict: 'passed' }, { input_id: 'U-CASE-001', verdict: 'passed' },
      { input_id: 'U-CASE-002', verdict: 'failed' }, { input_id: 'U-CASE-003', verdict: 'failed' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    write(join(run, 'analysis.json'), JSON.stringify({ scenes: [{ case_reviews: [{ case_id: 'U-CASE-002', reviewed_verdict: 'inconclusive' }] }] }))
    for (const [suffix, status] of [['2', 'running'], ['3', 'failed'], ['4', 'cancelled']]) {
      const partialId = `run-${suffix.repeat(8)}-${suffix.repeat(4)}-4${suffix.repeat(3)}-8${suffix.repeat(3)}-${suffix.repeat(12)}`
      const partial = join(fx.root, 'evolution/runs', partialId)
      write(join(partial, 'run.yaml'), `run_id: ${partialId}\nagent_id: test-agent\nsource_id: business:test-agent\nexperiment_id: business:test-agent\nstatus: ${status}\n`)
      write(join(partial, 'summary.json'), '{"effective_verdict":"passed"}')
    }
    const runs = await rpc(handler, 'runs/index', { agent_id: 'test-agent' })
    assert.equal(runs.agent_id, 'test-agent')
    write(join(fx.root, 'business-agents/agents/UPPER-case/manifest.yaml'), 'agent_id: UPPER-case\n')
    const overview = await rpc(handler, 'runs/overview', {})
    assert.deepEqual(overview.agents.map(item => item.agent_id), ['test-agent'], 'overview 过滤非 kebab-case 目录')
    assert.equal(overview.agents[0].experiments[0].experiment_id, 'business:test-agent')
    assert.equal(overview.agents[0].experiments[0].runs.find(item => item.run_id === runId).case_scope, '4 项已选用例',
      'overview 与 index 使用同一 Run 摘要合同')
    const verdicts = Object.fromEntries(runs.experiments[0].runs.map(item => [item.run_id, item.effective_verdict]))
    assert.equal(verdicts[runId], 'inconclusive', '有效结论优先于机器结论')
    assert.equal(Object.values(verdicts).filter(Boolean).length, 1, '运行中、失败和取消 Run 的部分 summary 不应成为整体结论')
    const indexed = runs.experiments[0].runs.find(item => item.run_id === runId)
    assert.equal(indexed.title, '分页与报告完整性评测')
    assert.equal(indexed.case_scope, '4 项已选用例')
    assert.deepEqual(indexed.case_counts, { total: 4, passed: 1, failed: 1, inconclusive: 1, mixed: 0, pending: 1 }, '两次 Trial 只计一项用例，证据复核优先')
    assert.equal(runs.experiments[0].runs.find(item => item.status === 'running').case_counts, null, '冻结用例缺失时不编造零项结果')
    const frozen = JSON.parse(readFileSync(join(run, 'inputs.lock.json'), 'utf8'))
    frozen.case_catalog.forEach(item => { item.scene = '未分组' })
    write(join(run, 'inputs.lock.json'), JSON.stringify(frozen))
    const ungrouped = await rpc(handler, 'runs/index', { agent_id: 'test-agent' })
    assert.equal(ungrouped.experiments[0].runs.find(item => item.run_id === runId).title, '读取分页等 4 项用例', '占位场景不得遮蔽冻结用例标题')
    const retired = await handler('decision/update', {experiment_id:'business:test-agent', content:'# Decision'}, new AbortController().signal)
    assert.equal(retired.ok,false); assert.equal(retired.error.code,'retired')
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('相同 Case ID 的定义、Harness 或 Runtime 在预览后变化时拒绝创建 Run', async t => {
  const { createAgentsHandler } = await loadServer()
  for (const [relative, before, after] of [
    ['evaluation.md', '返回 pong。', '返回改动后的结果。'],
    ['dsh/workspace/input.txt', 'workspace', 'changed workspace'],
    ['.local/runtime-images/registry.json', 'fixture-stable', 'fixture-changed'],
  ]) await t.test(relative, async () => {
    const fx = fixture({ actualProgram: true })
    write(join(fx.root, 'config/business-model-default.json'), JSON.stringify({
      schema_version: '1.2', default: { provider: 'deepseek-official', model: 'deepseek-flash' },
    }))
    const runtime = relative.startsWith('.local/'), path = join(runtime ? fx.root : fx.agent, relative)
    if (runtime) write(path, JSON.stringify({ schemaVersion: 1, selected: { tag: before, arch: 'amd64' } }))
    const handler = createAgentsHandler(fx.root)
    const input = { source: 'business:test-agent', cases: ['U-CASE-001'] }
    const reservation = await rpc(handler, 'eval/preview', input)
    assert.match(reservation.result.inputs_sha256, /^[a-f0-9]{64}$/)
    const original = readFileSync(path, 'utf8')
    assert.ok(original.includes(before))
    write(path, original.replace(before, after))
    await assert.rejects(() => rpc(handler, 'eval/start', { ...input, run_id: reservation.run_id }), /在预览后已变化/)
    assert.equal(existsSync(join(fx.root, 'evolution/runs', reservation.run_id)), false)
    const next = await rpc(handler, 'eval/preview', input)
    assert.notEqual(next.result.inputs_sha256, reservation.result.inputs_sha256)
  })
})

test('隔离程序评测的预览与任务共用来源、模型投影和凭据，不改变平台程序根', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  const isolated = mkdtempSync(join(tmpdir(), 'isolated-evaluation-'))
  try {
    write(join(isolated, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript([
      'import json,os,sys',
      'policy=json.load(open(sys.argv[sys.argv.index("--model-policy")+1]))',
      'print(json.dumps({"program_root":os.environ["HEP_ROOT"],"compat_root":os.environ["HARNESS_PROGRAM_ROOT"],"script":sys.argv[0],"key_present":bool(os.environ.get("MODEL_API_KEY")),"model":policy["default"]["model"],"selected_instance":sys.argv[sys.argv.index("--instance-name")+1],"required_tool":sys.argv[sys.argv.index("--required-mcp-tool")+1]}))',
    ].join('\n')))
    const handler = createAgentsHandler(fx.root, undefined, {}, async () => ({
      policy: { default: { model: 'actual-model' } }, environment: { MODEL_API_KEY: 'private-fixture-key' },
    }))
    const payload = { source: 'business:test-agent', program_root: isolated, instance_name: 'selected-instance',
      required_mcp_tools: ['mcp__mock__read_asset'] }
    const preview = await rpc(handler, 'eval/preview', payload)
    assert.equal(preview.command[1], join(isolated, 'runtime/adapters/dsh-container/dsh-eval'))
    const started = await rpc(handler, 'eval/start', { ...payload, run_id: preview.run_id })
    const finished = await waitForJob(handler, started.run_id)
    assert.equal(finished.status, 'completed')
    for (const result of [preview.result, finished.result]) {
      assert.equal(result.program_root, isolated)
      assert.equal(result.compat_root, isolated)
      assert.equal(result.script, preview.command[1])
      assert.equal(result.key_present, true)
      assert.equal(result.model, 'actual-model')
      assert.equal(result.selected_instance, 'selected-instance')
      assert.equal(result.required_tool, 'mcp__mock__read_asset')
    }
    assert.equal(process.env.HARNESS_PROGRAM_ROOT, fx.root)
    for (const input of [{ executor: 'browser' }, { required_mcp_tools: ['read_asset'] },
      { required_mcp_tools: ['mcp__mock__read_asset', 'mcp__mock__read_asset'] }]) {
      const rejected = await handler('eval/preview', { ...payload, ...input }, new AbortController().signal)
      assert.equal(rejected.ok, false)
      assert.equal(rejected.error.code, 'invalid_request')
    }
    for (const instance_name of ['../other', 'with spaces']) {
      const rejected = await handler('eval/preview', { ...payload, instance_name }, new AbortController().signal)
      assert.equal(rejected.ok, false)
      assert.match(rejected.error.message, /instance_name 格式无效/)
    }
    for (const program_root of ['relative/path', join(isolated, 'missing')]) {
      const rejected = await handler('eval/preview', { ...payload, program_root }, new AbortController().signal)
      assert.equal(rejected.ok, false)
      assert.equal(rejected.error.code, 'invalid_request')
    }
  } finally { await Promise.all([rm(fx.root, { recursive: true, force: true }), rm(isolated, { recursive: true, force: true })]) }
})

test('平台评测预览和 Job 共用当前模型投影，策略文件随任务退出清理，凭据仅进子进程环境', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  const secret = 'fixture-model-secret-938104'
  const policyRoot = join(fx.root, '.local/evaluation-jobs/model-policies')
  try {
    write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript([
      'import json,os,sys,time',
      'path=sys.argv[sys.argv.index("--model-policy")+1]',
      'policy=json.load(open(path))',
      'if "--dry-run" in sys.argv:',
      ' print(json.dumps({"case_ids":["U-CASE-001"],"agent_id":policy["agent_id"],"key_present":bool(os.environ.get("MODEL_API_KEY")),"key_in_policy":os.environ.get("MODEL_API_KEY") in open(path).read(),"policy_mode":oct(os.stat(path).st_mode & 0o777)}))',
      ' sys.exit(0)',
      'if "U-CASE-FAIL" in sys.argv: sys.exit(2)',
      'print("started",file=sys.stderr,flush=True)',
      'print(os.environ.get("MODEL_API_KEY"),file=sys.stderr,flush=True)',
      'time.sleep(.35)',
      'print(json.dumps({"policy_exists_at_exit":os.path.exists(path),"agent_id":policy["agent_id"]}))',
    ].join('\n')))
    const projected = []
    const handler = createAgentsHandler(fx.root, undefined, {}, async agentId => {
      projected.push(agentId)
      return { policy: { agent_id: agentId, default: { provider: 'example', model: 'flash' } }, environment: { MODEL_API_KEY: secret } }
    })
    const payload = { source: 'business:test-agent', cases: ['U-CASE-001'] }
    const preview = await rpc(handler, 'eval/preview', payload)
    assert.equal(preview.result.agent_id, 'test-agent')
    assert.equal(preview.result.key_present, true)
    assert.equal(preview.result.key_in_policy, false)
    assert.equal(preview.result.policy_mode, '0o600')
    assert.equal(preview.command.includes(secret), false)
    assert.equal(preview.command.some(part => part.includes(policyRoot)), false)
    assert.deepEqual(readdirSync(policyRoot), [])
    const started = await rpc(handler, 'eval/start', { ...payload, run_id: preview.run_id })
    let running
    for (let attempt = 0; attempt < 30; attempt++) {
      running = await rpc(handler, 'eval/status', { run_id: started.run_id })
      if (running.stderr.includes('started') && running.stderr.includes('[REDACTED]')) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.match(running.stderr, /started/)
    assert.equal(running.stderr.includes(secret), false)
    assert.match(running.stderr, /\[REDACTED\]/)
    const directories = readdirSync(policyRoot)
    assert.equal(directories.length, 1)
    assert.equal(statSync(join(policyRoot, directories[0], 'policy.json')).mode & 0o777, 0o600)
    const finished = await waitForJob(handler, started.run_id)
    assert.equal(finished.status, 'completed')
    assert.equal(finished.result.policy_exists_at_exit, true)
    assert.deepEqual(readdirSync(policyRoot), [])
    const failed = await startEvaluation(handler, { ...payload, cases: ['U-CASE-FAIL'] })
    assert.equal((await waitForJob(handler, failed.run_id)).status, 'failed')
    assert.deepEqual(readdirSync(policyRoot), [])
    write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), [
      'import os,sys',
      'print(os.environ["MODEL_API_KEY"][:12],file=sys.stderr)',
      'sys.exit(2)',
    ].join('\n'))
    const rejected = await handler('eval/preview', payload, new AbortController().signal)
    assert.equal(rejected.ok, false)
    assert.equal(JSON.stringify(rejected).includes(secret.slice(0, 12)), false)
    assert.match(JSON.stringify(rejected), /\[REDACTED\]/)
    assert.deepEqual(readdirSync(policyRoot), [])
    assert.deepEqual(projected, ['test-agent', 'test-agent', 'test-agent', 'test-agent', 'test-agent'])
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('评测预览和执行只沿用显式原生或本次投影的模型环境', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture()
  const key = 'XIAOMI_TOKEN_PLAN_CN_API_KEY', marker = 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF'
  write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript([
    `key=os.environ.get("${key}")`,
    `print(json.dumps({"inherited":key=="fixture-platform-key","explicit":key=="fixture-explicit-key",`,
    ` "projected":key=="fixture-evaluation-key","marker":"${marker}" in os.environ}))`,
  ].join('\n')))
  let projectedEnvironment = {}
  const handler = createAgentsHandler(fx.root, undefined, {}, async agentId => ({
    policy: { agent_id: agentId, default: { provider: 'deepseek-official', model: 'fixture-model' } },
    environment: projectedEnvironment,
  }))
  const input = { source: 'business:test-agent', cases: ['U-CASE-001'] }
  const observations = []
  const environmentFacts = ({ inherited, explicit, projected, marker }) => ({ inherited, explicit, projected, marker })
  const evaluate = async () => {
    const preview = await rpc(handler, 'eval/preview', input)
    const started = await rpc(handler, 'eval/start', { ...input, run_id: preview.run_id })
    const final = await waitForJob(handler, started.run_id)
    assert.equal(final.status, 'completed')
    observations.push([environmentFacts(preview.result), environmentFacts(final.result)])
  }
  process.env.HEP_LLM_API_KEY_PROVIDER = 'xiaomi-token-plan-cn'
  process.env[marker] = key
  process.env[key] = 'fixture-platform-key'
  await evaluate()
  delete process.env[marker]
  process.env[key] = 'fixture-explicit-key'
  await evaluate()
  process.env[marker] = key
  process.env[key] = 'fixture-platform-key'
  projectedEnvironment = { [key]: 'fixture-evaluation-key' }
  await evaluate()
  const missing = { inherited: false, explicit: false, projected: false, marker: false }
  const explicit = { ...missing, explicit: true }
  const projected = { ...missing, projected: true }
  assert.deepEqual(observations, [[missing, missing], [explicit, explicit], [projected, projected]])
})

test('公开评测固定历史来源并给预览和Job传递同字节Mock映射，模型读取固定角色资产', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture(), policyRoot = join(fx.root, '.local/evaluation-jobs/model-policies')
  try {
    write(join(fx.root, 'business-agents/agents/test-agent/roles/analyst/AGENTS.md'), '当前工作树的新角色\n')
    write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript([
      'import hashlib,json,sys',
      'ref=sys.argv[sys.argv.index("--source-ref")+1]',
      'evaluation_source=sys.argv[sys.argv.index("--evaluation-source")+1]',
      'path=sys.argv[sys.argv.index("--mcp-fixture")+1]',
      'raw=open(path,"rb").read()',
      'print(json.dumps({"source_ref":ref,"evaluation_source":evaluation_source,"fixture":json.loads(raw),"fixture_sha256":hashlib.sha256(raw).hexdigest()}))',
    ].join('\n')))
    const selected = []
    const handler = createAgentsHandler(fx.root, undefined, {}, async (agentId, _model, candidate) => {
      selected.push({ agentId, candidate, role: readFileSync(join(candidate, 'roles/analyst/AGENTS.md'), 'utf8') })
      return { policy: { agent_id: agentId, default: { provider: 'fixture', model: 'fixture' } }, environment: {} }
    })
    const mcp_fixture = { schema_version: 1, mode: 'mock', connections: [{ server_id: 'readonly', original_url: 'http://original.test/mcp', url: 'http://mock.test/mcp' }] }
    const payload = { source: `business:test-agent@${fx.commit}`, source_ref: 'git:' + fx.commit, evaluation_source: 'current', mcp_fixture, cases: ['U-CASE-001'] }
    const preview = await rpc(handler, 'eval/preview', payload)
    const started = await rpc(handler, 'eval/start', { ...payload, run_id: preview.run_id }), final = await waitForJob(handler, started.run_id)
    assert.equal(final.status, 'completed')
    assert.deepEqual(final.result.fixture, mcp_fixture)
    assert.equal(final.result.fixture_sha256, preview.result.fixture_sha256)
    assert.equal(preview.result.source_ref, payload.source_ref)
    assert.equal(preview.result.evaluation_source, 'current')
    assert.equal(final.result.evaluation_source, 'current')
    assert.equal(selected.length, 2)
    assert.ok(selected.every(item => item.role === '# Analyst\n' && item.candidate.includes('.local/business-sources/')))
    assert.deepEqual(readdirSync(policyRoot), [])
    assert.match(readFileSync(join(fx.root, 'business-agents/agents/test-agent/roles/analyst/AGENTS.md'), 'utf8'), /当前工作树的新角色/)
    const invalid = await handler('eval/preview', { ...payload, source_ref: 'main' }, new AbortController().signal)
    assert.equal(invalid.ok, false)
    const invalidEvaluation = await handler('eval/preview', { ...payload, evaluation_source: 'other' }, new AbortController().signal)
    assert.equal(invalidEvaluation.ok, false)
    const invalidFixture = await handler('eval/preview', { ...payload, mcp_fixture: { ...mcp_fixture, mode: 'production' } }, new AbortController().signal)
    assert.equal(invalidFixture.ok, false)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('未配置模型投影且未选扩展参数时，评测仍保留原CLI来源解析入口', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture()
  try {
    write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), 'import json,sys\nprint(json.dumps({"source":sys.argv[sys.argv.index("--source")+1]}))\n')
    const value = await rpc(createAgentsHandler(fx.root), 'eval/preview', { source: 'business:test-agent', cases: ['U-CASE-001'] })
    assert.equal(value.result.source, 'business:test-agent', '来源是否可装载仍交由既有CLI判断，不增加前置缩窄')
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('开发对照的按需源码诊断绑定预览和启动，正式评测默认不改', async t => {
  const { createAgentsHandler } = await loadServer(), fx = fixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const inputsSha256 = '7'.repeat(64)
  write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript([
    'def value(flag): return sys.argv[sys.argv.index(flag)+1] if flag in sys.argv else None',
    `print(json.dumps({"source_diagnosis":value("--source-diagnosis"),"inputs_sha256":"${inputsSha256}","expected":value("--expected-inputs-sha256")}))`,
  ].join('\n')))
  const handler = createAgentsHandler(fx.root), signal = new AbortController().signal
  const request = { source: 'business:test-agent', cases: ['U-CASE-001'], mode: 'full', executor: 'api', review: 'ai' }
  const formal = await rpc(handler, 'eval/preview', request)
  assert.equal(formal.command.includes('--source-diagnosis'), false)
  assert.equal(formal.result.source_diagnosis, null)
  const explicit = await rpc(handler, 'eval/preview', { ...request, source_diagnosis: 'always' })
  assert.equal(explicit.result.source_diagnosis, 'always')

  const development = { ...request, source_diagnosis: 'on-failure' }
  for (const invalid of [{ source_diagnosis: 'never' }, { source_diagnosis: null }, { executor: 'browser' }, { review: undefined }, { review: 'none' }]) {
    const rejection = await handler('eval/preview', { ...development, ...invalid }, signal)
    assert.equal(rejection.ok, false)
    assert.equal(rejection.error.code, 'invalid_request')
  }
  const preview = await rpc(handler, 'eval/preview', development)
  assert.equal(preview.result.source_diagnosis, 'on-failure')
  assert.equal(preview.command[preview.command.indexOf('--source-diagnosis') + 1], 'on-failure')
  const requestWithRun = { ...development, run_id: preview.run_id }
  const conflict = await handler('eval/start', { ...requestWithRun, source_diagnosis: 'always' }, signal)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'conflict')
  assert.equal(existsSync(join(fx.root, 'evolution/runs', preview.run_id)), false)
  const started = await rpc(handler, 'eval/start', requestWithRun)
  const finished = await waitForJob(handler, started.run_id)
  assert.equal(started.run_id, preview.run_id)
  assert.equal(finished.status, 'completed')
  assert.equal(finished.result.source_diagnosis, 'on-failure')
  assert.equal(finished.result.expected, inputsSha256)
})

test('从 Run 转入的用例经过普通编辑仍保留来源引用，注释不进入输入与预期', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const path = join(fx.root, 'business-agents/agents/test-agent/evaluation.md')
    const provenance = '<!-- source_run_id: run-11111111-1111-4111-8111-111111111111; source_case_id: U-ORIGINAL-001 -->'
    write(path, readFileSync(path, 'utf8').replace('**用户输入**', provenance + '\n\n**用户输入**'))
    const handler = createAgentsHandler(fx.root)
    const document = await rpc(handler, 'cases/read', { experiment_id: 'business:test-agent', case_id: 'U-CASE-001' })
    const saved = await rpc(handler, 'cases/update', { experiment_id: 'business:test-agent', case_id: 'U-CASE-001', title: '编辑后名称', inputs: ['ping'], expected_behavior: '返回 pong。', fast: true, expected_sha256: document.sha256 })
    assert.ok(readFileSync(path, 'utf8').includes(provenance), '普通用例编辑不应静默删除运行来源')
    assert.deepEqual(saved.case.inputs, ['ping']); assert.equal(saved.case.expected_behavior, '返回 pong。')
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('评测列表只展示冻结业务 Run，旧清单无法从可变 Experiment 补足身份', async t => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  t.after(() => rm(fx.root, { recursive: true, force: true }))
  const workspace = JSON.parse(readFileSync(join(fx.root, 'workspace.json'), 'utf8'))
  const historicalId = 'EXP-test-agent-001'
  const historicalSource = `experiment:${historicalId}`
  const businessSource = `business:test-agent@${fx.commit}`
  write(join(fx.root, 'evolution/experiments', historicalId, 'change.yaml'),
    `agent_id: test-agent\nexperiment_id: ${historicalId}\n`)
  function seed(runId, source, manifest) {
    const time = '2026-11-22T00:00:00Z'
    write(join(fx.root, '.local/evaluation-jobs', `${runId}.json`), JSON.stringify({
      schema_version: '2.0', run_id: runId, source, asset_root: fx.root, workspace_id: workspace.id,
      status: 'completed', started_at: time, updated_at: time, stdout: '', stderr: '',
    }))
    const run = join(fx.root, 'evolution/runs', runId)
    write(join(run, 'run.yaml'), JSON.stringify({ run_id: runId, source_id: source, status: 'completed', ...manifest }))
    write(join(run, 'inputs.lock.json'), JSON.stringify({ run_id: runId, source_id: source }))
  }
  const businessRun = 'run-11111111-1111-4111-8111-111111111111'
  const historicalRun = 'run-22222222-2222-4222-8222-222222222222'
  const incompleteRun = 'run-33333333-3333-4333-8333-333333333333'
  seed(businessRun, businessSource, { agent_id: 'test-agent' })
  seed(historicalRun, historicalSource, { experiment_id: historicalId })
  seed(incompleteRun, businessSource, {})
  const before = snapshot(fx.root)
  const list = await rpc(createAgentsHandler(fx.root), 'eval/list')
  assert.deepEqual(list.runs.map(({ run_id, agent_id, experiment_id }) => ({ run_id, agent_id, experiment_id })), [
    { run_id: businessRun, agent_id: 'test-agent', experiment_id: businessSource },
  ])
  assert.deepEqual(list.pending, [])
  assert.deepEqual(list.errors.map(({ path, code }) => [path, code]).sort(), [historicalRun, incompleteRun]
    .map(id => [`evaluation-jobs/${id}.json`, 'run_read_failed']))
  assert.deepEqual(snapshot(fx.root), before)
})

test('eval job status parses redacted stdout result', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript('import json\nprint(json.dumps({"status":"ok","token":"secret-value","api_key":"key-value"}))\n'))
    const handler = createAgentsHandler(fx.root)
    const started = await startEvaluation(handler, { source: 'business:test-agent', mode: 'fast', executor: 'api', review: 'none' })
    const status = await waitForJob(handler, started.run_id)
    assert.equal(status.status, 'completed')
    assert.match(started.run_id, /^run-[0-9a-f-]{36}$/)
    assert.equal(started.job_id, undefined)
    assert.equal(status.job_id, undefined)
    assert.equal(status.result.token, '[REDACTED]')
    assert.equal(status.stdout.includes('secret-value'), false)
    assert.equal(status.result.api_key, '[REDACTED]')
    assert.equal(status.stdout.includes('key-value'), false)
    assert.match(status.log_note, /截断显示/)
    const listed = await rpc(createAgentsHandler(fx.root), 'eval/list')
    assert.equal(listed.runs[0].run_id, started.run_id)
    assert.equal(listed.runs[0].agent_id, 'test-agent')
    assert.equal(listed.runs[0].experiment_id, 'business:test-agent')
    assert.equal(listed.runs[0].status, 'completed')
    assert.equal(listed.jobs, undefined)
    assert.deepEqual(listed.errors, [])
    const alias = await rpc(handler, 'eval/status', { job_id: started.run_id })
    assert.equal(alias.run_id, started.run_id, '原查询参数只作为同一个 Run 的兼容入口')
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('评测预览预留统一 Run ID，未预览和参数漂移不能启动，创建失败清除且旧提交不重放', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const script = join(fx.root, 'runtime/adapters/dsh-container/dsh-eval')
    write(script, [
      'import json,sys,pathlib',
      'if "--dry-run" in sys.argv: print(json.dumps({"case_ids":["U-CASE-001"]}));sys.exit(0)',
      '(pathlib.Path.cwd()/"attempts.log").open("a").write("attempt\\n")',
      'print("fixture-initialization-failed",file=sys.stderr)',
      'sys.exit(2)',
    ].join('\n'))
    const handler = createAgentsHandler(fx.root)
    const payload = { source: 'business:test-agent', mode: 'fast', executor: 'api', review: 'none' }
    const absent = await handler('eval/start', { ...payload, run_id: `run-${randomUUID()}` }, new AbortController().signal)
    assert.equal(absent.ok, false)
    assert.equal(absent.error.code, 'creation_expired')
    assert.equal(existsSync(join(fx.root, 'attempts.log')), false)
    const preview = await rpc(handler, 'eval/preview', payload)
    assert.match(preview.run_id, /^run-[0-9a-f-]{36}$/)
    const prepared = await rpc(handler, 'eval/status', { run_id: preview.run_id })
    assert.equal(prepared.status, 'prepared')
    assert.equal(prepared.run_created, false)
    assert.equal((await rpc(handler, 'eval/list')).runs.length, 0)
    const conflict = await handler('eval/start', { ...payload, run_id: preview.run_id, mode: 'full' }, new AbortController().signal)
    assert.equal(conflict.ok, false)
    assert.equal(conflict.error.code, 'conflict')
    assert.equal(existsSync(join(fx.root, 'attempts.log')), false)
    const failed = await handler('eval/start', { ...payload, run_id: preview.run_id }, new AbortController().signal)
    assert.equal(failed.ok, false)
    assert.equal(failed.error.code, 'creation_failed')
    assert.match(failed.error.message, /fixture-initialization-failed/)
    assert.equal(existsSync(join(fx.root, '.local/evaluation-jobs', `${preview.run_id}.json`)), false)
    assert.equal(existsSync(join(fx.root, 'evolution/runs', preview.run_id)), false)
    const listed = await rpc(handler, 'eval/list')
    assert.deepEqual(listed.runs, [])
    assert.deepEqual(listed.errors, [])
    const missing = await handler('eval/status', { run_id: preview.run_id }, new AbortController().signal)
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'not_found')
    const repeated = await handler('eval/start', { ...payload, run_id: preview.run_id }, new AbortController().signal)
    assert.equal(repeated.ok, false)
    assert.equal(repeated.error.code, 'creation_expired')
    assert.equal(readFileSync(join(fx.root, 'attempts.log'), 'utf8'), 'attempt\n')
    const next = await rpc(handler, 'eval/preview', payload)
    assert.notEqual(next.run_id, preview.run_id)
    const cancelled = await rpc(handler, 'eval/cancel', { run_id: next.run_id })
    assert.equal(cancelled.status, 'cancelled')
    const late = await handler('eval/start', { ...payload, run_id: next.run_id }, new AbortController().signal)
    assert.equal(late.ok, false)
    assert.equal(late.error.code, 'creation_expired')
    assert.equal(readFileSync(join(fx.root, 'attempts.log'), 'utf8'), 'attempt\n')
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

for (const stopped of [true, false]) test(`取消评测等待 CLI 收尾；实例停止${stopped ? '已确认才显示 cancelled' : '未确认显示 failed'}`, async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    write(join(fx.root, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript([
      'import signal,time,json,sys',
      'if "--dry-run" in sys.argv: print(json.dumps({"case_ids":["U-CASE-001"]}));sys.exit(0)',
      'def cancelled(*_args):',
      '    time.sleep(.15)',
      `    _fixture_commit(${stopped ? '"cancelled",True' : '"failed",False'})`,
      `    print(json.dumps({"cancelled":True,"instance_stopped":${stopped ? 'True' : 'False'},"run_id":_fixture_id}),flush=True)`,
      '    raise SystemExit(2)',
      'signal.signal(signal.SIGTERM,cancelled)',
      'print("cancellation-ready",file=sys.stderr,flush=True)',
      'time.sleep(30)',
    ].join('\n')))
    const handler = createAgentsHandler(fx.root)
    const started = await startEvaluation(handler, { source: 'business:test-agent' })
    for (let attempt = 0; attempt < 40; attempt++) {
      if ((await rpc(handler, 'eval/status', { run_id: started.run_id })).stderr.includes('cancellation-ready')) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const cancelling = await rpc(handler, 'eval/cancel', { run_id: started.run_id })
    assert.equal(cancelling.status, 'cancelling')
    assert.equal((await rpc(handler, 'eval/status', { run_id: started.run_id })).status, 'cancelling')
    assert.equal((await rpc(handler, 'eval/cancel', { run_id: started.run_id })).status, 'cancelling')
    let status
    for (let attempt = 0; attempt < 40; attempt++) {
      status = await rpc(handler, 'eval/status', { run_id: started.run_id })
      if (!['running', 'cancelling'].includes(status.status)) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    status = await waitForJob(handler, started.run_id)
    assert.equal(status.status, stopped ? 'cancelled' : 'failed')
    assert.equal(status.result.instance_stopped, stopped)
    if (!stopped) assert.match(status.error, /清理尚未确认/)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('Run 摘要按冻结范围分页并保留判定，不读取任一 Case 的响应或轨迹', async t => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const base = join(fx.root, 'evolution/runs', runId)
  try {
    write(join(base, 'run.yaml'), 'run_id: ' + runId + '\nsource_id: business:test-agent\nexperiment_id: business:test-agent\nagent_id: test-agent\nstatus: completed\nevaluation_ref: agents/test-agent/evaluation.md\n')
    write(join(base, 'summary.json'), JSON.stringify({ run_id: runId, effective_verdict: 'failed' }))
    write(join(base, 'evidence/U-CASE-002/response.json'), 'unparseable payload from another case')
    write(join(base, 'evidence/U-CASE-003/trace.jsonl'), 'unparseable trace from another case')
    const handler = createAgentsHandler(fx.root)
    for (const count of [12, 60, 120]) {
      const cases = Array.from({ length: count }, (_, index) => ({
        case_id: `U-CASE-${String(index + 1).padStart(3, '0')}`, title: '代表业务说明'.repeat(180), inputs: ['原文'.repeat(300)]
      }))
      write(join(base, 'inputs.lock.json'), JSON.stringify({ evaluation_cases: cases,
        case_catalog: [...cases.map(row => ({ case_id: row.case_id })), { case_id: 'U-CASE-999' }] }))
      write(join(base, 'results.jsonl'), [{ input_id: cases[0].case_id, verdict: 'passed', evidence_ref: 'evidence/U-CASE-001/response.json' },
        { input_id: cases.at(-1).case_id, verdict: 'failed', evidence_ref: 'evidence/U-CASE-001/response.json' }].map(row => JSON.stringify(row)).join('\n'))
      const all = []
      let maxBytes = 0
      let case_cursor
      do {
        const page = await rpc(handler, 'runs/summary', { run_id: runId, case_cursor })
        assert.equal(page.run_id, runId)
        assert.equal(page.effective_verdict, 'failed')
        assert.equal(page.case_counts.total, count)
        assert.equal(page.case_counts.pending, count - 2)
        assert.equal(page.uncovered_case_count, 1)
        maxBytes = Math.max(maxBytes, Buffer.byteLength(JSON.stringify(page)))
        assert.ok(maxBytes <= 7800)
        all.push(...page.cases)
        case_cursor = page.next_case_cursor
      } while (case_cursor !== null)
      assert.deepEqual(all.map(row => row.case_id), cases.map(row => row.case_id))
      assert.equal(all[0].verdict, 'passed')
      assert.equal(all.at(-1).verdict, 'failed')
      assert.equal(all[0].inputs, undefined)
      t.diagnostic(`${count} Case 的最大摘要页 ${maxBytes} B`)
    }
    const selected = await rpc(handler, 'runs/show', { run_id: runId, case_id: 'U-CASE-001' })
    assert.equal(selected.cases.length, 1)
    assert.equal(selected.cases[0].frozen.inputs[0], '原文'.repeat(300))
    await assert.rejects(() => rpc(handler, 'runs/summary', { run_id: runId, case_cursor: -1 }), /invalid_request:/)
    await rm(join(base, 'inputs.lock.json'))
    const legacy = await rpc(handler, 'runs/summary', { run_id: runId })
    assert.equal(legacy.case_counts, null)
    assert.equal(legacy.next_case_cursor, null)
    assert.match(legacy.model_projection, /未知/)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

for (const legacy of [false, true]) test(`Run evidence reads ${legacy ? 'legacy selection with unknown contract' : 'frozen case'}, redacts and never rewrites records`, async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const base = join(fx.root, 'evolution/runs', runId)
  try {
    write(join(base, 'run.yaml'), 'run_id: ' + runId + '\nsource_id: business:test-agent\nexperiment_id: business:test-agent\nagent_id: test-agent\nstatus: completed\nevaluation_ref: agents/test-agent/evaluation.md\n')
    const inputs = JSON.stringify(legacy
      ? { evaluation_selection: { case_ids: ['U-CASE-001'] } }
      : { evaluation_cases: [{ case_id: 'U-CASE-001', inputs: ['ping'] }] })
    write(join(base, 'inputs.lock.json'), inputs)
    write(join(base, 'summary.json'), '{"status":"completed"}')
    const trace = JSON.stringify({ event: { type: 'session/created', createdAt: 1, data: { token: 'fixture-secret-value' } } }) + '\n'
    write(join(base, 'evidence/U-CASE-001/trace.jsonl'), trace)
    const handler = createAgentsHandler(fx.root)
    const shown = await rpc(handler, 'runs/show', { run_id: runId })
    assert.equal(shown.cases[0].case_id, 'U-CASE-001')
    if (legacy) {
      assert.equal(shown.cases[0].frozen, null)
      assert.equal(shown.cases[0].contract_changed, null)
      assert.ok(shown.missing.some(item => item.includes('未冻结 Case 定义')))
    } else assert.equal(shown.cases[0].frozen.inputs[0], 'ping')
    const payload = { run_id: runId, case_id: 'U-CASE-001', filename: 'trace.jsonl' }
    const evidence = await rpc(handler, 'runs/evidence', payload)
    assert.equal(evidence.truncated, false)
    assert.match(evidence.content, /session\/created/)
    assert.match(evidence.content, /REDACTED/)
    assert.equal(evidence.content.includes('fixture-secret-value'), false)
    assert.equal(readFileSync(join(base, 'inputs.lock.json'), 'utf8'), inputs)
    assert.equal(readFileSync(join(base, 'evidence/U-CASE-001/trace.jsonl'), 'utf8'), trace)
    await assert.rejects(() => rpc(handler, 'runs/evidence', { ...payload, filename: '../../inputs.lock.json' }), /not_found:/)
    await assert.rejects(() => rpc(handler, 'runs/evidence', { ...payload, filename: 'tools.jsonl' }), /not_found:/)
    write(join(base, 'evidence/U-CASE-001/tools.jsonl'), JSON.stringify({ event: { type: 'session/created' }, long: 'a'.repeat(70 * 1024) }) + '\n')
    const bounded = await rpc(handler, 'runs/evidence', { ...payload, filename: 'tools.jsonl' })
    assert.equal(bounded.truncated, true)
    assert.ok(Buffer.byteLength(bounded.content) <= 64 * 1024)
    write(join(base, 'evidence/U-CASE-001/tools.jsonl'), JSON.stringify({ token: 'truncated-fixture-secret'.repeat(4000) }) + '\n')
    const partialSecret = await rpc(handler, 'runs/evidence', { ...payload, filename: 'tools.jsonl' })
    assert.equal(partialSecret.truncated, true)
    assert.match(partialSecret.content, /REDACTED/)
    assert.equal(partialSecret.content.includes('truncated-fixture-secret'), false)
    const outside = join(fx.root, 'outside.json')
    write(outside, '{"token":"outside-secret"}')
    symlinkSync(outside, join(base, 'evidence/U-CASE-001/judge.json'))
    await assert.rejects(() => rpc(handler, 'runs/evidence', { ...payload, filename: 'judge.json' }), /path_rejected:/)
    await assert.rejects(() => rpc(handler, 'runs/show', { run_id: runId }), /path_rejected:/)
  } finally {
    await rm(fx.root, { recursive: true, force: true })
  }
})

test('Run 单例证据只读冻结范围和指定文件，拒绝不一致身份及越界目录', async () => {
  const { createAgentsHandler } = await loadServer(), { root } = fixture()
  const handler = createAgentsHandler(root)
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const base = join(root, 'evolution/runs', runId)
  const manifest = 'run_id: ' + runId + '\nsource_id: business:test-agent\nagent_id: test-agent\nstatus: running\n'
  write(join(base, 'run.yaml'), manifest)
  const payload = { run_id: runId, case_id: 'U-FIX-001', filename: 'checks.json' }
  const read = (change = {}) => rpc(handler, 'runs/evidence', { ...payload, ...change })
  const lock = value => write(join(base, 'inputs.lock.json'), JSON.stringify(value))
  lock({ evaluation_cases: [{ case_id: payload.case_id }] })
  write(join(base, 'evidence', payload.case_id, 'checks.json'), '{"ok":true}')
  write(join(base, 'evidence', payload.case_id, 'response.json'), '不完整的其他证据')
  write(join(base, 'results.jsonl'), '尚未写完的独立结果')
  assert.equal(JSON.parse((await read()).content).ok, true)
  const summary = await rpc(handler, 'runs/summary', { run_id: runId })
  assert.deepEqual(summary.cases, [{ case_id: payload.case_id, verdict: null }])
  assert.equal(summary.case_counts, null)
  const index = await rpc(handler, 'runs/index', { agent_id: 'test-agent' })
  assert.deepEqual(index.experiments[0].runs.map(row => row.run_id), [runId])
  const overview = await rpc(handler, 'runs/overview')
  assert.deepEqual(overview.agents[0].experiments, index.experiments)
  await assert.rejects(read({ case_id: 'U-OTHER-002' }), /run_read_failed/)
  lock({ run_id: '其他 Run', evaluation_cases: [{ case_id: payload.case_id }] })
  await assert.rejects(read(), /run_read_failed/)
  lock({ evaluation_selection: { case_ids: ['nested/case'] } })
  await assert.rejects(read({ case_id: 'nested/case' }), /path_rejected/)
  const revision = 'a'.repeat(40)
  write(join(base, 'run.yaml'), manifest.replace('business:test-agent', 'business:test-agent/variants/VAR-sample@' + revision))
  lock({ evaluation_cases: [{ case_id: payload.case_id }] })
  await assert.rejects(read(), /run_read_failed/)
  lock({ variant_id: 'VAR-sample', source_ref: 'git:' + revision, source_path: 'agents/test-agent/variants/VAR-sample',
    evaluation_cases: [{ case_id: payload.case_id }] })
  assert.equal(JSON.parse((await read()).content).ok, true)
})

test('Run 详情与对照核对封存字节、历史来源、复核和工具回执，再展示差异', async () => {
  const { createAgentsHandler } = await loadServer(), { root, agent } = fixture()
  const handler = createAgentsHandler(root), ids = ['run-11111111-1111-4111-8111-111111111111', 'run-22222222-2222-4222-8222-222222222222']
  const caseId = 'U-CASE-001', ref = 'evidence/' + caseId + '/'
  const base = id => join(root, 'evolution/runs', id)
  const lock = id => join(base(id), 'inputs.lock.json')
  const show = id => rpc(handler, 'runs/show', { run_id: id, case_id: caseId })
  const compare = () => rpc(handler, 'runs/compare', { left: ids[0], right: ids[1], case_id: caseId })
  const sha = text => createHash('sha256').update(text).digest('hex')
  for (const id of ids) {
    const originals = {
      'results.jsonl': JSON.stringify({ input_id: caseId, evidence_ref: ref + 'trace.jsonl', verdict: 'passed', execution_status: 'completed', observation: '已读' }),
      'analysis.json': JSON.stringify({ scenes: [{ case_reviews: [{ case_id: caseId, reviewed_verdict: 'inconclusive', evidence_refs: [ref + 'missing.json'] }] }],
        source_diagnosis: { status: 'not_requested', findings: [] } }),
      'summary.json': JSON.stringify({ run_id: id, effective_verdict: 'inconclusive', token: 'fixture\"quoted-secret' }),
      'report.md': '# 合成报告',
    }
    write(join(base(id), 'run.yaml'), 'run_id: ' + id + '\nstatus: completed\nagent_id: test-agent\nsource_id: business:test-agent\nevaluation_ref: agents/test-agent/evaluation.md\n' +
      Object.entries(originals).map(([name, data]) => name.split('.')[0] + '_sha256: ' + sha(data)).join('\n'))
    for (const [name, data] of Object.entries(originals)) write(join(base(id), name), data)
    write(lock(id), JSON.stringify({ evaluation_path: join(agent, 'evaluation.md'), source_diagnosis_mode: 'on-failure', review_contract: { schema_version: 1 },
      evaluation_cases: [{ case_id: caseId, title: '旧合同', inputs: ['旧输入'] }], mcp_fixture: { sha256: sha('{"mode":"fixture"}') } }))
    write(join(base(id), 'evidence/mcp-fixture.json'), '{"mode":"fixture"}')
    write(join(base(id), ref, 'trace.jsonl'), '{"event":{"createdAt":1}}\n')
    write(join(base(id), ref, 'response.json'), JSON.stringify({ assistant_texts: [id], turns: [{ route: { model: 'fixture' }, tool_names: ['read'] }] }))
    const events = [
      { type: 'tool/call', data: { callId: '1', name: 'read' } },
      { type: 'tool/result', data: { message: { source: { callId: '1' } } } },
      { type: 'plugin:hep-evaluation/command-tool-result', data: { call_id: '2', name: 'ledger.read', command_id: 'ledger', is_error: false } },
    ]
    write(join(base(id), ref, 'tools.jsonl'), events.map(event => JSON.stringify({ event })).join('\n'))

  }
  const view = await show(ids[0]), selected = view.cases[0]
  assert.equal(view.summary.token, '[REDACTED]')
  assert.equal(selected.frozen.inputs[0], '旧输入')
  assert.equal(selected.current.inputs[0], 'ping')
  assert.equal(selected.contract_changed, true)
  assert.equal(selected.session_created_at, '1970-01-01T00:00:00.001000+00:00')
  assert.equal(selected.review.reviewed_verdict, 'inconclusive')
  assert.deepEqual(selected.tool_calls, [{ name: 'read', status: 'ok', error_code: null },
    { name: 'ledger.read', origin: 'native-command', command_id: 'ledger', status: 'ok' }])
  assert.equal(selected.evidence[0].present, true)
  assert.equal(selected.evidence[1].present, false)
  const paired = await compare()
  assert.equal(paired.cases[0].observed_change, '记录有差异')
  assert.deepEqual(paired.cases[0].left_output, [ids[0]])
  assert.equal(paired.markdown, undefined)
  write(join(base(ids[1]), 'evidence/mcp-fixture.json'), '{}')
  await assert.rejects(compare(), /摘要不匹配/)
  write(join(base(ids[1]), 'report.md'), '改写')
  await assert.rejects(compare(), /report.md 摘要不匹配/)
  const changed = JSON.parse(readFileSync(lock(ids[0]), 'utf8'))
  changed.independent_evaluation = { manifest_sha256: 'a'.repeat(64) }
  changed.source_id = 'business:test-agent'
  write(lock(ids[0]), JSON.stringify(changed))
  const independent = await show(ids[0])
  assert.equal(independent.cases[0].current, null)
  assert.deepEqual(independent.cases[0].frozen, selected.frozen)
  assert.ok(independent.missing.some(note => note.includes('固定业务提交')))
  write(join(base(ids[0]), 'analysis.json'), '{"source_diagnosis":{"status":"not_requested"}}')
  await assert.rejects(show(ids[0]), /封存 analysis.json 摘要不匹配/)
})

test('Run 读取不阻塞服务，取消和失败返回明确错误', async t => {
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const { createAgentsHandler } = await loadServer()
  const handler = createAgentsHandler(root)
  let settled = false
  const pending = handler('runs/index', { agent_id: 'test-agent' }, new AbortController().signal).then(result => { settled = true; return result })
  assert.equal(settled, false)
  assert.deepEqual((await pending).value.experiments, [])
  const abort = new AbortController()
  const cancelled = handler('runs/index', { agent_id: 'test-agent' }, abort.signal)
  abort.abort()
  assert.equal((await cancelled).error.code, 'aborted')
  write(join(root, 'evolution/runs'), '此处应为目录')
  const failed = await handler('runs/index', { agent_id: 'test-agent' }, new AbortController().signal)
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'run_read_failed')

})

test('智能体详情异步解析真实评测合同，损坏业务 Harness 返回失败且不读历史目录', async () => {
  const { root, agent } = fixture(), { createAgentsHandler } = await loadServer()
  const handler = createAgentsHandler(root)
  let settled = false
  const pending = handler('detail', {agent_id: 'test-agent'}, new AbortController().signal).then(result => {settled = true; return result})
  assert.equal(settled, false)
  assert.equal((await pending).ok, true)
  write(join(agent, 'harness.yaml'), '- invalid-top-level\n')
  assert.equal((await handler('detail', {agent_id: 'test-agent'}, new AbortController().signal)).ok, false)
  const listed = await rpc(handler, 'list')
  assert.equal(typeof listed.source_catalog.errors['test-agent'], 'string')
})

test('业务 Harness 缺失、目录代替文件与 YAML 语法错误均拒绝详情读取', async () => {
  const { root, agent } = fixture(), { createAgentsHandler } = await loadServer(), handler = createAgentsHandler(root)
  const file = join(agent, 'harness.yaml')
  await rm(file)
  const missing = await handler('detail', {agent_id: 'test-agent'}, new AbortController().signal)
  assert.equal(missing.ok, false); assert.equal(missing.error.details.filesystem_code, 'ENOENT')
  mkdirSync(file)
  const directory = await handler('detail', {agent_id: 'test-agent'}, new AbortController().signal)
  assert.equal(directory.ok, false); assert.equal(directory.error.details.filesystem_code, 'EISDIR')
  await rm(file, {recursive:true}); write(file, 'agent: [\n')
  assert.equal((await handler('detail', {agent_id: 'test-agent'}, new AbortController().signal)).ok, false)
  assert.equal(typeof (await rpc(handler, 'list')).source_catalog.errors['test-agent'], 'string')
})

test('用例按选中区块保存，多轮与档位回读一致，冲突和无效内容不改源文件', async t => {
  const { createAgentsHandler } = await loadServer()
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'business-agents/agents/test-agent/evaluation.md')
  const first = readFileSync(file, 'utf8')
  const following = '\n## 第二场景\n\n#### U-CASE-002 保留原文\n\n**用户输入**\n\n> untouched\n\n**预期**\n\n原样保留。\n'
  write(file, first + following)
  const handler = createAgentsHandler(root)
  const base = { experiment_id: 'business:test-agent', case_id: 'U-CASE-001' }
  const before = await rpc(handler, 'cases/read', base)
  assert.deepEqual(await rpc(handler, 'cases/read', { agent_id: 'test-agent', case_id: base.case_id }), before)
  assert.deepEqual(before.case.inputs, ['ping'])
  const update = { ...base, title: '多轮保存', inputs: ['first\n\ncontinued', 'second'], expected_behavior: '返回两轮的真实结果。', fast: false, expected_sha256: before.sha256 }
  const saved = await rpc(handler, 'cases/update', update)
  assert.deepEqual(saved.case.inputs, update.inputs)
  assert.equal(saved.case.title, update.title)
  assert.equal(saved.case.expected_behavior, update.expected_behavior)
  assert.equal(saved.case.tier, 'full')
  assert.equal(saved.case.scene, '基础')
  const current = readFileSync(file, 'utf8')
  assert.ok(current.endsWith(following))
  assert.ok(current.startsWith('# Evaluation\n\n## 基础\n\n'))
  await assert.rejects(() => rpc(handler, 'cases/update', update), /conflict:/)
  await assert.rejects(() => rpc(handler, 'cases/update', { ...update, expected_sha256: saved.sha256, expected_behavior: '预期\n\n#### U-CASE-003 注入新用例\n\n**用户输入**\n> unexpected\n\n**预期**\nno' }), /invalid_request:/)
  assert.equal(readFileSync(file, 'utf8'), current)
  assert.deepEqual((await rpc(handler, 'cases/list', { agent_id: 'test-agent' })).cases.map(row => row.id), ['U-CASE-001', 'U-CASE-002'])
})

test('反馈补充已有用例复用文件摘要确认，保留邻接用例和来源证据', async t => {
  const { createAgentsHandler, updateCaseFromFeedback } = await loadServer()
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'business-agents/agents/test-agent/evaluation.md')
  const following = '\n## 第二场景\n\n#### U-CASE-002 保留原文\n\n**用户输入**\n\n> untouched\n\n**预期**\n\n原样保留。\n'
  const content = readFileSync(file, 'utf8') + following
  write(file, content)
  const handler = createAgentsHandler(root), signal = new AbortController().signal
  const base = { experiment_id: 'business:test-agent', case_id: 'U-CASE-001' }
  const before = await rpc(handler, 'cases/read', base)
  const input = { ...base, title: before.case.title, inputs: before.case.inputs,
    expected_behavior: `复测条件\n\n固定两条样例记录。\n\n预期行为\n\n${before.case.expected_behavior}\n\n同时核对样例行数。`, fast: false, expected_sha256: before.sha256 }
  const source = { id: 'feedback-00000000-0000-4000-8000-000000000001' }
  const preview = await updateCaseFromFeedback(root, input, source, signal)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.equal(preview.value.written, false)
  assert.match(preview.value.diff, /\+同时核对样例行数。/)
  assert.equal(readFileSync(file, 'utf8'), content)
  const stale = await updateCaseFromFeedback(root, input, { ...source, expectedPreview: '9'.repeat(64) }, signal)
  assert.equal(stale.error.code, 'conflict')
  assert.equal(readFileSync(file, 'utf8'), content)
  const applied = await updateCaseFromFeedback(root, input, { ...source, expectedPreview: preview.value.sha256 }, signal)
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(applied.value.case.expected_behavior, input.expected_behavior)
  const current = readFileSync(file, 'utf8')
  assert.ok(current.endsWith(following))
  const reopened = await rpc(handler, 'cases/create-context', { experiment_id: base.experiment_id, source_feedback_id: source.id })
  assert.equal(reopened.linked_case.id, base.case_id)
})

test('带反馈来源的用例写入只能经反馈复核入口', async t => {
  const { createAgentsHandler } = await loadServer()
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const handler = createAgentsHandler(root), signal = new AbortController().signal
  const experiment_id = 'business:test-agent'
  const before = await rpc(handler, 'cases/create-context', { experiment_id })
  const draft = { ...before.draft, title: '复测目录', inputs: ['查询示例目录'], expected_behavior: '返回示例条目。', expected_sha256: before.sha256 }
  const feedback = { source_feedback_id: 'feedback-00000000-0000-4000-8000-000000000001', source_feedback_digest: 'sha256:' + 'a'.repeat(64) }
  for (const endpoint of ['cases/create-preview', 'cases/create']) {
    const rejected = await handler(endpoint, { ...draft, experiment_id, ...feedback }, signal)
    assert.equal(rejected.error.code, 'confirmation_required')
  }
  assert.equal((await rpc(handler, 'cases/create-preview', { ...draft, experiment_id })).written, false)
  assert.equal((await rpc(handler, 'cases/create-context', { experiment_id, source_feedback_id: feedback.source_feedback_id })).sha256, before.sha256)
})

test('删除用例沿用 dry 保存和摘要校验，Run 删除只移除选中证据', async t => {
  const { createAgentsHandler } = await loadServer()
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'business-agents/agents/test-agent/evaluation.md'), first = readFileSync(file, 'utf8')
  write(file, first + '\n#### U-CASE-002 待删除\n\n**用户输入**\n> second\n\n**预期**\n保留第一条。\n')
  const runId = 'run-22222222-2222-4222-8222-222222222222'
  const runPath = join(root, 'evolution/runs', runId)
  const frozen = JSON.stringify({ run_id: runId, evaluation_cases: [{ case_id: 'U-CASE-002', inputs: ['second'], expected_behavior: '保留第一条。' }] })
  write(join(runPath, 'run.yaml'), `run_id: ${runId}\nagent_id: test-agent\nsource_id: business:test-agent\nexperiment_id: business:test-agent\nstatus: completed\n`)
  write(join(runPath, 'inputs.lock.json'), frozen)
  const handler = createAgentsHandler(root), target = { experiment_id: 'business:test-agent', case_id: 'U-CASE-002' }
  const before = await rpc(handler, 'cases/read', target)
  await assert.rejects(() => rpc(handler, 'cases/delete', { ...target, expected_sha256: 'a'.repeat(64) }), /conflict:/)
  await rpc(handler, 'cases/delete', { ...target, expected_sha256: before.sha256 })
  assert.equal(readFileSync(file, 'utf8').trim(), first.trim())
  assert.equal(readFileSync(join(runPath, 'inputs.lock.json'), 'utf8'), frozen)
  const last = await rpc(handler, 'cases/read', { ...target, case_id: 'U-CASE-001' })
  await assert.rejects(() => rpc(handler, 'cases/delete', { ...target, case_id: 'U-CASE-001', expected_sha256: last.sha256 }), /至少保留一个/)
  assert.deepEqual(await rpc(handler, 'runs/delete', { run_ids: [runId] }), { deleted: [runId], failed: [] })
  assert.equal(existsSync(runPath), false)
  assert.equal(readFileSync(file, 'utf8').trim(), first.trim())
})

test('用例解析与摘要来自同一次读取，解析期间的外部修改不会混入口径', async t => {
  const { createAgentsHandler } = await loadServer()
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'business-agents/agents/test-agent/evaluation.md')
  const handler = createAgentsHandler(root)
  const pending = rpc(handler, 'cases/read', { experiment_id: 'business:test-agent', case_id: 'U-CASE-001' })
  write(file, readFileSync(file, 'utf8').replace('> ping', '> changed'))
  const read = await pending
  assert.deepEqual(read.case.inputs, ['ping'])
  assert.notEqual(read.sha256, (await rpc(handler, 'cases/read', { experiment_id: 'business:test-agent', case_id: 'U-CASE-001' })).sha256)
})

test('用例保存保留预期中的普通四级小节，其他 Case 原文不变', async t => {
  const { createAgentsHandler } = await loadServer()
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'business-agents/agents/test-agent/evaluation.md')
  const following = '\n#### U-CASE-002 原样保留\n\n**用户输入**\n\n> second\n\n**预期**\n\n不变。\n'
  write(file, readFileSync(file, 'utf8') + '\n#### 判定细节\n\n旧的详细标准。\n' + following)
  const handler = createAgentsHandler(root)
  const base = { experiment_id: 'business:test-agent', case_id: 'U-CASE-001' }
  const before = await rpc(handler, 'cases/read', base)
  assert.match(before.case.expected_behavior, /#### 判定细节/)
  const expectedBehavior = '返回新的结果。\n\n#### 判定细节\n\n新的详细标准。'
  const saved = await rpc(handler, 'cases/update', { ...base, title: before.case.title, inputs: before.case.inputs, expected_behavior: expectedBehavior, fast: true, expected_sha256: before.sha256 })
  assert.equal(saved.case.expected_behavior, expectedBehavior)
  const current = readFileSync(file, 'utf8')
  assert.equal((current.match(/#### 判定细节/g) ?? []).length, 1)
  assert.equal(current.includes('旧的详细标准'), false)
  assert.ok(current.endsWith(following))
})

test('预分配 Run ID 不被 stderr 跨数据块输出的另一编号改写', async t => {
  const { createAgentsHandler } = await loadServer()
  const { root } = fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const otherRunId = 'run-11111111-1111-4111-8111-111111111111'
  write(join(root, 'runtime/adapters/dsh-container/dsh-eval'), evaluationScript([
    'import sys,time,json',
    'if "--dry-run" in sys.argv: print(json.dumps({"case_ids":["U-CASE-001"]}));sys.exit(0)',
    'sys.stderr.write("Research Run: run-11111111-1111-");sys.stderr.flush()',
    'time.sleep(0.08)',
    'sys.stderr.write("4111-8111-111111111111\\n");sys.stderr.flush()',
    'time.sleep(0.25)',
    'print(json.dumps({"run_id":_fixture_id}))',
    '',
  ].join('\n')))
  const handler = createAgentsHandler(root)
  const started = await startEvaluation(handler, { source: 'business:test-agent', mode: 'fast', executor: 'api', review: 'none' })
  let observed
  for (let attempt = 0; attempt < 30; attempt++) {
    observed = await rpc(handler, 'eval/status', { run_id: started.run_id })
    if (observed.run_id) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(observed.run_id, started.run_id)
  assert.notEqual(observed.run_id, otherRunId)
  assert.equal(observed.status, 'running')
  assert.equal((await waitForJob(handler, started.run_id)).result.run_id, started.run_id)
})

test("停用研究入口：特性历史观察引用按所属 Experiment 解析，新保存归一并可通过专用工具读取", async () => {
  await assertRetired(["features/read-source", "features/preview", "features/apply"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "特性历史观察引用按所属 Experiment 解析，新保存归一并可通过专用工具读取" })
})

test("停用研究入口：特性证据读取拒绝程序路径、凭据、跨 Agent 与符号链接，二进制和大文件不泄露正文", async () => {
  await assertRetired(["features/read-source"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "特性证据读取拒绝程序路径、凭据、跨 Agent 与符号链接，二进制和大文件不泄露正文" })
})

test('当前业务 Git 提交与 dirty 资产摘要分别呈现，未提交修改仍可编辑', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const before = await rpc(handler, 'detail', { agent_id: 'test-agent' })
  write(join(fx.agent, 'roles/analyst/AGENTS.md'), '# 工作树说明\n')
  const changed = await rpc(handler, 'detail', { agent_id: 'test-agent' })
  assert.equal(changed.commit, before.commit); assert.equal(changed.dirty, true)
  assert.notEqual(changed.candidate_sha256, before.candidate_sha256)
  const asset = await rpc(handler, 'edit/read', { source_id: changed.source_id, path: 'roles/analyst/AGENTS.md' })
  await rpc(handler, 'edit/apply', { source_id: changed.source_id, edits: [{path: asset.path, content: '# 已保存说明\n', expected_sha256: asset.sha256}] })
  assert.equal(readFileSync(join(fx.agent, 'roles/analyst/AGENTS.md'), 'utf8'), '# 已保存说明\n')
})


test('研究资料按固定主题从管理助手 HOME 读取，拒绝任意路径、链接与过大资料', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const handler = createAgentsHandler(fx.root)
    const home = join(fx.root, '.local/platform-home')
    const path = 'docs/harness-research/controlled-improvement.md'
    write(join(home, path), '# 受控改进\n\n先固定来源，再比较任务效果。\n')
    const value = await rpc(handler, 'research/read-reference', { topic: 'controlled-improvement' })
    assert.equal(value.path, path)
    assert.equal(value.sha256, createHash('sha256').update(readFileSync(join(home, path))).digest('hex'))
    assert.match(value.content, /固定来源/)
    await assert.rejects(() => rpc(handler, 'research/read-reference', { topic: '../../AGENTS' }), /invalid_request/)
    await assert.rejects(() => rpc(handler, 'research/read-reference', { topic: 'decision-samples' }), /not_found/)
    write(join(home, 'docs/harness-research/compute-variants.md'), 'a'.repeat(128 * 1024 + 1))
    await assert.rejects(() => rpc(handler, 'research/read-reference', { topic: 'compute-variants' }), /128 KiB/)
    symlinkSync(join(home, path), join(home, 'docs/harness-research/decision-samples.md'))
    await assert.rejects(() => rpc(handler, 'research/read-reference', { topic: 'decision-samples' }), /符号链接/)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('研究检查返回真实校验失败，旧来源清点只读且保留 review_required 和 fail', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture()
  try {
    const handler = createAgentsHandler(fx.root)
    const validation = await handler('research/validate', { experiment_id: 'EXP-test-agent-001' }, new AbortController().signal)
    assert.equal(validation.ok, false)
    assert.equal(validation.error.code, 'retired')
    const source = 'evolution/history/imports/basic'
    write(join(fx.root, source, 'README.md'), '# 基础资产\n')
    const passed = await rpc(handler, 'legacy/inspect', { path: source })
    assert.equal(passed.status, 'pass')
    assert.equal(passed.exit_code, 0)
    write(join(fx.root, source, '.env'), 'BASIC_LABEL=demo\n')
    const review = await rpc(handler, 'legacy/inspect', { path: source })
    assert.equal(review.status, 'review_required')
    assert.equal(review.exit_code, 1)
    assert.ok(!JSON.stringify(review).includes('BASIC_LABEL'))
    symlinkSync(join(fx.root, 'business-agents/agents/test-agent'), join(fx.root, source, 'linked'))
    const failed = await rpc(handler, 'legacy/inspect', { path: source })
    assert.equal(failed.status, 'fail')
    assert.equal(failed.exit_code, 1)
    assert.equal(readFileSync(join(fx.root, source, 'README.md'), 'utf8'), '# 基础资产\n')
    for (const path of ['agents/test-agent', '../outside', 'evolution/history/imports', `${source}/linked`]) {
      await assert.rejects(() => rpc(handler, 'legacy/inspect', { path }), /path_rejected|not_found/)
    }
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('业务仓研究说明作为普通资产编辑，旧研究写入选择器明确拒绝', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const experiment = join(fx.root, 'evolution/experiments/EXP-test-agent-001')
  const historical = '# 历史观察\n'
  write(join(experiment, 'hypothesis.md'), historical)
  const before = snapshot(experiment)
  for (const path of ['hypothesis.md', 'evaluation/observations.md']) {
    const missing = await rpc(handler, 'edit/read', {source_id: 'business:test-agent', path})
    const content = '# 说明\n\n追加可核对的观察。\n'
    const edits = [{path, content, expected_sha256: missing.sha256}]
    await rpc(handler, 'edit/preview', {source_id: 'business:test-agent', edits})
    await rpc(handler, 'edit/apply', {source_id: 'business:test-agent', edits})
    assert.equal((await rpc(handler, 'edit/read', {source_id: 'business:test-agent', path})).content, content)
    await assert.rejects(() => rpc(handler, 'edit/apply', {source_id: 'business:test-agent', edits}), /conflict:/)
  }
  const request = {
    experiment_id: 'EXP-test-agent-001', path: 'hypothesis.md',
    edits: [{ path: 'hypothesis.md', content: '# 拒绝写入\n', expected_sha256: createHash('sha256').update(historical).digest('hex') }],
  }
  for (const endpoint of ['edit/read', 'edit/preview', 'edit/apply']) {
    await assert.rejects(() => rpc(handler, endpoint, request), /retired:/)
  }
  assert.deepEqual(snapshot(experiment), before)
})

test("停用研究入口：结构化 Decision 校验双摘要、保留元数据，失败恢复两文件且并发确认只成功一次", async () => {
  await assertRetired(["decision/update"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "结构化 Decision 校验双摘要、保留元数据，失败恢复两文件且并发确认只成功一次" })
})

test("停用研究入口：Decision 预览展示状态与结果变化且不修改文件", async () => {
  await assertRetired(["decision/preview"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "Decision 预览展示状态与结果变化且不修改文件" })
})

test("停用研究入口：取消 Decision 校验不阻塞事件循环并恢复两文件", async () => {
  await assertRetired(["decision/update"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "取消 Decision 校验不阻塞事件循环并恢复两文件" })
})

test("停用研究入口：Decision明确缺文件和空文件，首次保存与并发创建采用同一存在性CAS", async () => {
  await assertRetired(["decision/preview", "decision/update"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "Decision明确缺文件和空文件，首次保存与并发创建采用同一存在性CAS" })
})

test("停用研究入口：缺Decision的结构化保存失败恢复为缺文件，不生成空Decision副本", async () => {
  await assertRetired(["decision/update"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "缺Decision的结构化保存失败恢复为缺文件，不生成空Decision副本" })
})

test("停用研究入口：持久融合跨 CLI、RPC 续办；评测漂移拒绝写入，确认幂等且继续要求 m 自身验收", async () => {
  await assertRetired(["fusion/preview", "fusion/resolve", "fusion/confirm", "fusion/status", "fusion/finalize"], { parent_experiment_id: 'business:test-agent', agent_id: 'test-agent', scenario: "持久融合跨 CLI、RPC 续办；评测漂移拒绝写入，确认幂等且继续要求 m 自身验收" })
})

test('完整 evaluation.md 的预览和保存共用编号校验，不能绕过新增用例入口', async () => {
  const { createAgentsHandler } = await loadServer()
  const fx = fixture(), experiment_id = 'business:test-agent'
  try {
    const handler = createAgentsHandler(fx.root)
    const current = await rpc(handler, 'edit/read', { experiment_id, path: 'evaluation.md' })
    for (const id of ['U-NEW-001', 'U-XXX-001', 'U-POL-002']) {
      const block = `\n#### ${id} 新增用例\n\n**用户输入**\n\n> 新的输入\n\n**预期**\n\n说明结果。\n`
      const input = { experiment_id, edits: [{ path: current.path, content: current.content + block, expected_sha256: current.sha256 }] }
      for (const action of ['edit/preview', 'edit/apply']) await assert.rejects(() => rpc(handler, action, input), /占位缩写|U-CASE-/)
    }
    assert.equal((await rpc(handler, 'edit/read', { experiment_id, path: 'evaluation.md' })).sha256, current.sha256)
  } finally { await rm(fx.root, { recursive: true, force: true }) }
})

test('异步语法检查期间的并行修改与取消都保留现场正文', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent', path = 'dsh/managed/concurrent.mjs', file = join(fx.agent, path)
  write(file, 'export const version = 1\n')
  const before = await rpc(handler, 'edit/read', {source_id, path})
  const pending = rpc(handler, 'edit/apply', {source_id, edits: [{path, content:'export const version = 2\n', expected_sha256:before.sha256}]})
  write(file, 'export const version = 3\n')
  await assert.rejects(pending, /conflict:/)
  assert.equal(readFileSync(file, 'utf8'), 'export const version = 3\n')
  const current = await rpc(handler, 'edit/read', {source_id, path}), controller = new AbortController()
  const cancelled = handler('edit/apply', {source_id, edits: [{path, content:'export const version = 4\n', expected_sha256:current.sha256}]}, controller.signal)
  controller.abort()
  const result = await cancelled
  assert.equal(result.ok, false); assert.equal(result.error.code, 'aborted')
  assert.equal(readFileSync(file, 'utf8'), current.content)
})

test('UTF-8 BOM 原样进入摘要和保存，非 UTF-8 字节不作为可编辑文本', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id = 'business:test-agent', path = 'dsh/managed/notes.txt', file = join(fx.agent,path)
  const original = Buffer.from('\uFEFF中文说明\n', 'utf8'); write(file,original)
  const asset = await rpc(handler,'edit/read',{source_id,path})
  assert.equal(asset.sha256,createHash('sha256').update(original).digest('hex'))
  assert.equal(asset.content,'\uFEFF中文说明\n')
  await rpc(handler,'edit/apply',{source_id,edits:[{path,content:asset.content+'附注\n',expected_sha256:asset.sha256}]})
  assert.deepEqual(readFileSync(file),Buffer.from('\uFEFF中文说明\n附注\n','utf8'))
  write(file,Buffer.from([0xff,0xfe]))
  const binary=await rpc(handler,'edit/read',{source_id,path})
  assert.equal(binary.kind,'binary'); assert.equal(binary.editable,false)
  assert.equal(binary.sha256,createHash('sha256').update(Buffer.from([0xff,0xfe])).digest('hex'))
})

test('删除含凭据的只读文本时预览脱敏，不把遮盖文本保存回源码', async () => {
  const { createAgentsHandler } = await loadServer(), fx = fixture(), handler = createAgentsHandler(fx.root)
  const source_id='business:test-agent',path='dsh/managed/local-token.txt',file=join(fx.agent,path),secret='fixture-secret-private-value'
  write(file,`token = '${secret}'\n`)
  const asset=await rpc(handler,'edit/read',{source_id,path})
  assert.equal(asset.editable,false); assert.equal(asset.content.includes(secret),false)
  await assert.rejects(()=>rpc(handler,'edit/apply',{source_id,edits:[{path,content:asset.content,expected_sha256:asset.sha256}]}),/read_only:/)
  const edits=[{path,content:null,expected_sha256:asset.sha256}]
  const preview=await rpc(handler,'edit/preview',{source_id,edits})
  assert.equal(JSON.stringify(preview).includes(secret),false)
  assert.equal(readFileSync(file,'utf8'),`token = '${secret}'\n`)
  await rpc(handler,'edit/apply',{source_id,edits})
  assert.equal(existsSync(file),false)
})

test('本地 agents CLI 与 RPC 读取同一业务仓并预览编辑，工作树可保持 dirty', async () => {
  const fx = fixture()
  write(join(fx.agent, 'notes.md'), '# 尚未提交的说明\n')
  const detail = versionCli(fx.root, 'detail', {agent_id: 'test-agent'})
  assert.equal(detail.repository, fx.business)
  assert.equal(detail.dirty, true)
  const asset = versionCli(fx.root, 'edit/read', {source_id: 'business:test-agent', path: 'notes.md'})
  assert.equal(asset.content, '# 尚未提交的说明\n')
  const preview = versionCli(fx.root, 'edit/preview', {source_id: 'business:test-agent', edits: [{path: asset.path, content: asset.content + '附注\n', expected_sha256: asset.sha256}]})
  assert.equal(preview.dry_run, true)
  assert.equal(readFileSync(join(fx.agent, 'notes.md'), 'utf8'), asset.content)
  assert.deepEqual(versionCli(fx.root, 'cases/list', {agent_id: 'test-agent'}).cases.map(value => value.id), ['U-CASE-001'])
})
