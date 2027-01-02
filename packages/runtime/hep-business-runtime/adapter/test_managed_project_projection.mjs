import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { parseHarnessRuntime } from '../../../host/hep-assets/contracts/harness-runtime.ts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { managedProjectOrigin, prepareManagedProjectProjection, usesManagedProjectWorkspace } from './managed-project-projection.mts'

const program = resolve(import.meta.dirname, '../../../..')
const candidateProject = 'project'
const bundle = 'dsh-home/profiles/web/harness-bundle'
const role = 'dsh-home/skills/fixture/AGENTS.md'
const originalModel = { provider: 'source', model: 'original', reasoningEffort: 'high' }
const selectedModel = { provider: 'replacement', model: 'selected', reasoningEffort: 'off' }
const childModel = { provider: 'review', model: 'independent' }
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const total = async file => (await import(pathToFileURL(file).href)).total

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-project-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  t.mock.property(process, 'env', { ...process.env, HARNESS_PLATFORM_SERVICE_ROOT: root })
  const repository = join(root, 'data'), candidate = join(root, 'candidate'), directory = join(repository, '.hep/state/instances/zz-test-project')
  const workspace = join(directory, 'project-workspace'), origin = join(directory, 'project-workspace-source.json')
  const seed = join(candidate, candidateProject, 'source.ts'), target = join(workspace, 'source.ts')
  mkdirSync(directory, { recursive: true })
  put(join(candidate, role), '固定角色正文')
  put(seed, 'export const total = 1\n')
  for (const id of ['main', 'reviewer']) put(join(candidate, bundle, 'presets', id, 'agent.cordis.yml'), '[]\n')
  const declaration = JSON.stringify({ schema_version: '3.0',
    loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'main', preset_file: 'main/agent.cordis.yml' },
    model_bindings: { main: originalModel, presets: { reviewer: childModel } },
    role_instructions: { main: role }, project_workspace: { path: candidateProject } })
  put(join(candidate, 'harness.yaml'), declaration)
  const runtime = parseHarnessRuntime(declaration)
  const contract = { agent_id: 'sample', harness_schema_version: '3.0', candidate_source_root: candidate, harness_runtime: runtime }
  const registry = new InstanceRegistry(program, repository)
  const prepare = (source = contract, policy = { default: selectedModel }, copy = true) =>
    prepareManagedProjectProjection(program, repository, directory, source, policy, copy)
  const inspect = (source = contract) => managedProjectOrigin(registry, directory, source)
  const runtimeReceipt = join(managedRuntimeFileRoot(directory, contract.harness_schema_version), 'harness-runtime.json')
  return { root, candidate, directory, workspace, origin, seed, target, runtime, runtimeReceipt, contract, prepare, inspect }
}

test('原生投影只覆盖显式主模型，子模型与来源不变，保留可写工作副本', async t => {
  const f = fixture(t)
  chmodSync(f.seed, 0o444)
  const { runtime_presets_host: presets, project_workspace_host: workspace } = f.prepare()
  assert.equal(workspace, f.workspace)
  const registration = json(f.runtimeReceipt)
  assert.deepEqual(registration.model_bindings, { main: selectedModel, presets: { reviewer: childModel } })
  assert.deepEqual(f.runtime.model_bindings.main, originalModel)
  const main = readFileSync(join(presets, 'main/agent.cordis.yml'), 'utf8')
  assert.match(main, /replacement/)
  assert.ok(main.includes('/opt/harness-candidate/' + role))
  assert.ok(statSync(f.target).mode & 0o200)
  writeFileSync(f.target, 'export const total = 2\n')
  f.prepare()
  assert.equal(await total(f.target), 2)
  assert.equal(await total(f.seed), 1)
})

