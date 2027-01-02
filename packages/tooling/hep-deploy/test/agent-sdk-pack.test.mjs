import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { fixture, write, command, catalog, exportRecord, writeLockedDshPeers, exportedCompose } from './agent-fixture.mjs'
import { agentCandidateDigest, inspectAgentSnapshot } from '../agent/snapshot.mts'
import { sha256File } from '../manifest.mts'
import { harnessDigest } from '../agent/layout.mts'
import { packAgent, previewAgentPackage } from '../agent/pack.mts'
import { zipExtract } from '../fsutil.mts'
import { createOfflineKnowledgeProvider } from '../../../host/hep-delivery/src/offline-knowledge.ts'
import { mcpImplementationFiles } from '../../../host/hep-mcp/contracts/implementation-files.ts'
import { describeStandaloneSdkAdapter, standaloneSdkAdapterFiles, standaloneSdkAdapterSourceFiles,
  standaloneSdkControlPackage } from '../../../runtime/hep-business-runtime/adapter/standalone-sdk-adapter.mts'

const sdkLegacyFiles = ['prepare-verification-home.mjs', 'runtime-environment.mts', 'runtime-packages.mjs',
  'sdk-module-links.mts', 'sdk-runner.mts', 'sdk-task.mts']

function sdkFixture(t) {
  const f = fixture(t, 'amd64', 'business:alpha', { profile: 'sdk' })
  write(join(f.candidate, 'sdk/example.ts'), "import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'\n// 当前版本示例。\n")
  write(join(f.candidate, 'sdk/README.md'), '# 当前版本 TypeScript SDK 接入\n\n会话与调用说明由该版本维护。\n')
  const program = new URL('../../../../', import.meta.url)
  for (const file of mcpImplementationFiles(fileURLToPath(program))) {
    const target = join(f.program, file)
    if (existsSync(target)) continue
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(new URL(file, program), target)
  }
  const runtimeBuild = 'packages/tooling/hep-deploy/build/runtime-bundles.mts'
  assert.equal(realpathSync(join(f.program, runtimeBuild)), realpathSync(new URL(runtimeBuild, program)))
  for (const name of standaloneSdkAdapterSourceFiles.filter(file => file !== 'runtime-environment.mts')) {
    write(join(f.program, 'packages/runtime/hep-business-runtime/adapter', name), readFileSync(new URL(`../../../runtime/hep-business-runtime/adapter/${name}`, import.meta.url), 'utf8'))
  }
  return f
}

