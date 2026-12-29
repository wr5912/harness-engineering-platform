import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBusinessAgentsHandler } from '../../../../../../apps/cli/agent-management.mts'
import { businessSnapshotSelection } from '../../../business-snapshot.mts'
import { assertStandaloneVersionSupported } from '../../../agent/standalone-source.mts'
import { createComputeVariants, variantGenerationInput } from '@harness-engineering-platform/hep-compute-variants'
import { assertRetiredActions, createBusinessRepository, isolateBusinessEnvironment, workspaceSnapshot,
  writeNativeHarnessFixture } from '../../../../../../tests/support/business-workspace.mjs'

const codeOnlyBinding = '\nmodel_bindings:\n  main: {provider: harness-code-only, model: workflow-v1, reasoningEffort: "off"}\n'

isolateBusinessEnvironment(test)

test('新登记拒绝 v2 并核对 v3 的原生装载入口', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-variant-native-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = createBusinessRepository(root, { nativeVersion: '3.0' })
  const variantId = 'VAR-native-fixture'
  const variant = join(f.agent, 'variants', variantId)
  const harness = join(variant, 'harness.yaml')
  writeNativeHarnessFixture(f.business, variant, 'alpha', { version: '2.0' })
  writeFileSync(harness, readFileSync(harness, 'utf8') + codeOnlyBinding)
  f.git(['add', 'agents/alpha/variants'])
  f.git(['commit', '-m', '固定 v2 变体'])
  const handler = createBusinessAgentsHandler(root)
  const signal = new AbortController().signal
  const call = (action, payload) => handler(action, payload, signal)
  const register = () => call('compute-variants/register', {
    agent_id: 'alpha', variant_id: variantId, variant_name: '原生只读样例', compute_tier: 'low',
    parent_source_id: f.source + '@' + f.commit,
    source_id: f.source + '/variants/' + variantId + '@' + f.git(['rev-parse', 'HEAD']),
    confirmed: true,
  })
  const rejected = await register()
  assert.equal(rejected.error?.code, 'invalid_asset')
  assert.match(rejected.error?.message ?? '', /Harness v3 和 dsh-home\//)
  assert.equal(existsSync(join(variant, 'variant.json')), false)

  rmSync(join(variant, 'dsh'), { recursive: true })
  writeNativeHarnessFixture(f.business, variant, 'alpha')
  writeFileSync(harness, readFileSync(harness, 'utf8') + codeOnlyBinding)
  const preset = 'dsh-home/profiles/web/harness-bundle/presets/alpha/agent.cordis.yml'
  rmSync(join(variant, preset))
  f.git(['add', '.'])
  f.git(['commit', '-m', '固定缺少 Preset 的 v3 变体'])
  const missing = await register()
  assert.equal(missing.error?.code, 'invalid_asset')
  assert.ok(missing.error?.message.endsWith(preset))
  writeFileSync(join(variant, preset), '[]\n')
  f.git(['add', 'agents/alpha/variants'])
  f.git(['commit', '-m', '补齐原生变体的 Preset'])
  const registered = await register()
  assert.equal(registered.ok, true, JSON.stringify(registered))
  const listed = await call('compute-variants/list', {})
  assert.deepEqual(listed.value.variants, [registered.value])
})

