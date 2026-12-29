import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { platformPluginTypeSources } from '../../../../../host/hep-context/contracts/plugin-catalog.ts'
import { candidateDigest as evaluationCandidateDigest } from '../../../../../runtime/hep-business-runtime/adapter/run-record-files.mts'
import { applyTaskAssembly, previewTaskAssembly } from '../../../../../host/hep-assets/src/task-assembly.ts'
import { discoverTaskCapabilities } from '../../../../../host/hep-assets/src/task-capabilities.ts'
import { sha256 } from '../../../../../host/hep-assets/contracts/asset-files.ts'
import { candidateDigest } from '../../../../../host/hep-assets/contracts/candidate-files.ts'
import { isolateBusinessEnvironment, workspaceSnapshot } from '../../../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)

const program = resolve(fileURLToPath(new URL('../../../../../../', import.meta.url)))
const sourceId = 'inspection-source', targetId = 'inspection-target'
const profile = 'dsh-home/profiles/web'
const bundle = profile + '/harness-bundle'
const preset = bundle + '/presets/inspection-task/agent.cordis.yml'
const plugin = bundle + '/plugins/local-tool.mjs'
const nativeHome = '/var/lib/dsh/'
const nativeBundle = nativeHome + 'profiles/web/harness-bundle'
const skill = 'dsh-home/skills/inspection/SKILL.md'
const candidate = (root, id) => join(root, 'business-agents/agents', id)
function write(root, path, body) { const file = join(root, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); return file }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'task delivery ')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = join(root, 'business-agents')
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = business
  process.env.HARNESS_MANAGER_DSH_HOME = join(root, '.hep/state/platform-home')
  write(root, 'workspace.json', JSON.stringify({ schemaVersion: 1, id: 'workspace-task-test' }))
  write(root, 'config/repositories.json', JSON.stringify({ repositories: [{ id: 'business-agents', path: business }] }))
  write(business, 'manifest.yaml', `agents:\n- {agent_id: ${sourceId}, path: agents/${sourceId}, status: active}\n- {agent_id: ${targetId}, path: agents/${targetId}, status: active}\n- {agent_id: archived, path: agents/archived, status: archived}\n`)
  write(business, 'contract/asset-contract.v3.schema.json', JSON.stringify({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://schemas.hep-lab.invalid/business/asset-contract/3.0.0/schema.json',
    $defs: { harness: { type: 'object', properties: { schema_version: { const: '3.0' } }, required: ['schema_version'] } },
  }))
  for (const id of [sourceId, targetId]) {
    const base = candidate(root, id)
    write(base, 'dsh-home/AGENTS.md', '只读巡检测试资产。')
    write(base, profile + '/package.json', '{"name":"fixture-profile"}')
    write(base, profile + '/cordis.patch.yml', '[]\n')
    write(base, bundle + '/package.json', '{"name":"fixture-bundle"}')
    write(base, bundle + '/cordis.patch.yml', `- name: cordis:include\n  config:\n    path: ${nativeHome}${preset.slice('dsh-home/'.length)}\n- id: inspection-local\n  name: ${nativeBundle}/plugins/local-tool.mjs\n  config:\n    deferred: !!js (() => { throw new Error("must-not-execute") })()\n`)
    write(base, plugin, 'export const name="inspection-local";\n')
    write(base, preset, '- name: "@deepseek-ai/dsh-agent"\n')
    write(base, 'harness.yaml', `schema_version: '3.0'\nagent: {id: ${id}}\nloadable_assets:\n  home: dsh-home\n  profile: web\n  preset_id: inspection-task\ncredential_environment_keys: []\n`)
  }
  write(candidate(root, sourceId), skill, '# 巡检\n查询指定设备并核对完整性。\n')
  // 当前能力目录不读取退休研究目录，即使其中包含损坏登记。
  write(root, 'evolution/experiments/EXP-inspection-task-001-r123456abcdef/change.yaml', 'broken: true\n')
  const git = args => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', business, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'main']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid'])
  git(['add', '.']); git(['commit', '-m', '业务能力装配夹具']); git(['tag', 'capability/v1'])
  return root
}
function assemblyInput(root) {
  const path = skill
  return { target_source: `business:${targetId}`, expected_candidate_sha256: candidateDigest(candidate(root, targetId)), files: [{ source: `business:${sourceId}`, path, expected_source_sha256: sha256(readFileSync(join(candidate(root, sourceId), path))), expected_target_sha256: null }] }
}