test('SDK 独立包保留官方运行入口、示例与文档，无业务 Web 端口和网页探针', async t => {
  const f = sdkFixture(t)
  assert.equal(previewAgentPackage(f.input).profile, 'sdk')
  const result = await packAgent(f.input), root = join(f.root, 'sdk-package')
  zipExtract(result.archive, root)
  assert.equal(result.manifest.source.profile, 'sdk')
  const compose = exportedCompose(root)
  for (const service of Object.values(compose.services)) { assert.equal(service.environment.HOME, '/var/lib/dsh'); assert.equal(service.environment.DSH_HOME, '/var/lib/dsh') }
  assert.equal(compose.services.dsh.ports, undefined)
  assert.equal(compose.services.dsh.healthcheck, undefined)
  assert.equal(compose.services.dsh.restart, undefined)
  assert.equal(compose.services['home-init'].restart, undefined)
  assert.equal(compose.services.dsh.environment.STANDALONE_PORT, undefined)
  assert.ok(compose.services.dsh.volumes.some(volume => volume.target === '/opt/node_modules' && volume.read_only === true))
  assert.equal(result.manifest.sdkAdapter?.schemaVersion, 7)
  assert.match(result.manifest.sdkAdapter.sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(compose.services.dsh.entrypoint, ['node', '/opt/dsh-adapter/runtime-environment.mts', '/opt/dsh-adapter/sdk-runner.mts'])
  const adapter = join(root, 'runtime/sdk-adapter')
  assert.deepEqual(compose.services.dsh.volumes.find(volume => volume.target === '/opt/dsh-adapter'), {
    type: 'bind', source: adapter, target: '/opt/dsh-adapter', read_only: true, bind: { create_host_path: false },
  })
  for (const service of [compose.services['home-init'], compose.services.dsh]) {
    assert.deepEqual(service.volumes.find(volume => volume.target === '/opt/dsh-standalone/adapter'), {
      type: 'bind', source: join(root, 'runtime/adapter'), target: '/opt/dsh-standalone/adapter', read_only: true,
      bind: { create_host_path: false },
    })
  }
  assert.match(compose.services['home-init'].command[0], /\/opt\/dsh-standalone\/adapter\/standalone-bootstrap\.js/)
  const files = readdirSync(adapter, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => relative(adapter, join(entry.parentPath, entry.name))).sort()
  assert.deepEqual(files, standaloneSdkAdapterFiles)
  assert.equal(standaloneSdkControlPackage(root, result.manifest.sdkAdapter), join(adapter, 'r02'))
  for (const file of standaloneSdkAdapterSourceFiles) {
    assert.equal(sha256File(join(adapter, file)), sha256File(join(f.program, 'packages/runtime/hep-business-runtime/adapter', file)))
  }
  command(process.execPath, ['--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url'
    for (const path of process.argv.slice(2)) await import(pathToFileURL(path).href)
  `, 'check-sdk-adapter', join(adapter, 'sdk-runner.mts'), join(adapter, 'sdk-module-links.mts')])
  assert.deepEqual(compose.services.dsh.command, ['/var/lib/dsh/standalone/sdk-options.json', '/var/lib/dsh/standalone/input.json'])
  assert.equal(existsSync(join(root, 'runtime/web')), false)
  assert.deepEqual(readdirSync(join(root, 'runtime')).sort(), ['adapter', 'bootstrap-docker.sh', 'dsh-dev.mjs', 'node', 'runtime-environment.mts', 'sdk-adapter'])
  const example = 'sdk/example.ts'
  assert.equal(sha256File(join(root, 'harness', example)), sha256File(join(f.candidate, example)))
  assert.match(readFileSync(join(root, 'config/README.md'), 'utf8'), /SDK/)
  assert.equal(JSON.parse(readFileSync(join(root, 'config/seed/standalone.json'), 'utf8')).profile, 'sdk')
  command('bash', ['-n', join(root, 'dsh-dev')])

  const runner = join(adapter, 'sdk-runner.mts'), original = readFileSync(runner)
  write(runner, 'export {}\n')
  assert.throws(() => exportedCompose(root), /SDK 适配器摘要不符/)
  rmSync(runner)
  symlinkSync(join(f.program, 'packages/runtime/hep-business-runtime/adapter/sdk-runner.mts'), runner)
  assert.throws(() => exportedCompose(root), /SDK 适配器文件必须是普通文件/)
  rmSync(runner)
  write(runner, original)
  write(join(root, 'manifest.json'), JSON.stringify({ ...result.manifest, sdkAdapter: { ...result.manifest.sdkAdapter, schemaVersion: 0 } }))
  assert.throws(() => exportedCompose(root), /SDK 适配器清单版本无效/)
  rmSync(join(adapter, 'sdk-profile.patch.yml'))
  write(join(root, 'manifest.json'), JSON.stringify(result.manifest))
  assert.throws(() => exportedCompose(root), /SDK 适配器文件集合不符/)
  for (const file of readdirSync(adapter).filter(file => !sdkLegacyFiles.includes(file))) {
    rmSync(join(adapter, file), { recursive: true })
  }
  write(join(adapter, 'profile-bundles.mjs'), 'export {}\n')
  write(join(root, 'manifest.json'), JSON.stringify({ ...result.manifest, sdkAdapter: describeStandaloneSdkAdapter(adapter, 1) }))
  const oldAdapter = exportedCompose(root)
  assert.equal(oldAdapter.services.dsh.entrypoint.at(-1), '/opt/dsh-adapter/sdk-runner.mts')
  assert.ok(!oldAdapter.services['home-init'].volumes.some(volume => volume.target === '/opt/dsh-standalone/sdk-profile.patch.yml'))
  const { sdkAdapter: _sdkAdapter, runtimeAdapterSha256: _runtimeAdapterSha256, ...legacy } = result.manifest
  rmSync(join(root, 'runtime/adapter'), { recursive: true })
  write(join(root, 'manifest.json'), JSON.stringify(legacy))
  assert.throws(() => exportedCompose(root), /SDK 适配器缺少清单记录/)
  rmSync(adapter, { recursive: true })
  const legacyCompose = exportedCompose(root)
  assert.equal(legacyCompose.services.dsh.entrypoint.at(-1), '/opt/dsh-standalone/sdk-runner.mts')
  assert.ok(!legacyCompose.services.dsh.volumes.some(volume => volume.target === '/opt/dsh-adapter'))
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
  write(harness, readFileSync(harness, 'utf8') + '\nmodel_bindings:\n  main: {provider: api, model: main-model}\n  presets:\n    reviewer: {provider: api, model: review-model}\nrole_instructions:\n  alpha-main: roles/main.md\n  reviewer: dsh-home/references/reviewer.md\nproject_workspace:\n  path: project\n')
  const profile = join(f.candidate, 'dsh-home/profiles/sdk/cordis.patch.yml')
  const includes = JSON.parse(readFileSync(profile, 'utf8'))
  includes.push({ name: 'cordis:include', config: { path: './harness-bundle/presets/reviewer/agent.cordis.yml' } })
  write(profile, JSON.stringify(includes))
  write(join(f.candidate, 'dsh-home/profiles/sdk/harness-bundle/presets/reviewer/agent.cordis.yml'),
    JSON.stringify([{ name: '@deepseek-ai/dsh-agent-preset', config: { id: 'reviewer' } }]))
  write(join(f.candidate, 'roles/main.md'), '# 主角色\n')
  write(join(f.candidate, 'dsh-home/references/reviewer.md'), '# 评审角色\n')
  write(join(f.candidate, 'project/package.json'), '{"name":"sdk-project","private":true}\n')
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js'), 'export {}\n')
  const sourcePreset = readFileSync(join(f.candidate, 'dsh-home/profiles/sdk/harness-bundle/presets/alpha-main/agent.cordis.yml'), 'utf8')
  const snapshot = inspectAgentSnapshot(f.input)
  assert.ok(snapshot.files.some(file => file.path === 'assets/candidate/project/package.json'))
  assert.ok(snapshot.files.some(file => file.path === 'assets/candidate/roles/main.md'))
  const result = await packAgent(f.input), root = join(f.root, 'sdk-roles')
  zipExtract(result.archive, root)
  assert.equal(readFileSync(join(root, 'harness/dsh-home/profiles/sdk/harness-bundle/presets/alpha-main/agent.cordis.yml'), 'utf8'), sourcePreset)
  assert.equal(readFileSync(join(root, 'harness/roles/main.md'), 'utf8'), '# 主角色\n')
  const compose = exportedCompose(root)
  assert.deepEqual(compose.services.dsh.volumes.find(volume => volume.target === '/var/lib/dsh/profiles/sdk/harness-bundle'), {
    type: 'bind', source: join(root, 'harness/dsh-home/standalone/native-bundle'),
    target: '/var/lib/dsh/profiles/sdk/harness-bundle', read_only: true, bind: { create_host_path: false },
  })
  assert.ok(compose.services.dsh.volumes.some(volume => volume.target === '/opt/harness-candidate' && volume.source === join(root, 'harness')))
  assert.ok(compose.services.dsh.volumes.filter(volume => volume.target.startsWith('/opt/harness-candidate')).every(volume => volume.read_only))
  assert.equal(agentCandidateDigest(f.candidate), snapshot.candidateSha256)
  assert.deepEqual(readdirSync(join(root, 'runtime')).sort(), ['adapter', 'bootstrap-docker.sh', 'dsh-dev.mjs', 'node', 'runtime-environment.mts', 'sdk-adapter'])
})

test('SDK 校验运行资产与 Profile，导出期间来源变化时拒绝出包，重新冻结后按新版本导出', async t => {
  const f = sdkFixture(t), harness = join(f.candidate, 'harness.yaml')
  const original = readFileSync(harness, 'utf8')
  write(harness, original.replace('profile: sdk', 'profile: other'))
  assert.throws(() => previewAgentPackage(f.input), /profile/)
  write(harness, original + '\nrole_instructions:\n  alpha-main: roles/missing.md\n')
  write(join(f.candidate, 'roles/present.md'), '# 另一个角色\n')
  assert.throws(() => previewAgentPackage(f.input), /roles\/missing\.md/)
  write(harness, original)
  const profile = join(f.candidate, 'dsh-home/profiles/sdk/package.json')
  const originalProfile = readFileSync(profile, 'utf8')
  const invalid = JSON.parse(originalProfile)
  invalid.dsh.profile.bundles = ['@deepseek-ai/dsh-base', 'unhandled-bundle']
  write(profile, JSON.stringify(invalid))
  assert.throws(() => previewAgentPackage(f.input), /Profile|Bundle/)
  write(profile, originalProfile)
  await assert.rejects(packAgent(f.input, { onProgress(progress) {
    if (progress.stage === 'snapshot') write(join(f.candidate, 'dsh-home/AGENTS.md'), '导出时变化')
  } }), /导出期间文件内容变化：dsh-home\/AGENTS\.md/)
  assert.deepEqual(readdirSync(f.out), [])
  const frozen = inspectAgentSnapshot(f.input)
  const changed = await packAgent({ ...f.input, expectedCandidateSha256: frozen.candidateSha256 })
  const copied = join(f.root, 'changed-during-export')
  zipExtract(changed.archive, copied)
  assert.equal(readFileSync(join(copied, 'harness/dsh-home/AGENTS.md'), 'utf8'), '导出时变化')
  const source = changed.manifest.source
  assert.equal(source.candidateSha256, frozen.candidateSha256)
  assert.equal(source.harnessSha256, harnessDigest(join(copied, 'harness')))
  const archived = exportRecord(f, changed).sourceFiles
  assert.deepEqual(archived.map(item => item.sourcePath), frozen.files.map(item => item.sourcePath))
  for (const item of frozen.files) {
    assert.equal(archived.find(file => file.sourcePath === item.sourcePath).sha256, item.sha256)
    assert.equal(sha256File(join(copied, 'harness', item.sourcePath)), item.sha256, item.sourcePath)
  }
})

for (const location of ['roles/main.md', 'project/README.md', 'dsh-home/AGENTS.md', 'dsh-home/profiles/sdk/harness-bundle/presets/reference.md', 'dsh-home/profiles/sdk/harness-bundle/cordis.patch.yml']) {
  test(`离线 SDK 包按实际冻结清单收集 ${location} 的参考，提供方可按原 URL 读取`, async t => {
    const f = sdkFixture(t), harness = join(f.candidate, 'harness.yaml')
    const declaration = location.startsWith('roles/') ? '\nrole_instructions:\n  alpha-main: roles/main.md\n'
      : location.startsWith('project/') ? '\nproject_workspace:\n  path: project\n' : ''
    write(harness, readFileSync(harness, 'utf8') + declaration)
    const url = 'https://docs.agent-fixture.test/business-rules.md'
    write(join(f.candidate, location), location.endsWith('.yml') ? `# 业务正文\n# 任务前阅读[业务规则](${url})。\n[]\n` : `# 业务正文\n\n任务前阅读[业务规则](${url})。\n`)
    write(join(f.candidate, 'dsh-home/references/reference.md'), '# 固定规则\n\n输出必须保留 source_revision。\n')
    write(join(f.candidate, 'unselected.md'), '不属于装载资产的参考 https://docs.agent-fixture.test/unselected.md\n')
    write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js'), 'export {}\n')
    const input = { ...f.input, mode: 'offline', knowledgeSources: [{ url, path: 'dsh-home/references/reference.md' }] }
    const preview = previewAgentPackage(input)
    assert.deepEqual(preview.knowledge.references.filter(ref => ref.kind === 'document').map(ref => ref.url), [url])
    assert.equal(preview.knowledge.references.some(ref => ref.required), false)
    const result = await packAgent(input), root = join(f.root, 'offline-sdk')
    zipExtract(result.archive, root)
    assert.equal(exportRecord(f, result).knowledge.sources.length, 1)
    assert.equal(exportRecord(f, result).knowledge.references.some(ref => ref.url.endsWith('/unselected.md')), false)
    const fetched = await createOfflineKnowledgeProvider(join(root, 'harness/knowledge/offline/index.json')).fetch({ url })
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
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js'), 'export {}\n')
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
  writeLockedDshPeers(t, f.program, { '@deepseek-ai/dsh-sdk-client': '1.0.0' })
  const before = previewAgentPackage(f.input)
  assert.equal(before.resourceReady, true)
  assert.ok(before.dependencyPackages.some(item => item.path === 'candidate/project' && item.dependencies.includes('fixture-sdk-lib') && !item.dependencies.includes('@deepseek-ai/dsh-sdk-client')))
  assert.ok(before.dependencyPackages.some(item => item.path === 'python/candidate/project' && !item.ready))
  write(join(f.candidate, 'project/node_modules/fixture-sdk-lib/index.js'), 'export const ready = true\n')
  write(join(f.candidate, 'project/vendor/site-packages/fixture_py_lib/__init__.py'), 'READY = True\n')
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js'), 'export {}\n')
  catalog(f, { 'fixture-sdk-lib': '1.0.0' }, 'fixture_py_lib==1.0.0\n')
  const result = await packAgent(f.input), root = join(f.root, 'sdk-project-dependencies')
  zipExtract(result.archive, root)
  assert.equal(existsSync(join(root, 'harness/project/node_modules')), false)
  assert.deepEqual(readdirSync(join(root, 'runtime')).sort(), ['adapter', 'bootstrap-docker.sh', 'dsh-dev.mjs', 'node', 'runtime-environment.mts', 'sdk-adapter'])
})
