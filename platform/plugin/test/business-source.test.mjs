import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import test from 'node:test'
import { businessList, businessListAsync, businessDetail, businessDetailAsync, businessRead, businessSource, runtimeSource, businessAsset, businessEdit } from '../src/agents/business-source.ts'
import { candidateDigest, sourceInfo } from '../src/tasks/files.ts'
import { resolveHarnessRuntime } from '../src/models/harness-runtime.ts'
import { createBusinessRepository, isolateBusinessEnvironment, workspaceSnapshot } from './fixtures/business-workspace.mjs'

isolateBusinessEnvironment(test)

test('业务目录是主线事实源，Git 和工作树变化可区分，Git tag 只读且旧研究来源停用', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), business = join(root, 'business'), agent = join(business, 'agents/test-agent')
  mkdirSync(join(data, 'config'), { recursive: true })
  writeFileSync(join(data, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: business }] }))
  mkdirSync(agent, { recursive: true })
  writeFileSync(join(business, 'manifest.yaml'), 'agents:\n- {agent_id: test-agent, path: agents/test-agent, status: active}\n- {agent_id: retired, path: agents/retired, status: archived}\n')
  const harness = 'agent: {id: test-agent, name: 当前业务}\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: test-agent\n  profile_patch: dsh/managed/main.patch.yml\n'
  writeFileSync(join(agent, 'harness.yaml'), harness)
  const git = args => { const value = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: business, encoding: 'utf8' }); assert.equal(value.status, 0, value.stderr); return value.stdout.trim() }
  git(['init', '-b', 'main']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid']); git(['add', '.']); git(['commit', '-m', 'business main'])
  const commit = git(['rev-parse', 'HEAD']), list = businessList(data)
  assert.deepEqual(list.errors, {}); assert.equal(list.agents.length, 1)
  assert.deepEqual(await businessListAsync(data), list)
  const current = list.agents[0]
  assert.equal(current.commit, commit); assert.equal(current.asset_commit, commit); assert.equal(current.dirty, false)
  assert.equal(current.path, agent); assert.equal(current.digest, `sha256:${candidateDigest(agent)}`)
  assert.equal(runtimeSource(data, 'business:test-agent').candidate_root, 'agents/test-agent/dsh')
  const pinned = runtimeSource(data, `business:test-agent@${commit}`, commit)
  assert.equal(pinned.source_id, `business:test-agent@${commit}`)
  assert.equal(pinned.source_commit, commit)
  assert.equal(pinned.candidate_root, 'agents/test-agent/dsh')
  assert.equal(businessSource(data, 'test-agent').repository_root, business)
  assert.equal(sourceInfo(data, `business:test-agent@${commit}`).candidate, agent)
  assert.equal(sourceInfo(data, `business:test-agent@${commit}`).source, `business:test-agent@${commit}`)
  assert.equal(businessRead(data, 'test-agent', 'harness.yaml').content, harness)
  writeFileSync(join(agent, 'harness.yaml'), harness.replace('当前业务', '工作树修改'))
  const changed = businessList(data).agents[0]
  assert.equal(changed.commit, commit); assert.equal(changed.dirty, true); assert.notEqual(changed.digest, current.digest)
  const experiment = join(data, 'evolution/experiments/EXP-test-agent-001')
  mkdirSync(join(experiment, 'candidate'), { recursive: true })
  writeFileSync(join(experiment, 'change.yaml'), 'agent_id: test-agent\nexperiment_id: EXP-test-agent-001\n')
  writeFileSync(join(experiment, 'candidate/harness.yaml'), harness.replace('main.patch.yml', 'research.patch.yml'))
  assert.throws(() => runtimeSource(data, 'experiment:EXP-test-agent-001'), /研究版本已停用/)
  assert.equal(runtimeSource(data, 'business:test-agent').patch, 'main.patch.yml')
  const warnings = [], originalError = console.error
  console.error = (...args) => warnings.push(args.join(' '))
  try { assert.equal(runtimeSource(data, 'business:test-agent', commit).source_id, 'business:test-agent') }
  finally { console.error = originalError }
  assert.match(warnings.join('\n'), /warning.*固定提交与业务 Git tag 不一致/)
  git(['tag', 'release/v1'])
  git(['tag', '-a', 'release/annotated', '-m', 'annotated release'])
  assert.deepEqual(await businessListAsync(data), businessList(data))
  assert.deepEqual(await businessDetailAsync(data, 'test-agent'), businessDetail(data, 'test-agent'))
  assert.deepEqual(await businessDetailAsync(data, 'test-agent@release%2Fannotated'), businessDetail(data, 'test-agent@release%2Fannotated'))
  const tagged = businessList(data).agents[0].versions.find(version => version.tag === 'release/v1')
  assert.equal(tagged.tag, 'release/v1')
  assert.equal(tagged.source_id, 'business:test-agent@release%2Fv1')
  assert.equal(businessRead(data, tagged.source_id, 'harness.yaml').content, harness)
  assert.equal(runtimeSource(data, tagged.source_id, commit).source_commit, commit)
  const immutable = businessAsset(data, tagged.source_id, 'harness.yaml')
  assert.equal(immutable.editable, false)
  await assert.rejects(() => businessEdit(data, tagged.source_id, [{path: 'harness.yaml', content: harness, expected_sha256: immutable.sha256}]), /只读/)
  const original = businessAsset(data, 'business:test-agent', 'harness.yaml')
  const edits = [{path: original.path, content: harness, expected_sha256: original.sha256}]
  await businessEdit(data, 'business:test-agent', edits, true)
  assert.match(businessRead(data, 'test-agent', 'harness.yaml').content, /工作树修改/)
  await businessEdit(data, 'business:test-agent', edits)
  assert.equal(businessRead(data, 'test-agent', 'harness.yaml').content, harness)
  await assert.rejects(() => businessEdit(data, 'business:test-agent', edits), /资产已变化/)
  assert.throws(() => businessRead(data, 'test-agent', '../other'), /不在业务/)

})