test('装配拒绝退休研究来源，固定 Git 业务资产可复用但不能作为写入目标', async t => {
  const root = fixture(t), input = assemblyInput(root)
  for (const source of ['experiment:EXP-inspection-task-001-r123456abcdef', 'experiment:VAR-inspection-task-001-r123456abcdef']) {
    await assert.rejects(previewTaskAssembly(root, { ...input, files: [{ ...input.files[0], source }] }), /business:/)
    await assert.rejects(applyTaskAssembly(root, { ...input, target_source: source }), /business:/)
  }
  await assert.rejects(previewTaskAssembly(root, { ...input, target_source: `business:${targetId}@capability%2Fv1` }), /只读/)
  write(candidate(root, sourceId), input.files[0].path, '当前未提交草稿。\n')
  const fixed = { ...input, files: [{ ...input.files[0], source: `business:${sourceId}@capability%2Fv1` }] }
  const controller = new AbortController()
  const cancelled = applyTaskAssembly(root, fixed, controller.signal)
  controller.abort()
  await assert.rejects(cancelled, { code: 'aborted' })
  assert.equal(existsSync(join(candidate(root, targetId), fixed.files[0].path)), false)
  const receipt = await applyTaskAssembly(root, fixed)
  assert.equal(receipt.source, `business:${targetId}`)
  assert.match(readFileSync(join(candidate(root, targetId), input.files[0].path), 'utf8'), /完整性/)
  assert.equal(readFileSync(join(candidate(root, sourceId), input.files[0].path), 'utf8'), '当前未提交草稿。\n')
})

test('能力目录读取实际来源和原生 MCP，区分发现与验证并过滤凭据', async t => {
  const root = fixture(t)
  const result = await discoverTaskCapabilities(root, { nativeServers: () => [{ id: 'inspection', url: 'https://private.invalid/mcp', token: 'do-not-output', enabled: true, tools: { names: ['list_devices'] } }] })
  assert.equal(result.sources.length, 2); assert.equal(result.sources[0].skills[0].name, 'inspection')
  assert.deepEqual(result.unavailable, [])
  assert.equal(result.sources[0].source, `business:${sourceId}`)
  assert.equal(result.sources[0].path, candidate(root, sourceId))
  assert.ok(result.sources[0].plugins.some(plugin => plugin.verification === 'discovered' && plugin.plugin_names.includes(nativeBundle + '/plugins/local-tool.mjs') && plugin.plugin_ids.includes('inspection-local')))
  assert.equal(result.mcp[0].verification, 'configured'); assert.deepEqual(result.mcp[0].tools, ['list_devices'])
  assert.doesNotMatch(JSON.stringify(result), /do-not-output|private.invalid/)
  const digest = evaluationCandidateDigest(candidate(root, sourceId))
  assert.equal(result.sources[0].candidate_sha256, digest)
  assert.equal(result.sources[0].candidate_sha256_basis, 'run-content-path-mode')
})

test('能力发现按真实业务身份筛选，固定Git读取同一快照且不枚举退休资产', async t => {
  const root = fixture(t), source = `business:${sourceId}@capability%2Fv1`
  const only = await discoverTaskCapabilities(root, { agent_id: sourceId })
  assert.deepEqual(only.sources.map(item => item.source), [`business:${sourceId}`])
  assert.deepEqual(only.unavailable, [])
  const selected = await discoverTaskCapabilities(root, { source })
  assert.deepEqual(selected.sources.map(item => item.source), [source])
  assert.equal(selected.sources[0].candidate_sha256, only.sources[0].candidate_sha256)
  const retired = await discoverTaskCapabilities(root, { source: 'experiment:EXP-inspection-task-001-r123456abcdef' })
  assert.deepEqual(retired.sources, [])
  assert.match(retired.unavailable[0].reason, /business:/)
})

