import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { statSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runtimeModule, runtimeRequire } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { nativeManagementPackages } from '@harness-engineering-platform/hep-context/plugin-catalog'
import { candidateDigest } from '@harness-engineering-platform/hep-assets/candidate-files'
import { resolveHarnessRuntime } from '@harness-engineering-platform/hep-assets/harness-runtime'
import { createBusinessRepository, isolateBusinessEnvironment, workspaceSnapshot, writeNativeHarnessFixture } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const program = new URL('../../../', import.meta.url)
const sources = registerProgramPluginSources(program)
test.after(() => sources.deregister())
const { businessCatalogAsync, businessList, businessListAsync, businessDetail, businessDetailAsync, businessRead, businessSource, businessSourceSelector,
  runtimeSource, businessAsset, businessEdit } = await import('@harness-engineering-platform/hep-assets/source')
const { frozenBusinessRunIdentity } = await import('@harness-engineering-platform/hep-evaluation/run-owner')
const { readEvaluationRun } = await import('@harness-engineering-platform/hep-evaluation/evaluation-files')

isolateBusinessEnvironment(test)

test('业务目录是主线事实源，Git 和工作树变化可区分，Git tag 只读且旧研究来源停用', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), business = join(root, 'business'), agent = join(business, 'agents/test-agent')
  mkdirSync(join(data, 'config'), { recursive: true })
  writeFileSync(join(data, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: business }] }))
  mkdirSync(agent, { recursive: true })
  writeFileSync(join(business, 'manifest.yaml'), 'agents:\n- {agent_id: test-agent, path: agents/test-agent, status: active}\n- {agent_id: retired, path: agents/retired, status: archived}\n')
  writeNativeHarnessFixture(business, agent, 'test-agent', { name: '当前业务' })
  const harness = readFileSync(join(agent, 'harness.yaml'), 'utf8')
  const git = args => { const value = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: business, encoding: 'utf8' }); assert.equal(value.status, 0, value.stderr); return value.stdout.trim() }
  git(['init', '-b', 'main']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid']); git(['add', '.']); git(['commit', '-m', 'business main'])
  const commit = git(['rev-parse', 'HEAD']), list = businessList(data)
  assert.deepEqual(list.errors, {}); assert.equal(list.agents.length, 1)
  assert.deepEqual(await businessListAsync(data), list)
  const current = list.agents[0]
  assert.equal(current.commit, commit); assert.equal(current.asset_commit, commit); assert.equal(current.dirty, false)
  assert.equal(current.path, agent); assert.equal(current.digest, `sha256:${candidateDigest(agent)}`)
  assert.equal(runtimeSource(data, 'business:test-agent').candidate_root, 'agents/test-agent/dsh-home')
  const temporaryRoot = join(data, '.tmp')
  symlinkSync(business, temporaryRoot, 'dir')
  assert.throws(() => runtimeSource(data, `business:test-agent@${commit}`, commit), /存储位置须为实体目录/)
  assert.equal(existsSync(join(business, 'work')), false)
  rmSync(temporaryRoot)
  const pinned = runtimeSource(data, `business:test-agent@${commit}`, commit)
  assert.equal(existsSync(join(temporaryRoot, 'work')), true)
  assert.equal(pinned.source_id, `business:test-agent@${commit}`)
  assert.equal(pinned.source_commit, commit)
  assert.equal(pinned.candidate_root, 'agents/test-agent/dsh-home')
  assert.notEqual(pinned.repository_root, business)
  assert.equal(businessSource(data, 'test-agent').repository_root, business)
  assert.equal(businessRead(data, 'test-agent', 'harness.yaml').content, harness)
  writeFileSync(join(agent, 'harness.yaml'), harness.replace('当前业务', '工作树修改'))
  const changed = businessList(data).agents[0]
  assert.equal(changed.commit, commit); assert.equal(changed.dirty, true); assert.notEqual(changed.digest, current.digest)
  const experiment = join(data, 'evolution/experiments/EXP-test-agent-001')
  mkdirSync(join(experiment, 'candidate'), { recursive: true })
  writeFileSync(join(experiment, 'change.yaml'), 'agent_id: test-agent\nexperiment_id: EXP-test-agent-001\n')
  writeFileSync(join(experiment, 'candidate/harness.yaml'), harness.replace('当前业务', '退役研究'))
  assert.throws(() => runtimeSource(data, 'experiment:EXP-test-agent-001'), /研究版本已停用/)
  assert.equal(runtimeSource(data, 'business:test-agent').patch, 'cordis.patch.yml')
  assert.throws(() => runtimeSource(data, 'business:test-agent', commit), /当前工作树不接受 source_ref/)
  git(['tag', 'release/v1'])
  git(['tag', '-a', 'release/annotated', '-m', 'annotated release'])
  assert.deepEqual(await businessListAsync(data), businessList(data))
  const withTags = businessList(data).agents[0]
  const cards = await businessCatalogAsync(data, undefined, true)
  assert.deepEqual(cards.errors, {})
  const [card] = cards.agents
  assert.deepEqual(card.versions, withTags.versions)
  assert.equal(card.dirty, true)
  assert.equal(card.name, changed.name)
  const unpublishable = join(agent, 'unpublishable-link')
  symlinkSync(join(agent, 'harness.yaml'), unpublishable)
  assert.ok(!Object.hasOwn((await businessCatalogAsync(data)).agents[0], 'digest'))
  await assert.rejects(businessListAsync(data), /不能包含符号链接/)
  rmSync(unpublishable)
  assert.deepEqual(await businessDetailAsync(data, 'test-agent'), businessDetail(data, 'test-agent'))
  assert.deepEqual(await businessDetailAsync(data, 'test-agent@release%2Fannotated'), businessDetail(data, 'test-agent@release%2Fannotated'))
  const tagged = businessList(data).agents[0].versions.find(version => version.tag === 'release/v1')
  assert.equal(tagged.tag, 'release/v1')
  assert.equal(tagged.source_id, 'business:test-agent@release%2Fv1')
  assert.equal(businessRead(data, tagged.source_id, 'harness.yaml').content, harness)
  assert.equal(runtimeSource(data, tagged.source_id, commit).source_commit, commit)
  assert.throws(() => runtimeSource(data, tagged.source_id, 'git:' + '0'.repeat(40)), /固定提交与业务 Git tag 不一致/)
  const immutable = businessAsset(data, tagged.source_id, 'harness.yaml')
  assert.equal(immutable.editable, false)
  await assert.rejects(() => businessEdit(data, tagged.source_id, [{path: 'harness.yaml', content: harness, expected_sha256: immutable.sha256}]), /只读/)
  const original = businessAsset(data, 'business:test-agent', 'harness.yaml')
  const declaration = join(agent, 'harness.yaml')
  writeNativeHarnessFixture(business, agent, 'test-agent', { name: '当前业务' })
  const next = yaml.load(readFileSync(declaration, 'utf8'))
  next.agent.name = '修改后业务'
  const authored = yaml.dump(next)
  writeFileSync(declaration, original.content)
  const edits = [{path: original.path, content: authored, expected_sha256: original.sha256}]
  await businessEdit(data, 'business:test-agent', edits, true)
  assert.match(businessRead(data, 'test-agent', 'harness.yaml').content, /工作树修改/)
  await businessEdit(data, 'business:test-agent', edits)
  assert.equal(businessRead(data, 'test-agent', 'harness.yaml').content, authored)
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

const adapter = new URL('packages/runtime/hep-business-runtime/adapter/', program).pathname
const yaml = createRequire(new URL('packages/host/hep-assets/package.json', program))('js-yaml')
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
  harness.role_instructions = { [agentId]: 'dsh-home/AGENTS.md' }
  write(candidate, 'harness.yaml', yaml.dump(harness))
  write(candidate, 'dsh-home/AGENTS.md', '原角色\n')
  write(candidate, 'dsh-home/profiles/web/cordis.patch.yml', '- insert:\n  - id: mcp-session-manager\n    config:\n      servers:\n      - id: readonly\n        serverName: readonly\n        enabled: false\n        url: http://old.test/mcp\n        headers: [{name: Authorization, value: ""}]\n        tools: {mode: selected, names: [get_asset]}\n      groups: [{id: original, members: [{serverId: readonly, names: [get_asset]}]}]\n')
  business.git(['add', '.']); business.git(['commit', '-m', '固定评测来源'])
  business.git(['tag', 'evaluation/v1'])
  return { ...business, candidate, id: agentId, source: `business:${agentId}@evaluation%2Fv1`,
    ref: 'git:' + business.git(['rev-parse', 'HEAD']) }
}