test('当前变体列表、重试登记和生成拒绝旧合同并保留历史 Git', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-variant-historical-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = createBusinessRepository(root, { nativeVersion: '2.0' })
  const variantId = 'VAR-historical'
  const variant = join(f.agent, 'variants', variantId)
  writeNativeHarnessFixture(f.business, variant, 'alpha')
  const harness = join(variant, 'harness.yaml')
  writeFileSync(harness, readFileSync(harness, 'utf8') + codeOnlyBinding)
  f.git(['add', '.'])
  f.git(['commit', '-m', '固定沿用旧父版的原生变体'])
  const fixed = f.git(['rev-parse', 'HEAD'])
  writeFileSync(join(variant, 'variant.json'), JSON.stringify({
    schema_version: 1, id: variantId, agent_id: 'alpha', variant_name: '历史变体',
    compute_tier: 'low', source_commit: fixed, parent_commit: f.commit,
  }))
  f.git(['add', '.'])
  f.git(['commit', '-m', '保留旧登记'])
  const head = f.git(['rev-parse', 'HEAD'])
  const signal = new AbortController().signal
  const handler = createBusinessAgentsHandler(root)
  const list = await handler('compute-variants/list', {}, signal)
  assert.deepEqual(list.value.variants, [])
  assert.match(list.value.errors[`alpha/${variantId}`], /Harness v3/)
  const retry = await handler('compute-variants/register', {
    agent_id: 'alpha', variant_id: variantId, variant_name: '历史变体', compute_tier: 'low',
    source_id: `business:alpha/variants/${variantId}@${fixed}`, parent_source_id: `business:alpha@${f.commit}`, confirmed: true,
  }, signal)
  assert.equal(retry.error?.code, 'invalid_asset')
  assert.throws(() => businessSnapshotSelection(f.business, head), /Harness v3/)
  assert.throws(() => assertStandaloneVersionSupported({ profile: 'web', agent_id: 'alpha', variant_id: variantId,
    business_repository: f.business, harness_schema_version: '3.0' }), /Harness v3/)
  const recordPath = join(variant, 'variant.json')
  const bytes = readFileSync(recordPath)
  const renamed = await handler('compute-variants/rename', {
    agent_id: 'alpha', variant_id: variantId, variant_name: '仍然退役', expected_revision: createHash('sha256').update(bytes).digest('hex'),
  }, signal)
  assert.equal(renamed.error?.code, 'invalid_asset')
  assert.deepEqual(readFileSync(recordPath), bytes)
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const input = variantGenerationInput({
    agent_id: 'alpha', source_id: 'business:alpha', source_commit: f.commit,
    candidate_sha256: f.sourceVersion.candidate_sha256, compute_tier: 'low',
    variant_name: '基于旧合同的新草稿', source_run_ids: [runId],
  }, 'old-contract-new-generation')
  const service = createComputeVariants(root, {
    async readRun() {
      return { run_id: runId, manifest: { agent_id: 'alpha', status: 'completed' },
        source: { source_id: input.parent_source_id, source_ref: `git:${f.commit}`, candidate_sha256: input.parent_sha256 } }
    },
  })
  await assert.rejects(service.prepareGeneration(input, 'fixture-session'), { code: 'invalid_asset' })
  assert.equal(existsSync(join(f.agent, 'variants', input.variant_id)), false)
  assert.throws(() => service.generationStatus(input.request_id, 'fixture-session'), { code: 'not_found' })
  assert.equal(f.git(['rev-parse', 'HEAD']), head)
})

test('交付拒绝把变体父提交中的其他退役智能体一起打包', t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-variant-retired-tree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = createBusinessRepository(root, { nativeVersion: '3.0' })
  const retired = join(f.business, 'agents/retired/dsh/managed')
  mkdirSync(retired, { recursive: true })
  writeFileSync(join(retired, 'main.patch.yml'), '[]\n')
  f.git(['add', '.'])
  f.git(['commit', '-m', '保留原生业务与旁支的旧资产'])
  const parent = f.git(['rev-parse', 'HEAD'])
  const id = 'VAR-delivery-fixture', variant = join(f.agent, 'variants', id)
  writeNativeHarnessFixture(f.business, variant, 'alpha')
  f.git(['add', '.'])
  f.git(['commit', '-m', '固定原生变体'])
  const source = f.git(['rev-parse', 'HEAD'])
  rmSync(join(f.business, 'agents/retired'), { recursive: true })
  writeFileSync(join(variant, 'variant.json'), JSON.stringify({
    schema_version: 1, id, agent_id: 'alpha', variant_name: '当前原生变体验收',
    compute_tier: 'medium', source_commit: source, parent_commit: parent,
  }))
  f.git(['add', '.'])
  f.git(['commit', '-m', '移除旧资产，登记当前变体'])
  assert.throws(() => businessSnapshotSelection(f.business, f.git(['rev-parse', 'HEAD'])), /固定变体快照含退役业务资产.*agents\/retired/)
})

test('退休算力变体路线逐项拒绝且保留当前business资产与历史证据', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-retired-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root)
  mkdirSync(join(root, 'evolution/runs/run-11111111-1111-4111-8111-111111111111'), { recursive: true })
  const handler = createBusinessAgentsHandler(root)
  await assertRetiredActions(t, (action, body) => handler(action, body, new AbortController().signal), [root],
    ['context', 'source', 'preview', 'create', 'plan-preview', 'plan-apply',
      'prepare', 'build-preview', 'build', 'freeze-preview', 'freeze', 'compare', 'confirm', 'identity-preview', 'identity-apply']
      .map(method => `compute-variants/${method}`),
    { experiment_id: fx.source, parent_experiment_id: 'EXP-alpha-001-r111111111111', source_ref: `git:${fx.commit}`, variant_name: '固定变体', human_confirmed: true })
})

