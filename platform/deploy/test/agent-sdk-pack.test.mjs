import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fixture, write, command, catalog, exportRecord } from './agent-fixture.mjs'
import { agentCandidateDigest, inspectAgentSnapshot } from '../agent/snapshot.mts'
import { sha256File, sha256Text } from '../manifest.mts'
import { packAgent, previewAgentPackage } from '../agent/pack.mts'
import { zipExtract } from '../fsutil.mts'
import { createOfflineKnowledgeProvider } from '../../plugin/src/standalone-knowledge/index.ts'

function sdkFixture(t) {
  const f = fixture(t), harness = join(f.candidate, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8').replace('loadable_assets:\n', 'loadable_assets:\n  profile: sdk\n'))
  write(join(f.candidate, 'sdk/example.ts'), "import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'\n// 当前版本示例。\n")
  write(join(f.candidate, 'sdk/README.md'), '# 当前版本 TypeScript SDK 接入\n\n会话与调用说明由该版本维护。\n')
  for (const name of ['sdk-runner.mts', 'sdk-preset.mts', 'sdk-profile.patch.yml', 'sdk-module-links.mts', 'prepare-verification-home.mjs']) {
    write(join(f.program, 'runtime/adapters/dsh-container', name), readFileSync(new URL(`../../../runtime/adapters/dsh-container/${name}`, import.meta.url), 'utf8'))
  }
  return f
}

test('SDK 独立包保留官方运行入口、示例与文档，无业务 Web 端口和网页探针', async t => {
  const f = sdkFixture(t)
  assert.equal(previewAgentPackage(f.input).profile, 'sdk')
  const result = await packAgent(f.input), root = join(f.root, 'sdk-package')
  zipExtract(result.archive, root)
  assert.equal(result.manifest.source.profile, 'sdk')
  const compose = JSON.parse(readFileSync(join(root, 'config/compose.yaml'), 'utf8'))
  for (const service of Object.values(compose.services)) { assert.equal(service.environment.HOME, '/var/lib/dsh'); assert.equal(service.environment.DSH_HOME, '/var/lib/dsh') }
  assert.equal(compose.services.dsh.ports, undefined)
  assert.equal(compose.services.dsh.healthcheck, undefined)
  assert.equal(compose.services.dsh.restart, undefined)
  assert.equal(compose.services.init.restart, undefined)
  assert.equal(compose.services.dsh.environment.STANDALONE_PORT, undefined)
  assert.ok(compose.services.dsh.volumes.some(volume => volume.target === '/opt/node_modules' && volume.read_only === true))
  assert.deepEqual(compose.services.dsh.command, ['sdk-run', '/var/lib/dsh/standalone/input.json'])
  assert.equal(existsSync(join(root, 'runtime/web')), false)
  assert.deepEqual(readdirSync(join(root, 'runtime')), ['bootstrap-docker.sh'])
  const example = 'sdk/example.ts'
  assert.equal(sha256File(join(root, 'harness', example)), sha256File(join(f.candidate, example)))
  assert.match(readFileSync(join(root, 'config/README.md'), 'utf8'), /SDK/)
  assert.equal(JSON.parse(readFileSync(join(root, 'config/seed/standalone.json'), 'utf8')).profile, 'sdk')
  command('bash', ['-n', join(root, 'standalone_agent_launcher')])
})

test('SDK 版本修改后的示例与指南原字节进入包及来源摘要，装配运行器不覆盖内容', async t => {
  const f = sdkFixture(t), before = previewAgentPackage(f.input)
  const example = "// 版本专有示例，保持原始 CRLF。\r\nimport { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'\r\n"
  const guide = '# 版本专有接入说明\n\n本版本的输入约定与通用模板不同。\n'
  write(join(f.candidate, 'sdk/example.ts'), example)
  write(join(f.candidate, 'sdk/README.md'), guide)
  const snapshot = inspectAgentSnapshot(f.input)
  assert.notEqual(snapshot.candidateSha256, before.candidateSha256)
  assert.equal(snapshot.omitted.some(path => path === 'sdk/example.ts' || path === 'sdk/README.md'), false)
  assert.ok((await packAgent({ ...f.input, expectedCandidateSha256: before.candidateSha256 })).archive)
  const result = await packAgent(f.input), root = join(f.root, 'sdk-source-bytes')
  zipExtract(result.archive, root)
  assert.equal(result.manifest.source.candidateSha256, agentCandidateDigest(f.candidate))
  for (const path of ['sdk/example.ts', 'sdk/README.md']) {
    assert.equal(exportRecord(f, result).sourceFiles.find(file => file.sourcePath === path)?.sha256, sha256File(join(f.candidate, path)))
    assert.equal(sha256File(join(root, 'harness', path)), sha256File(join(f.candidate, path)))
  }
})

test('SDK 包完整承接主子角色模型投影及 Candidate 外层业务项目，不回写源资产', async t => {
  const f = sdkFixture(t), harness = join(f.candidate, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8') + '\nmodel_bindings:\n  main: {provider: api, model: main-model}\n  presets:\n    reviewer: {provider: api, model: review-model}\nrole_instructions:\n  alpha-main: roles/main.md\n  reviewer: dsh/workspace/reviewer.md\nproject_workspace:\n  path: project\n')
  write(join(f.candidate, 'dsh/presets/reviewer/agent.cordis.yml'), '[]\n')
  write(join(f.candidate, 'roles/main.md'), '# 主角色\n')
  write(join(f.candidate, 'dsh/workspace/reviewer.md'), '# 评审角色\n')
  write(join(f.candidate, 'project/package.json'), '{"name":"sdk-project","private":true}\n')
  write(join(f.program, 'platform/plugin/lib/model-binding-runtime.js'), 'export {}\n')
  const sourcePreset = readFileSync(join(f.candidate, 'dsh/presets/alpha-main/agent.cordis.yml'), 'utf8')
  const snapshot = inspectAgentSnapshot(f.input)
  assert.ok(snapshot.files.some(file => file.path === 'assets/candidate/project/package.json'))
  assert.ok(snapshot.files.some(file => file.path === 'assets/candidate/roles/main.md'))
  const result = await packAgent(f.input), root = join(f.root, 'sdk-roles')
  zipExtract(result.archive, root)
  assert.equal(readFileSync(join(root, 'harness/dsh/presets/alpha-main/agent.cordis.yml'), 'utf8'), sourcePreset)
  assert.equal(readFileSync(join(root, 'harness/roles/main.md'), 'utf8'), '# 主角色\n')
  const compose = JSON.parse(readFileSync(join(root, 'config/compose.yaml'), 'utf8'))
  assert.ok(compose.services.dsh.volumes.some(volume => volume.target === '/opt/dsh-presets' && volume.source === './state/home/standalone/presets'))
  assert.ok(compose.services.dsh.volumes.some(volume => volume.target === '/opt/harness-candidate' && volume.source === '${AGENT_HARNESS_ROOT:-./harness}'))
  assert.ok(compose.services.dsh.volumes.filter(volume => volume.target.startsWith('/opt/harness-candidate')).every(volume => volume.read_only))
  assert.equal(agentCandidateDigest(f.candidate), snapshot.candidateSha256)
  assert.deepEqual(readdirSync(join(root, 'runtime')), ['bootstrap-docker.sh'])
})

test('SDK运行资产缺失和未知Profile保留错误，来源变化导出实际复制字节', async t => {
  const f = sdkFixture(t), harness = join(f.candidate, 'harness.yaml')
  const original = readFileSync(harness, 'utf8')
  write(harness, original.replace('profile: sdk', 'profile: other'))
  assert.throws(() => previewAgentPackage(f.input), /profile/)
  write(harness, original + '\nrole_instructions:\n  alpha-main: roles/missing.md\n')
  assert.throws(() => previewAgentPackage(f.input), /SDK 运行资产/)
  write(harness, original)
  write(harness, original.replace('profile: sdk', 'profile: sdk\n  profile_manifest: dsh/managed/sdk-profile.package.json'))
  write(join(f.candidate, 'dsh/managed/sdk-profile.package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', 'unhandled-bundle'] } } }))
  assert.throws(() => previewAgentPackage(f.input), /额外或不同的 bundle/)
  write(join(f.candidate, 'dsh/managed/sdk-profile.package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] } } }))
  write(harness, original)
  const changed = await packAgent(f.input, { onProgress(progress) {
    if (progress.stage === 'snapshot') write(join(f.candidate, 'dsh/workspace/AGENTS.md'), '导出时变化')
  } })
  const copied = join(f.root, 'changed-during-export')
  zipExtract(changed.archive, copied)
  assert.equal(readFileSync(join(copied, 'harness/dsh/workspace/AGENTS.md'), 'utf8'), '导出时变化')
  assert.equal(exportRecord(f, changed).sourceFiles.find(file => file.sourcePath === 'dsh/workspace/AGENTS.md').sha256, sha256File(join(copied, 'harness/dsh/workspace/AGENTS.md')))
  assert.equal(changed.manifest.source.candidateSha256, agentCandidateDigest(join(copied, 'harness')))
})