test('不同业务身份从各自 Git tag 恢复 Harness，不借用另一角色', t => {
  for (const role of ['m', 'f']) {
    const f = businessFixture(t, `alpha-${role}`)
    write(f.candidate, 'dsh-home/AGENTS.md', '当前未提交角色\n')
    const fixed = businessSource(f.root, f.source)
    assert.equal(readFileSync(join(fixed.repository_root, 'agents', f.id, 'dsh-home/AGENTS.md'), 'utf8'), '原角色\n')
    assert.equal(fixed.agent_id, f.id)
    assert.equal(fixed.source_commit, f.ref.slice(4))
  }
})

test('同提交中的两个变体分开装载，主线资产与变体登记不会串入运行摘要', async t => {
  const f = businessFixture(t)
  const parent = `business:${f.id}`, lower = `${parent}/variants/VAR-lower`, other = `${parent}/variants/VAR-other`
  const firstPath = `agents/${f.id}/variants/VAR-lower`
  const harness = readFileSync(join(f.candidate, 'harness.yaml'))
  const role = 'dsh-home/AGENTS.md'
  const realNestedAsset = 'dsh-home/references/variants/reference.md'
  write(f.candidate, realNestedAsset, '业务自己的同名目录\n')
  f.git(['add', '.']); f.git(['commit', '-m', '固定父版资产'])
  const baseline = await businessDetailAsync(f.root, parent)
  for (const [id, content] of [['VAR-lower', '第一份角色\n'], ['VAR-other', '另一份角色\n']]) {
    const path = join(f.candidate, 'variants', id)
    write(path, 'harness.yaml', harness)
    write(path, role, content)
    write(path, 'variant.json', JSON.stringify({ name: '登记标题' }))
  }
  const withDraft = await businessDetailAsync(f.root, parent)
  assert.equal(withDraft.digest, baseline.digest)
  assert.equal(withDraft.dirty, false)
  assert.equal(withDraft.asset_commit, baseline.asset_commit)
  assert.ok(withDraft.files.includes(realNestedAsset))
  assert.ok(!withDraft.files.some(path => path.startsWith('variants/')))
  f.git(['add', '.']); f.git(['commit', '-m', '固定两个算力变体'])
  const commit = f.git(['rev-parse', 'HEAD']), fixedLower = `${lower}@${commit}`, fixedOther = `${other}@${commit}`
  const snapshot = businessSource(f.root, fixedLower)
  assert.equal(snapshot.candidate_root, `agents/${f.id}/dsh-home`)
  assert.equal(snapshot.asset_root, `agents/${f.id}`)
  assert.equal(snapshot.source_path, firstPath)
  assert.equal(snapshot.variant_id, 'VAR-lower')
  assert.equal(businessSourceSelector(f.root, lower, join(snapshot.repository_root, snapshot.asset_root)), fixedLower)
  assert.equal(existsSync(join(snapshot.repository_root, snapshot.asset_root, 'variant.json')), false)
  const fixedParent = businessSource(f.root, `${parent}@${commit}`)
  assert.equal(existsSync(join(fixedParent.repository_root, fixedParent.asset_root, 'variants')), false)
  assert.equal(businessRead(f.root, fixedLower, role).content, '第一份角色\n')
  assert.equal(businessRead(f.root, fixedOther, role).content, '另一份角色\n')
  assert.equal(businessRead(f.root, `${parent}@${commit}`, role).content, '原角色\n')
  assert.equal((await businessListAsync(f.root)).agents[0].asset_commit, baseline.asset_commit)
  const editable = businessAsset(f.root, lower, role)
  assert.equal(editable.path, `${firstPath}/${role}`)
  const draftLower = await businessDetailAsync(f.root, lower)
  assert.equal((await businessDetailAsync(f.root, fixedLower)).digest, draftLower.digest)
  const sibling = await businessDetailAsync(f.root, other)
  write(f.business, `${firstPath}/variant.json`, JSON.stringify({ name: '改名' }))
  assert.equal((await businessDetailAsync(f.root, lower)).digest, draftLower.digest)
  assert.equal((await businessDetailAsync(f.root, lower)).dirty, false)
  assert.equal(businessAsset(f.root, fixedLower, editable.path).editable, false)
  assert.throws(() => businessAsset(f.root, parent, editable.path), /不属于/)
  assert.throws(() => businessAsset(f.root, lower, 'variant.json'), /不属于/)
  assert.throws(() => businessAsset(f.root, lower, `agents/${f.id}/${role}`), /不属于/)
  assert.throws(() => runtimeSource(f.root, fixedLower, f.ref), /提交不一致/)
  assert.throws(() => businessSource(f.root, `${lower}@evaluation%2Fv1`), /40 位 Git 提交/)
  assert.throws(() => businessSource(f.root, `${parent}/variants/../VAR-lower`), /身份无效/)
  await businessEdit(f.root, lower, [{ path: editable.path, expected_sha256: editable.sha256, content: '变体草稿更新\n' }])
  assert.equal(businessRead(f.root, lower, role).content, '变体草稿更新\n')
  assert.equal(businessRead(f.root, fixedLower, role).content, '第一份角色\n')
  assert.notEqual((await businessDetailAsync(f.root, lower)).digest, draftLower.digest)
  assert.equal((await businessDetailAsync(f.root, parent)).digest, baseline.digest)
  assert.equal((await businessDetailAsync(f.root, other)).digest, sibling.digest)
})