test('业务变体登记固定 Git 资产，可回读、进入评测版本目录并按摘要改名', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-business-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root, { nativeVersion: '3.0' })
  const variantId = 'VAR-alpha-001'
  const directory = join(fx.agent, 'variants', variantId)
  cpSync(fx.agent, join(root, 'copy'), { recursive: true })
  cpSync(join(root, 'copy'), directory, { recursive: true })
  const entry = join(directory, 'dsh-home/AGENTS.md')
  const parent = fx.commit
  fx.git(['tag', 'ordinary-iteration'])
  writeFileSync(entry, '# 固定变体角色\n\n直接读取授权示例。\n')
  fx.git(['add', 'agents/alpha/variants']); fx.git(['commit', '-m', '固定变体源码'])
  const unbound = fx.git(['rev-parse', 'HEAD'])
  const before = workspaceSnapshot(fx.agent).filter(([path]) => !path.startsWith('variants'))
  const signal = new AbortController().signal
  let changes = 0
  const handler = createBusinessAgentsHandler(root, { onChange: () => changes++ })
  const call = (method, body = {}) => handler(method, body, signal)
  const register = { agent_id: 'alpha', variant_id: 'VAR-alpha-001', variant_name: '固定变体', compute_tier: 'low',
    source_id: `business:alpha/variants/${variantId}@${unbound}`, parent_source_id: `business:alpha@${parent}`, confirmed: true }
  assert.deepEqual(await call('compute-variants/list'), { ok: true, value: { variants: [], errors: {} } })
  assert.equal((await call('compute-variants/register', { ...register, confirmed: false })).error.code, 'confirmation_required')
  assert.equal((await call('compute-variants/register', { ...register, source_id: 'business:other@' + unbound })).error.code, 'invalid_request')
  assert.equal((await call('compute-variants/register', { ...register, variant_id: '../other-agent' })).error.code, 'invalid_request')
  assert.equal((await call('compute-variants/register', { ...register, source_id: 'business:alpha@ordinary-iteration' })).error.code, 'invalid_request')
  assert.equal((await call('compute-variants/register', { ...register, source_id: `business:alpha/variants/${variantId}@` + 'f'.repeat(40) })).error.code, 'invalid_source')
  assert.match((await call('compute-variants/register', register)).error?.message ?? '', /低算力.*main/u)
  assert.equal(existsSync(join(directory, 'variant.json')), false)
  assert.equal(fx.git(['rev-parse', 'HEAD']), unbound)
  const harness = join(directory, 'harness.yaml')
  writeFileSync(harness, readFileSync(harness, 'utf8') + codeOnlyBinding)
  fx.git(['add', 'agents/alpha/variants']); fx.git(['commit', '-m', '绑定固定变体的本机主模型'])
  const target = fx.git(['rev-parse', 'HEAD'])
  register.source_id = `business:alpha/variants/${variantId}@${target}`
  const created = await call('compute-variants/register', register)
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.deepEqual(await call('compute-variants/register', register), created)
  assert.equal((await call('compute-variants/register', { ...register, variant_id: 'VAR-alpha-002' })).error.code, 'invalid_request')
  assert.equal((await call('compute-variants/register', { ...register, variant_name: '重复登记' })).error.code, 'conflict')
  assert.deepEqual(await call('compute-variants/list'), { ok: true, value: { variants: [created.value], errors: {} } })
  const index = await call('list')
  const bySource = new Map(index.value.experiments.map(item => [item.source_id, item]))
  assert.equal(bySource.get(register.source_id).is_variant, true)
  assert.equal(bySource.get(register.source_id).variant_name, '固定变体')
  assert.equal(bySource.get('business:alpha@ordinary-iteration').is_variant, undefined)
  const detail = await call('detail', { agent_id: 'alpha', experiment_id: register.source_id })
  assert.equal(detail.value.experiment.is_variant, true)
  assert.ok(detail.value.versions.some(item => item.source_id === register.source_id && item.variant_name === '固定变体'))
  const file = join(directory, 'variant.json')
  const record = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(record.source_commit, target)
  const rename = { agent_id: 'alpha', variant_id: 'VAR-alpha-001', variant_name: '改名后的变体', expected_revision: created.value.revision }
  assert.equal((await call('compute-variants/rename', { ...rename, source_id: register.parent_source_id })).error.code, 'invalid_request')
  const renamed = await call('compute-variants/rename', rename)
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(renamed.value.variant_name, rename.variant_name)
  assert.equal(renamed.value.source_id, register.source_id)
  assert.equal(renamed.value.parent_source_id, register.parent_source_id)
  assert.notEqual(renamed.value.revision, rename.expected_revision)
  assert.equal((await call('compute-variants/rename', rename)).error.code, 'conflict')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...record, variant_name: rename.variant_name })
  assert.equal(fx.git(['rev-parse', 'HEAD^']), target)
  assert.deepEqual(workspaceSnapshot(fx.agent).filter(([path]) => !path.startsWith('variants')), before)
  assert.equal(changes, 3)
})