test('慢 Git 查询期间事件循环继续处理心跳，取消后终止查询', async t => {
  const f = businessFixture(t)
  const bin = join(f.root, 'slow-git-bin')
  mkdirSync(bin)
  const gitPath = join(bin, 'git')
  writeFileSync(gitPath, '#!/bin/sh\nsleep 0.1\nexec /usr/bin/git "$@"\n')
  chmodSync(gitPath, 0o755)
  const previous = process.env.PATH
  process.env.PATH = bin + ':' + previous
  let ticks = 0
  const timer = setInterval(() => ticks++, 10)
  t.after(() => { clearInterval(timer); process.env.PATH = previous })
  const list = await businessListAsync(f.root)
  assert.equal(list.agents[0].versions[0].tag, 'evaluation/v1')
  assert.ok(ticks >= 5, `查询期间仅处理 ${ticks} 次心跳`)
  const controller = new AbortController()
  const pending = businessListAsync(f.root, controller.signal)
  controller.abort()
  await assert.rejects(pending, /abort/i)
})

const adapter = new URL('../../../runtime/adapters/dsh-container/', import.meta.url).pathname
const yaml = createRequire(new URL('../package.json', import.meta.url))('js-yaml')
const id = 'EXP-alpha-001-raaaaaaaaaaaa'
const write = (root, path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text) }
function businessFixture(t, agentId = 'alpha') {
  const root = mkdtempSync(join(tmpdir(), 'business-source-tag-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = createBusinessRepository(root, { id: agentId }), candidate = business.agent
  write(root, 'workspace.json', JSON.stringify({ schemaVersion: 1, id: 'workspace-evaluation-fixture', legacyRoots: [] }))
  write(root, 'config/business-model-default.json', JSON.stringify({ schema_version: '1.2', default: { provider: 'fixture-provider', model: 'fixture-model' } }))
  write(business.business, '.gitignore', 'node_modules/\n')
  write(candidate, 'evaluation.md', '# 评测\n\n#### U-BASIC-001 固定输入\n\n**用户输入**\n\n> 原始问题\n\n**预期**\n\n原始回答\n')
  const harness = yaml.load(readFileSync(join(candidate, 'harness.yaml'), 'utf8'))
  harness.role_instructions = { [agentId]: 'dsh/workspace/AGENTS.md' }
  write(candidate, 'harness.yaml', yaml.dump(harness))
  write(candidate, 'dsh/workspace/AGENTS.md', '原角色\n')
  write(candidate, 'dsh/managed/web-profile.seed.patch.yml', '- insert:\n  - id: mcp-session-manager\n    config:\n      servers:\n      - id: readonly\n        serverName: readonly\n        enabled: false\n        url: http://old.test/mcp\n        headers: [{name: Authorization, value: ""}]\n        tools: {mode: selected, names: [get_asset]}\n      groups: [{id: original, members: [{serverId: readonly, names: [get_asset]}]}]\n')
  business.git(['add', '.']); business.git(['commit', '-m', '固定评测来源'])
  business.git(['tag', 'evaluation/v1'])
  return { ...business, candidate, id: agentId, source: `business:${agentId}@evaluation%2Fv1`,
    ref: 'git:' + business.git(['rev-parse', 'HEAD']) }
}

test('不同业务身份从各自 Git tag 恢复 Harness，不借用另一角色', t => {
  for (const role of ['m', 'f']) {
    const f = businessFixture(t, `alpha-${role}`)
    write(f.candidate, 'dsh/workspace/AGENTS.md', '当前未提交角色\n')
    const fixed = businessSource(f.root, f.source)
    assert.equal(readFileSync(join(fixed.repository_root, 'agents', f.id, 'dsh/workspace/AGENTS.md'), 'utf8'), '原角色\n')
    assert.equal(fixed.agent_id, f.id)
    assert.equal(fixed.source_commit, f.ref.slice(4))
  }
})

test('固定来源从同一业务 Git tag 恢复角色与 Case，当前工作树和分支不改写', async t => {
  const f = businessFixture(t), before = f.git(['rev-parse', 'HEAD'])
  write(f.candidate, 'dsh/workspace/AGENTS.md', '当前新角色\n')
  write(f.candidate, 'evaluation.md', '当前评测草稿\n')
  const sourceBefore = workspaceSnapshot(f.business), fixed = businessSource(f.root, f.source)
  const frozenAgent = join(fixed.repository_root, 'agents', f.id)
  assert.equal(readFileSync(join(frozenAgent, 'dsh/workspace/AGENTS.md'), 'utf8'), '原角色\n')
  assert.match(readFileSync(join(frozenAgent, 'evaluation.md'), 'utf8'), /原始问题/)
  assert.equal(readFileSync(join(f.candidate, 'dsh/workspace/AGENTS.md'), 'utf8'), '当前新角色\n')
  assert.equal(f.git(['rev-parse', 'HEAD']), before)
  assert.equal(businessSource(f.root, f.source).source_commit, fixed.source_commit)
  assert.equal(resolveHarnessRuntime(f.root, f.id, frozenAgent).role_instructions[f.id], 'dsh/workspace/AGENTS.md')
  const path = 'dsh/workspace/AGENTS.md', asset = businessAsset(f.root, f.source, path)
  assert.equal(asset.editable, false)
  await assert.rejects(businessEdit(f.root, f.source, [{ path, expected_sha256: asset.sha256, content: '不能改写固定来源\n' }]), /Git tag.*只读/)
  assert.equal(readFileSync(join(frozenAgent, path), 'utf8'), '原角色\n')
  assert.deepEqual(workspaceSnapshot(f.business), sourceBefore)
})

test('固定业务来源保留自身依赖锁，不混入当前工作树安装物或漂移后的锁', async t => {
  for (const drift of [false, true]) {
    const f = businessFixture(t), folder = 'dsh/managed/business-plugin'
    write(f.candidate, folder + '/package.json', JSON.stringify({ dependencies: { 'fixture-lib': '1.0.0' }, packageManager: 'npm@10.0.0' }))
    write(f.candidate, folder + '/package-lock.json', '{"lockfileVersion":3,"packages":{}}\n')
    write(f.candidate, folder + '/node_modules/fixture-lib/index.js', 'exports.value = 24\n')
    f.git(['add', '.']); f.git(['commit', '-m', '固定插件锁'])
    const commit = f.git(['rev-parse', 'HEAD'])
    if (drift) write(f.candidate, folder + '/package-lock.json', '{"lockfileVersion":2}\n')
    const fixed = businessSource(f.root, `business:${f.id}@${commit}`), frozen = join(fixed.repository_root, 'agents', f.id, folder)
    assert.equal(fixed.source_commit, commit)
    assert.equal(readFileSync(join(frozen, 'package-lock.json'), 'utf8'), '{"lockfileVersion":3,"packages":{}}\n')
    assert.equal(existsSync(join(frozen, 'node_modules')), false)
    const { value } = await import(pathToFileURL(join(f.candidate, folder, 'node_modules/fixture-lib/index.js')).href)
    assert.equal(value, 24)
    assert.equal(readFileSync(join(f.candidate, folder, 'package-lock.json'), 'utf8'), drift ? '{"lockfileVersion":2}\n' : '{"lockfileVersion":3,"packages":{}}\n')
  }
})

test('旧 Experiment Run 来源明确拒绝，并要求迁移到 business 来源', t => {
  const f = businessFixture(t)
  const before = workspaceSnapshot(f.root)
  const run = spawnSync(process.env.HEP_PYTHON ?? process.env.HARNESS_PYTHON ?? '/usr/bin/python3.10', [join(adapter, 'run_record.py'), '--repo', f.root, 'init', '--source', 'experiment:' + id,
    '--source-ref', f.ref, '--case', 'U-BASIC-001', '--executor', 'api'], { encoding: 'utf8' })
  assert.notEqual(run.status, 0)
  assert.match(`${run.stderr}\n${run.stdout}`, /Experiment|experiment|business:/i)
  assert.deepEqual(workspaceSnapshot(f.root), before)
})

test('旧 Experiment current evaluation 来源明确拒绝', t => {
  const f = businessFixture(t)
  const before = workspaceSnapshot(f.root)
  const preview = spawnSync(process.env.HEP_PYTHON ?? process.env.HARNESS_PYTHON ?? '/usr/bin/python3.10', [join(adapter, 'dsh-eval'), '--repo', f.root,
    '--source', 'experiment:' + id, '--source-ref', f.ref, '--evaluation-source', 'current', '--case', 'U-CURRENT-001', '--dry-run', '--source-check'], { encoding: 'utf8' })
  assert.notEqual(preview.status, 0)
  assert.match(`${preview.stderr}\n${preview.stdout}`, /Experiment|experiment|business:/i)
  assert.deepEqual(workspaceSnapshot(f.root), before)
})