test('封存 Run 的证据和导入保留变体身份，固定提交冲突时拒绝读取', t => {
  const root = mkdtempSync(join(tmpdir(), 'business-variant-run-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runId = 'run-11111111-1111-4111-8111-111111111111', commit = 'a'.repeat(40)
  const source = `business:test-agent/variants/VAR-low@${commit}`
  const manifest = { run_id: runId, status: 'completed', agent_id: 'test-agent', source_id: source, source_ref: `git:${commit}` }
  const inputs = { run_id: runId, source_id: source, source_ref: `git:${commit}`, business_origin: { commit } }
  const fail = message => { throw new Error(message) }
  write(root, 'run.json', JSON.stringify(manifest))
  write(root, 'inputs.lock.json', JSON.stringify(inputs))
  write(root, 'summary.json', JSON.stringify({ run_id: runId, trial_count: 0 }))
  assert.equal(frozenBusinessRunIdentity(runId, manifest, fail).experiment_id, source)
  assert.equal(readEvaluationRun(root, runId).commit, commit)
  const badSource = `git:${'b'.repeat(40)}`
  assert.throws(() => frozenBusinessRunIdentity(runId, { ...manifest, source_ref: badSource }, fail), /不一致/)
  write(root, 'inputs.lock.json', JSON.stringify({ ...inputs, source_ref: badSource }))
  assert.throws(() => readEvaluationRun(root, runId), /不一致/)
})

test('固定来源从同一业务 Git tag 恢复角色与 Case，当前工作树和分支不改写', async t => {
  const f = businessFixture(t), before = f.git(['rev-parse', 'HEAD'])
  write(f.candidate, 'dsh-home/AGENTS.md', '当前新角色\n')
  write(f.candidate, 'evaluation.md', '当前评测草稿\n')
  const sourceBefore = workspaceSnapshot(f.business), fixed = businessSource(f.root, f.source)
  const frozenAgent = join(fixed.repository_root, 'agents', f.id)
  assert.equal(readFileSync(join(frozenAgent, 'dsh-home/AGENTS.md'), 'utf8'), '原角色\n')
  assert.match(readFileSync(join(frozenAgent, 'evaluation.md'), 'utf8'), /原始问题/)
  assert.equal(readFileSync(join(f.candidate, 'dsh-home/AGENTS.md'), 'utf8'), '当前新角色\n')
  assert.equal(f.git(['rev-parse', 'HEAD']), before)
  assert.equal(businessSource(f.root, f.source).source_commit, fixed.source_commit)
  assert.equal(resolveHarnessRuntime(f.root, f.id, frozenAgent).role_instructions[f.id], 'dsh-home/AGENTS.md')
  const path = 'dsh-home/AGENTS.md', asset = businessAsset(f.root, f.source, path)
  assert.equal(asset.editable, false)
  await assert.rejects(businessEdit(f.root, f.source, [{ path, expected_sha256: asset.sha256, content: '不能改写固定来源\n' }]), /Git tag.*只读/)
  assert.equal(readFileSync(join(frozenAgent, path), 'utf8'), '原角色\n')
  assert.deepEqual(workspaceSnapshot(f.business), sourceBefore)
})

test('固定业务来源保留自身依赖锁，不混入当前工作树安装物或漂移后的锁', async t => {
  for (const drift of [false, true]) {
    const f = businessFixture(t), folder = 'dsh-home/profiles/web/harness-bundle/plugins/business-plugin'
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
  const run = spawnSync(process.execPath, [join(adapter, 'run-record.mts'), '--repo', f.root, 'init', '--source', 'experiment:' + id,
    '--source-ref', f.ref, '--case', 'U-BASIC-001', '--executor', 'api'], { encoding: 'utf8' })
  assert.notEqual(run.status, 0)
  assert.match(`${run.stderr}\n${run.stdout}`, /Experiment|experiment|business:/i)
  assert.deepEqual(workspaceSnapshot(f.root), before)
})

test('旧 Experiment current evaluation 来源明确拒绝', t => {
  const f = businessFixture(t)
  const before = workspaceSnapshot(f.root)
  const preview = spawnSync(process.execPath, [join(adapter, 'dsh-eval.mts'), '--repo', f.root,
    '--source', 'experiment:' + id, '--source-ref', f.ref, '--evaluation-source', 'current', '--case', 'U-CURRENT-001', '--dry-run', '--source-check'], { encoding: 'utf8' })
  assert.notEqual(preview.status, 0)
  assert.match(`${preview.stderr}\n${preview.stdout}`, /Experiment|experiment|business:/i)
  assert.deepEqual(workspaceSnapshot(f.root), before)
})

test('原生 H02 资产服务保留单一写入、冲突回读与卸载边界', async t => {
  const loaderName = '@deepseek-ai/cordis-plugin-loader'
  const loaderEntry = runtimeRequire(loaderName).resolve(loaderName)
  const { Loader } = await import(pathToFileURL(loaderEntry).href)
  const { Context } = await runtimeModule('@deepseek-ai/cordis', loaderEntry)
  const host = new Context()
  t.after(() => host.fiber.dispose())
  const root = mkdtempSync(join(tmpdir(), 'hep-assets-domain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = createBusinessRepository(root, { id: 'zz-test-assets', tag: 'before' })
  await host.plugin(Loader)
  const plugins = new Map(nativeManagementPackages(fileURLToPath(program)).map(item => [item.name, fileURLToPath(new URL(item.source, program))]))
  await host.loader.create({ id: 'hep-context', name: plugins.get('hep-context') })
  const entry = await host.loader.create({ id: 'hep-assets', name: plugins.get('hep-assets') })
  await host.loader.await()
  assert.equal(host.loader.resolve(entry).fiber.state, 2)
  const signal = new AbortController().signal
  assert.throws(() => host.platformAssets.forManagement({ principal: { kind: 'guest' } }, signal), { code: 'forbidden' })
  const assets = host.platformAssets.forManagement({ principal: { kind: 'owner' } }, signal)
  const source = 'business:zz-test-assets', path = 'dsh-home/AGENTS.md'
  const first = assets.readFile(source, path)
  assert.equal(assets.diff(source + '@before', source, path).changed, false)
  const changes = [{ path, expected_sha256: first.sha256, content: '# 业务说明\n仅对合成资产执行只读检查。\n' }]
  const preview = await assets.previewChanges(source, changes)
  assert.equal(preview.dry_run, true)
  assert.equal(assets.readFile(source, path).sha256, first.sha256)
  const results = await Promise.allSettled([assets.applyChanges(source, changes), assets.applyChanges(source, changes)])
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected'])
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'conflict')
  assert.equal(assets.diff(source + '@before', source, path).changed, true)
  assert.equal(assets.readFile(source, path).sha256, preview.written[0].sha256)
  assert.equal(assets.readFile(source + '@before', path).sha256, first.sha256)
  await assert.rejects(() => assets.applyChanges(source + '@before', changes), { code: 'read_only' })
  await host.loader.remove(entry)
  await host.loader.await()
  assert.throws(() => assets.readFile(source, path), { code: 'unavailable' })
  assert.equal(readFileSync(join(fixture.agent, path), 'utf8'), changes[0].content)
})

test('固定版本缓存逐项核验 Git 文件集合、模式与内容，回收损坏副本并从同一提交恢复', t => {
  const f = businessFixture(t)
  const relative = 'dsh-home/AGENTS.md'
  write(f.candidate, relative, 'fixed\n')
  f.git(['add', '.'])
  f.git(['commit', '-m', '冻结缓存来源'])
  const commit = f.git(['rev-parse', 'HEAD'])
  const read = () => businessSource(f.root, `business:${f.id}@${commit}`)
  const root = join(read().repository_root, 'agents', f.id)
  const file = join(root, relative), extra = join(root, 'extra.txt')
  write(f.candidate, relative, 'draft\n')
  const before = statSync(file)
  read()
  assert.equal(statSync(file).ino, before.ino)
  for (const mutate of [
    () => writeFileSync(file, 'wrong\n'),
    () => rmSync(file),
    () => writeFileSync(extra, 'extra'),
    () => chmodSync(file, 0o755),
    () => chmodSync(file, 0o600),
    () => { rmSync(file); symlinkSync(join(f.candidate, relative), file) },
  ]) {
    mutate()
    assert.equal(read().source_commit, commit)
    assert.equal(readFileSync(file, 'utf8'), 'fixed\n')
    assert.equal(statSync(file).mode & 0o777, 0o644)
    assert.equal(existsSync(extra), false)
    assert.equal(readFileSync(join(f.candidate, relative), 'utf8'), 'draft\n')
  }
})