test('符号链接变体声明和错误身份不进入目录，也不能被登记覆盖', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-business-rejected-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root)
  const directory = join(fx.agent, 'variants')
  for (const id of ['VAR-linked', 'VAR-stale', 'VAR-cast']) mkdirSync(join(directory, id), { recursive: true })
  const outside = join(root, 'outside.json')
  writeFileSync(outside, '{"untouched":true}\n')
  symlinkSync(outside, join(directory, 'VAR-linked', 'variant.json'))
  writeFileSync(join(directory, 'VAR-stale', 'variant.json'), '{"schema_version":1,"id":"VAR-different","agent_id":"alpha"}\n')
  writeFileSync(join(directory, 'VAR-cast', 'variant.json'), JSON.stringify({ schema_version: 1, id: 'VAR-cast', agent_id: 'alpha',
    variant_name: '错误摘要类型', compute_tier: 'low', source_commit: [fx.commit], parent_commit: 'f'.repeat(40) }))
  const handler = createBusinessAgentsHandler(root)
  const signal = new AbortController().signal
  const listed = await handler('compute-variants/list', {}, signal)
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.value.variants, [])
  assert.deepEqual(Object.keys(listed.value.errors), ['alpha/VAR-cast', 'alpha/VAR-linked', 'alpha/VAR-stale'])
  const result = await handler('compute-variants/rename', { agent_id: 'alpha', variant_id: 'VAR-linked', variant_name: '已覆盖', expected_revision: 'a'.repeat(64) }, signal)
  assert.equal(result.ok, false)
  assert.deepEqual(JSON.parse(readFileSync(outside, 'utf8')), { untouched: true })
})