for (const location of ['roles/main.md', 'project/README.md', 'dsh/workspace/AGENTS.md', 'dsh/presets/reference.md', 'dsh/managed/alpha.patch.yml']) {
  test(`离线 SDK 包按实际冻结清单收集 ${location} 的参考，提供方可按原 URL 读取`, async t => {
    const f = sdkFixture(t), harness = join(f.candidate, 'harness.yaml')
    const declaration = location.startsWith('roles/') ? '\nrole_instructions:\n  alpha-main: roles/main.md\n'
      : location.startsWith('project/') ? '\nproject_workspace:\n  path: project\n' : ''
    write(harness, readFileSync(harness, 'utf8') + declaration)
    const url = 'https://docs.agent-fixture.test/business-rules.md'
    write(join(f.candidate, location), location.endsWith('.yml') ? `# 业务正文\n# 任务前阅读[业务规则](${url})。\n[]\n` : `# 业务正文\n\n任务前阅读[业务规则](${url})。\n`)
    write(join(f.candidate, 'dsh/workspace/reference.md'), '# 固定规则\n\n输出必须保留 source_revision。\n')
    write(join(f.candidate, 'unselected.md'), '不属于装载资产的参考 https://docs.agent-fixture.test/unselected.md\n')
    write(join(f.program, 'platform/plugin/lib/model-binding-runtime.js'), 'export {}\n')
    const input = { ...f.input, mode: 'offline', knowledgeSources: [{ url, path: 'dsh/workspace/reference.md' }] }
    const preview = previewAgentPackage(input)
    assert.deepEqual(preview.knowledge.references.filter(ref => ref.kind === 'document').map(ref => ref.url), [url])
    assert.equal(preview.knowledge.references.some(ref => ref.required), false)
    const result = await packAgent(input), root = join(f.root, 'offline-sdk')
    zipExtract(result.archive, root)
    assert.equal(exportRecord(f, result).knowledge.sources.length, 1)
    assert.equal(exportRecord(f, result).knowledge.references.some(ref => ref.url.endsWith('/unselected.md')), false)
    const fetched = await createOfflineKnowledgeProvider(join(root, 'harness/dsh/workspace/knowledge/offline/index.json')).fetch({ url })
    assert.equal(fetched.statusCode, 200)
    assert.match(fetched.body.content, /source_revision/)
    await assert.rejects(packAgent({ ...input, knowledgeSources: [{ url, path: '../outside.md' }] }), /已冻结/)
  })
}