test('原生handler从active业务能力发现到装配预览应用及真实文件回读，保留源码与执行权限', async t => {
  const root = fixture(t), script = plugin
  chmodSync(join(candidate(root, sourceId), script), 0o755)
  const output = join(root, '.hep/state/handler.mjs')
  mkdirSync(join(root, 'plugin'))
  symlinkSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(root, 'plugin', 'node_modules'), 'dir')
  const publicSources = platformPluginTypeSources(program)
  await build({ entryPoints: [join(program, 'apps/cli/agent-management.mts')], outfile: output,
    plugins: [{ name: 'platform-public-sources', setup(build) {
      build.onResolve({ filter: /^@harness-engineering-platform\// }, ({ path }) => {
        const source = publicSources[path]?.[0]
        return source ? { path: source } : undefined
      })
    } }],
    bundle: true, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection'] })
  const { createBusinessAgentsHandler } = await import(output)
  const sourceBefore = workspaceSnapshot(candidate(root, sourceId)), handler = createBusinessAgentsHandler(root)
  const call = async (action, payload) => {
    const result = await handler(action, payload, new AbortController().signal)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  const discovered = await call('tasks/capabilities', { agent_id: sourceId })
  assert.equal(discovered.sources[0].source, `business:${sourceId}`)
  const target = await call('tasks/capabilities', { agent_id: targetId })
  const paths = [discovered.sources[0].skills[0].path, script], files = []
  for (const path of paths) {
    const asset = await call('business/read', { agent_id: sourceId, path })
    const existing = await call('edit/read', { source_id: `business:${targetId}`, path })
    files.push({ source: discovered.sources[0].source, path, expected_source_sha256: asset.sha256, expected_target_sha256: existing.sha256 })
  }
  const input = { target_source: target.sources[0].source, expected_candidate_sha256: target.sources[0].candidate_sha256, files }
  const targetBefore = workspaceSnapshot(candidate(root, targetId))
  const preview = await call('tasks/assembly-preview', input)
  assert.equal(preview.bindings.runtime_verified, false)
  assert.deepEqual(workspaceSnapshot(candidate(root, targetId)), targetBefore)
  const applied = await call('tasks/assembly-apply', { ...input, confirmed: true })
  assert.equal(applied.source, `business:${targetId}`)
  assert.equal(applied.bindings.runtime_verified, false)
  for (const path of paths) {
    const asset = await call('business/read', { agent_id: targetId, path })
    assert.equal(asset.sha256, sha256(readFileSync(join(candidate(root, sourceId), path))))
  }
  assert.equal(lstatSync(join(candidate(root, targetId), script)).mode & 0o777, 0o755)
  assert.deepEqual(workspaceSnapshot(candidate(root, sourceId)), sourceBefore)
})

test('能力目录等待实际工具发现与固定版本引用，不从配置名字猜schema', async t => {
  const root = fixture(t), schema = { type: 'object', properties: { assetId: { type: 'integer' } }, required: ['assetId'] }
  let requested
  const result = await discoverTaskCapabilities(root, { server_id: 'soc-readonly', nativeServers: () => [{ id: 'soc-readonly', tools: { names: ['get_asset'] } }],
    discoveredTools: async serverId => { requested = serverId; return [{ server_id: serverId, name: 'get_asset', inputSchema: schema, headers: { Authorization: 'secret-value' } }] },
    compositionBindings: async () => [{ composition_id: 'asset-alerts', version_id: 'v-fixed', tool_name: 'query_asset_alerts', url: 'https://private.invalid' }],
  })
  assert.equal(requested, 'soc-readonly')
  assert.deepEqual(result.mcp[0].tool_schemas, [{ name: 'get_asset', inputSchema: schema, verification: 'discovered' }])
  assert.deepEqual(result.composition_bindings, [{ composition_id: 'asset-alerts', version_id: 'v-fixed', tool_name: 'query_asset_alerts', verification: 'published' }])
  assert.doesNotMatch(JSON.stringify(result), /secret-value|private.invalid|Authorization/)
})

test('能力目录只保留来源一致且完整的原生分组固定绑定，不输出凭据或猜补分组', async t => {
  const root = fixture(t), version = 'a'.repeat(64), implementation = 'b'.repeat(64)
  const fixed = { group_id: 'research-tools', group_target_digest: 'c'.repeat(64), tool_name: 'mcp__compositions__query_asset_alerts', compositionId: 'asset-alerts', versionId: version, expectedImplementationDigest: implementation, input_schema: { type: 'object' } }
  const entry = { composition_id: 'asset-alerts', version_id: version, tool_name: 'query_asset_alerts', source_digest: implementation }
  const result = await discoverTaskCapabilities(root, { compositionBindings: async () => [
    { ...entry, fixed_binding: { ...fixed, token: 'do-not-output' } },
    { ...entry, fixed_binding: { ...fixed, versionId: 'd'.repeat(64) } },
    { ...entry, fixed_binding: { ...fixed, group_target_digest: undefined } },
    { ...entry, fixed_binding_unavailable: '尚无可核验原生分组' },
  ] })
  assert.deepEqual(result.composition_bindings[0].fixed_binding, fixed)
  for (const binding of result.composition_bindings.slice(1)) assert.equal(binding.fixed_binding, undefined)
  assert.equal(result.composition_bindings[3].fixed_binding_unavailable, '尚无可核验原生分组')
  assert.doesNotMatch(JSON.stringify(result), /do-not-output|token/)
})

test('能力目录接受分组 v2 固定绑定并保留旧版默认值', async t => {
  const root = fixture(t), version = 'a'.repeat(64), implementation = 'b'.repeat(64)
  const entry = { composition_id: 'asset-alerts', version_id: version, tool_name: 'query_asset_alerts', source_digest: implementation }
  const fixed = { group_id: 'research-tools', group_link_version: 2, group_target_digest: 'c'.repeat(64),
    tool_name: 'query_asset_alerts', compositionId: 'asset-alerts', versionId: version,
    expectedImplementationDigest: implementation, input_schema: { type: 'object' } }
  const result = await discoverTaskCapabilities(root, { compositionBindings: async () => [
    { ...entry, fixed_binding: { ...fixed, token: 'do-not-output' } },
    { ...entry, fixed_binding: { ...fixed, tool_name: 'mcp__compositions__query_asset_alerts' } },
  ] })
  assert.deepEqual(result.composition_bindings[0].fixed_binding, fixed)
  assert.equal(result.composition_bindings[1].fixed_binding, undefined)
  assert.doesNotMatch(JSON.stringify(result), /do-not-output/)
})

test('装配预览无写入，应用复制真实 Skill 并核对配置引用，拒绝重复应用和来源漂移', async t => {
  const root = fixture(t), input = assemblyInput(root), target = join(candidate(root, targetId), input.files[0].path)
  assert.equal((await previewTaskAssembly(root, input)).bindings.status, 'declared'); assert.equal(existsSync(target), false)
  const receipt = await applyTaskAssembly(root, input)
  assert.equal(receipt.source, `business:${targetId}`); assert.equal(receipt.bindings.runtime_verified, false); assert.match(readFileSync(target, 'utf8'), /完整性/)
  await assert.rejects(applyTaskAssembly(root, input), /已变化/)
  const second = fixture(t), next = assemblyInput(second); next.files[0].expected_source_sha256 = '0'.repeat(64)
  await assert.rejects(previewTaskAssembly(second, next), /来源已变化/)
})

test('装配保留普通二进制资产字节，不通过文本转换改变来源', async t => {
  const root = fixture(t), path = 'dsh-home/example.bin', content = Buffer.from([0, 255, 128, 13, 10, 65])
  write(candidate(root, sourceId), path, content)
  const input = { ...assemblyInput(root), files: [{ source: `business:${sourceId}`, path, expected_source_sha256: sha256(content), expected_target_sha256: null }] }
  await previewTaskAssembly(root, input)
  assert.equal(existsSync(join(candidate(root, targetId), path)), false)
  await applyTaskAssembly(root, input)
  assert.deepEqual(readFileSync(join(candidate(root, targetId), path)), content)
})

test('整批装配先检查配置绑定，缺失依赖或越界路径不得部分写入', async t => {
  const root = fixture(t), input = assemblyInput(root), config = preset
  input.configuration_edits = [{ path: config, content: `- name: cordis:include\n  config:\n    path: ${nativeBundle}/plugins/missing.mjs\n`, expected_target_sha256: sha256(readFileSync(join(candidate(root, targetId), config))) }]
  await assert.rejects(applyTaskAssembly(root, input), /不存在的资产/)
  assert.equal(existsSync(join(candidate(root, targetId), input.files[0].path)), false)
  delete input.configuration_edits; input.files[0].target_path = '../escape.md'; await assert.rejects(applyTaskAssembly(root, input), /相对路径/)
  input.files[0].target_path = 'dsh/workspace/.env'; await assert.rejects(applyTaskAssembly(root, input), /当前 dsh-home 布局/)
  input.files[0].target_path = 'dsh-home/link/report.md'; symlinkSync(tmpdir(), join(candidate(root, targetId), 'dsh-home/link'))
  await assert.rejects(applyTaskAssembly(root, input), /符号链接/)
})

test('原生 !!js 配置可作为资产装配并检查引用，不执行表达式', async t => {
  const root = fixture(t), input = assemblyInput(root)
  const path = bundle + '/cordis.patch.yml', target = join(candidate(root, targetId), path)
  const content = `- id: business\n  config:\n    watch: !!js (() => { throw new Error("must-not-execute") })()\n    path: ${nativeHome}${preset.slice('dsh-home/'.length)}\n`
  input.configuration_edits = [{ path, content, expected_target_sha256: sha256(readFileSync(target)) }]
  assert.equal((await previewTaskAssembly(root, input)).bindings.status, 'declared')
  await applyTaskAssembly(root, input)
  assert.equal(readFileSync(target, 'utf8'), content)
})

test('装配错误携带实际阶段、路径和摘要，配置解析失败不泄露正文', async t => {
  const root = fixture(t), input = assemblyInput(root)
  const missing = { ...input, files: [{ ...input.files[0], path: 'dsh-home/missing.md' }] }
  await assert.rejects(previewTaskAssembly(root, missing), e => e.code === 'assembly_validation_failed' && e.details.stage === 'source' && e.details.path === 'dsh-home/missing.md' && e.details.filesystem_code === 'ENOENT')
  const drift = { ...input, files: [{ ...input.files[0], expected_source_sha256: '0'.repeat(64) }] }
  await assert.rejects(previewTaskAssembly(root, drift), e => e.code === 'assembly_validation_failed' && e.details.expected_sha256 === '0'.repeat(64) && e.details.actual_sha256 === input.files[0].expected_source_sha256)
  const path = preset
  const malformed = { ...input, configuration_edits: [{ path, content: 'values: [\nprivate_value: fixture-private-value\n', expected_target_sha256: sha256(readFileSync(join(candidate(root, targetId), path))) }] }
  await assert.rejects(previewTaskAssembly(root, malformed), e => e.code === 'assembly_validation_failed' && e.details.stage === 'configuration' && e.details.path === path && !JSON.stringify(e).includes('fixture-private-value'))
  const harness = readFileSync(join(candidate(root, targetId), 'harness.yaml'), 'utf8')
  await assert.rejects(previewTaskAssembly(root, { ...input, configuration_edits: [{ path: 'harness.yaml', content: harness.replace(targetId, sourceId), expected_target_sha256: sha256(harness) }] }), /智能体 ID 不能改变/)
  assert.equal(existsSync(join(candidate(root, targetId), input.files[0].path)), false)
})