test('生成任务按原请求恢复，固定并自动登记变体，只工作于目标目录', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-generation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root, { nativeVersion: '3.0' })
  const session = 'authorized-management-session'
  const request = 'compute-accepted-request'
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const input = variantGenerationInput({
    agent_id: 'alpha', source_id: 'business:alpha', source_commit: fx.commit,
    candidate_sha256: fx.sourceVersion.candidate_sha256, source_dirty: false,
    compute_tier: 'low', variant_name: '独立低算力', source_run_ids: [runId],
  }, request)
  const run = {
    run_id: runId, manifest: { agent_id: 'alpha', status: 'completed' },
    source: { source_id: input.parent_source_id, source_ref: `git:${fx.commit}`, candidate_sha256: input.parent_sha256 },
  }
  const service = createComputeVariants(root, {
    async readRun(id) { assert.equal(id, runId); return run },
    requests() { assert.fail('纯代码变体不使用训练请求') },
  })
  const before = workspaceSnapshot(fx.agent)
  await assert.rejects(createComputeVariants(root).prepareGeneration(input, session), { code: 'evaluation_unavailable' })
  const mismatch = createComputeVariants(root, { async readRun() { return { ...run, source: { ...run.source, candidate_sha256: '0'.repeat(64) } } } })
  await assert.rejects(mismatch.prepareGeneration(input, session), { code: 'invalid_source' })
  const controller = new AbortController()
  const interrupted = createComputeVariants(root, {
    signal: controller.signal,
    async readRun() { controller.abort(new Error('停止生成夹具')); return run },
  })
  await assert.rejects(interrupted.prepareGeneration(input, session), /停止生成夹具/)
  assert.throws(() => service.generationStatus(request, session), { code: 'not_found' })
  assert.deepEqual(workspaceSnapshot(fx.agent), before)
  const draft = await service.prepareGeneration(input, session)
  assert.equal(draft.status, 'draft')
  assert.equal(draft.source_path, `agents/alpha/variants/${input.variant_id}`)
  assert.deepEqual(readdirSync(join(root, '.tmp', 'work')), [])
  assert.deepEqual(await service.prepareGeneration(input, session), draft)
  assert.deepEqual(service.generationStatus(request, session), draft)
  assert.throws(() => service.generationStatus(request, 'other-session'), { code: 'not_found' })
  await assert.rejects(service.prepareGeneration({ ...input, variant_name: '切换指令' }, session), { code: 'conflict' })
  const handler = createBusinessAgentsHandler(root)
  const signal = new AbortController().signal
  const call = (method, payload = {}) => handler(method, payload, signal)
  const role = 'dsh-home/AGENTS.md'
  const script = 'dsh-home/normalize-record.mjs'
  const code = 'export const normalizeRecord = text => text.trim()\n'
  const old = await call('edit/read', { experiment_id: draft.working_source_id, path: role })
  assert.equal(old.ok, true, JSON.stringify(old))
  const edit = await call('edit/apply', { experiment_id: draft.working_source_id, edits: [{ path: role, content: '# 隔离变体\n', expected_sha256: old.value.sha256 }] })
  assert.equal(edit.ok, true, JSON.stringify(edit))
  writeFileSync(join(fx.business, draft.source_path, script), code)
  const unbound = await call('compute-variants/resolve', { source_id: draft.working_source_id })
  assert.equal(unbound.ok, true, JSON.stringify(unbound))
  await assert.rejects(service.finalizeGeneration({ request_id: request, expected_candidate_sha256: unbound.value.asset_sha256 }, session), /低算力.*main/u)
  assert.equal(service.generationStatus(request, session).status, 'draft')
  assert.equal(fx.git(['rev-parse', 'HEAD']), fx.commit)
  const harness = join(fx.business, draft.source_path, 'harness.yaml')
  writeFileSync(harness, readFileSync(harness, 'utf8') + codeOnlyBinding)
  const resolved = await call('compute-variants/resolve', { source_id: draft.working_source_id })
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  const digest = resolved.value.asset_sha256
  assert.notEqual(digest, input.parent_sha256)
  assert.deepEqual((await call('compute-variants/list')).value.variants, [])
  await assert.rejects(service.finalizeGeneration({ request_id: request, expected_candidate_sha256: '0'.repeat(64) }, session), { code: 'conflict' })
  writeFileSync(join(fx.business, 'concurrent.md'), '另一项工作已暂存。\n')
  fx.git(['add', 'concurrent.md'])
  const evidenceDirectory = join(fx.business, draft.source_path, 'runs')
  mkdirSync(evidenceDirectory)
  writeFileSync(join(evidenceDirectory, 'local.txt'), '运行数据保留在本机。\n')
  const done = await service.finalizeGeneration({ request_id: request, expected_candidate_sha256: digest }, session)
  assert.equal(done.status, 'registered')
  assert.equal(done.fixed_source_id, done.variant.source_id)
  assert.equal(done.asset_commit, fx.git(['rev-parse', 'HEAD^']))
  assert.equal(fx.git(['diff', '--cached', '--name-only']), 'concurrent.md')
  assert.equal(fx.git(['diff', 'HEAD~2', 'HEAD', '--name-only']).split('\n').every(path => path.startsWith(draft.source_path + '/')), true)
  assert.equal(fx.git(['ls-files', '--', draft.source_path + '/runs']), '')
  assert.deepEqual(await service.finalizeGeneration({ request_id: request, expected_candidate_sha256: digest }, session), done)
  assert.deepEqual((await call('compute-variants/list')).value.variants, [done.variant])
  const fixed = await call('edit/read', { experiment_id: done.fixed_source_id, path: role })
  assert.equal(fixed.value.content, '# 隔离变体\n')
  assert.equal(fixed.value.editable, false)
  const fixedScript = await call('edit/read', { experiment_id: done.fixed_source_id, path: script })
  assert.equal(fixedScript.value.content, code)
  assert.equal(fixedScript.value.editable, false)
  const parent = await call('business/detail', { source: 'business:alpha' })
  assert.equal(parent.value.digest, 'sha256:' + input.parent_sha256)
  assert.equal(parent.value.dirty, false)
})