test('外层角色的背景资料获取失败仅提醒，显式本地快照缺失时拒绝出包', async t => {
  const f = sdkFixture(t), harness = join(f.candidate, 'harness.yaml')
  const url = 'http://127.0.0.1:1/missing.md'
  write(harness, readFileSync(harness, 'utf8') + '\nrole_instructions:\n  alpha-main: roles/main.md\n')
  write(join(f.candidate, 'roles/main.md'), `请阅读[背景资料](${url})。\n`)
  write(join(f.program, 'platform/plugin/lib/model-binding-runtime.js'), 'export {}\n')
  const input = { ...f.input, mode: 'offline' }
  const references = previewAgentPackage(input).knowledge.references
  assert.equal(references.filter(ref => ref.url === url).length, 1)
  assert.equal(references.some(ref => ref.required), false)
  const result = await packAgent(input)
  assert.ok(exportRecord(f, result).knowledge.warnings.some(item => item.url === url && !item.required))
  await assert.rejects(packAgent({ ...input, knowledgeSources: [{ url, path: 'roles/missing.md' }] }), /已冻结/)
})

test('SDK 外层依赖缺口提示后可导出，宿主依赖不进入包', async t => {
  const f = sdkFixture(t), harness = join(f.candidate, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8') + '\nproject_workspace:\n  path: project\n')
  write(join(f.candidate, 'project/package.json'), JSON.stringify({ name: 'business-project', dependencies: { 'fixture-sdk-lib': '1.0.0' }, peerDependencies: { '@deepseek-ai/dsh-sdk-client': '*' } }))
  write(join(f.candidate, 'project/requirements.txt'), 'fixture_py_lib==1.0.0\n')
  const runtime = join(f.program, 'runtime/dsh')
  const dependency = '@deepseek-ai/dsh-sdk-client', version = '1.0.0', packageManager = 'pnpm@11.28.5'
  const pnpmLock = 'lockfileVersion: 9.0\n'
  write(join(runtime, 'pnpm-lock.yaml'), pnpmLock)
  write(join(runtime, 'package.json'), JSON.stringify({ version, packageManager }))
  write(join(runtime, 'apps/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', dependencies: { [dependency]: version } }))
  write(join(runtime, 'node_modules', dependency, 'package.json'), JSON.stringify({ name: dependency, version }))
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({
    commit: 'a'.repeat(40), tree: 'b'.repeat(40), cli_version: version, repository: 'https://example.invalid/dsh.git',
    package_manager: packageManager, pnpm_lock_sha256: sha256Text(pnpmLock),
  }))
  const declarations = process.env.HEP_DSH_DECLARATIONS_ROOT
  process.env.HEP_DSH_DECLARATIONS_ROOT = runtime
  t.after(() => {
    if (declarations === undefined) delete process.env.HEP_DSH_DECLARATIONS_ROOT
    else process.env.HEP_DSH_DECLARATIONS_ROOT = declarations
  })
  const before = previewAgentPackage(f.input)
  assert.equal(before.resourceReady, true)
  assert.ok(before.dependencyPackages.some(item => item.path === 'candidate/project' && item.dependencies.includes('fixture-sdk-lib') && !item.dependencies.includes('@deepseek-ai/dsh-sdk-client')))
  assert.ok(before.dependencyPackages.some(item => item.path === 'python/candidate/project' && !item.ready))
  write(join(f.candidate, 'project/node_modules/fixture-sdk-lib/index.js'), 'export const ready = true\n')
  write(join(f.candidate, 'project/vendor/site-packages/fixture_py_lib/__init__.py'), 'READY = True\n')
  write(join(f.program, 'platform/plugin/lib/model-binding-runtime.js'), 'export {}\n')
  catalog(f, { 'fixture-sdk-lib': '1.0.0' }, 'fixture_py_lib==1.0.0\n')
  const result = await packAgent(f.input), root = join(f.root, 'sdk-project-dependencies')
  zipExtract(result.archive, root)
  assert.equal(existsSync(join(root, 'harness/project/node_modules')), false)
  assert.deepEqual(readdirSync(join(root, 'runtime')), ['bootstrap-docker.sh'])
})