test('原生模型目录投影默认 off，保持冻结来源的子模型声明', t => {
  const f = fixture(t), effectiveChild = { ...childModel, reasoningEffort: 'off' }
  const { runtime_presets_host: presets } = f.prepare(f.contract, {
    resolved_model_bindings: { main: selectedModel, presets: { reviewer: effectiveChild } },
  })
  const resolved = json(f.runtimeReceipt).model_bindings.presets
  assert.deepEqual(resolved.reviewer, effectiveChild)
  assert.deepEqual(f.runtime.model_bindings.presets.reviewer, childModel)
  assert.match(readFileSync(join(presets, 'reviewer/agent.cordis.yml'), 'utf8'), /reasoningEffort: ['"]?off['"]?/)
})

test('拒绝其他 Agent、其他项目或无回执的同名业务工作副本', async t => {
  const f = fixture(t)
  f.prepare()
  writeFileSync(f.target, 'export const total = 9\n')
  for (const source of [
    { ...f.contract, agent_id: 'different-agent' }, {},
    { ...f.contract, harness_runtime: { ...f.runtime, project_workspace: { path: 'different-project' } } },
  ]) assert.throws(() => f.inspect(source), /同名实例.*工作副本.*原文件已保留/)
  unlinkSync(f.origin)
  assert.throws(() => f.inspect(), /保留的业务工作副本缺少来源回执/)
  assert.equal(await total(f.target), 9)
})

for (const legacy of [false, true]) {
  test('当前→固定→当前保留业务修改、原种子和' + (legacy ? '历史登记' : '来源回执'), async t => {
    const f = fixture(t)
    f.prepare()
    writeFileSync(f.target, 'export const total = 9\n')
    const user = Buffer.from([0, 115, 97, 118, 101, 100, 255]), userFile = join(f.workspace, '.user-data')
    writeFileSync(userFile, user)
    const original = json(f.origin)
    if (legacy) {
      const { agent_id: _old, ...receipt } = original
      put(f.origin, JSON.stringify(receipt))
      put(join(f.directory, 'instance.json'), JSON.stringify({ ...f.contract, source_id: 'business:sample', home_directory: '/retained-fixture-home' }))
    }
    const fixed = join(f.root, 'fixed')
    cpSync(f.candidate, fixed, { recursive: true })
    const fixedSeed = join(fixed, candidateProject, 'source.ts')
    writeFileSync(fixedSeed, 'export const total = 3\n')
    const prior = digest(fixedSeed)
    for (const candidate_source_root of [fixed, f.candidate]) {
      const projection = f.prepare({ ...f.contract, candidate_source_root })
      assert.equal(projection.project_workspace_host, f.workspace)
      assert.equal(await total(f.target), 9)
      assert.deepEqual(readFileSync(userFile), user)
      assert.deepEqual(json(f.origin), original)
    }
    assert.equal(digest(fixedSeed), prior)
  })
}

test('历史来源回执必须由具备同一 Agent 和种子路径的普通登记文件恢复', async t => {
  const f = fixture(t)
  f.prepare()
  const { agent_id: _old, ...origin } = json(f.origin)
  put(f.origin, JSON.stringify(origin))
  const instance = join(f.directory, 'instance.json')
  for (const manifest of [{}, { ...f.contract, candidate_source_root: '/unrelated' }, { ...f.contract, agent_id: 'different-agent' }]) {
    put(instance, JSON.stringify(manifest))
    assert.throws(() => f.inspect(), /业务工作副本缺少可确认的实例归属|业务工作副本属于其他来源/)
  }
  const valid = join(f.root, 'external-registration.json')
  put(valid, JSON.stringify(f.contract))
  unlinkSync(instance)
  symlinkSync(valid, instance)
  assert.throws(() => f.inspect(), /业务工作副本缺少可确认的实例归属/)
  assert.deepEqual(json(f.origin), origin)
  assert.equal(await total(f.target), 1)
})

test('链接种子失败不发布部分工作副本，修正原种子后可复用回执', async t => {
  const f = fixture(t), link = join(dirname(f.seed), 'invalid-link')
  symlinkSync('source.ts', link)
  assert.throws(() => f.prepare(), /种子不能包含符号链接/)
  assert.equal(existsSync(f.workspace), false)
  assert.ok(!readdirSync(f.directory).some(name => name.startsWith('.project-workspace-')))
  assert.equal(statSync(f.origin).isFile(), true)
  unlinkSync(link)
  f.prepare()
  assert.equal(await total(f.target), 1)
})

test('业务无种子建空持久副本，同 Agent 新增种子后保留已有副本', t => {
  const f = fixture(t), { harness_runtime: _runtime, ...source } = f.contract
  const contract = { ...source, source_kind: 'business', profile: 'web', business_control: { identity_mode: 'development' } }
  const projected = f.prepare(contract)
  assert.equal(projected.project_workspace_host, f.workspace)
  assert.deepEqual(readdirSync(f.workspace), [])
  assert.equal(projected.project_workspace_origin.project_path, null)
  assert.equal(projected.harness_runtime, undefined)
  assert.equal(usesManagedProjectWorkspace(contract), true)
  const draft = join(f.workspace, 'draft.md')
  put(draft, 'saved draft')
  const updated = f.prepare({ ...contract, harness_runtime: f.runtime })
  assert.equal(readFileSync(draft, 'utf8'), 'saved draft')
  assert.equal(existsSync(f.target), false)
  assert.deepEqual(json(f.origin), updated.project_workspace_origin)
  assert.equal(updated.project_workspace_origin.project_path, null)
})

test('原生 Web 和 SDK 使用持久副本，预览不创建工作副本，发布实例保留任务', t => {
  const f = fixture(t), preview = { ...f.contract, profile: 'web' }
  assert.equal(usesManagedProjectWorkspace(preview), true)
  assert.equal(usesManagedProjectWorkspace({ ...f.contract, profile: 'sdk' }), true)
  assert.equal(f.prepare(preview, undefined, false).project_workspace_host, f.workspace)
  assert.equal(existsSync(f.workspace), false)
  const published = { ...preview, business_control: { identity_mode: 'published' } }
  assert.equal(f.prepare(published).project_workspace_host, f.workspace)
  assert.equal(statSync(f.target).isFile(), true)
  const draft = join(f.workspace, 'draft.md')
  put(draft, 'saved published draft')
  assert.equal(f.prepare(published).project_workspace_host, f.workspace)
  assert.equal(readFileSync(draft, 'utf8'), 'saved published draft')
})
