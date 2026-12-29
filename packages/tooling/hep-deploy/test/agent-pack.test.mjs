import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { parseEnv } from 'node:util'
import { fileURLToPath } from 'node:url'
import { collectEntries, sha256File, sha256Text, verifyEntries } from '../manifest.mts'
import { retainPlatformRuntimeArchive } from '../runtime-image-archive.mts'
import { zipExtract } from '../fsutil.mts'
import { previewAgentPackage, packAgent } from '../agent/pack.mts'
import { assertStandaloneVersionSupported } from '../agent/standalone-source.mts'
import { createDeploymentSeed } from '../agent/project-seed.mts'
import { copyNativeHarness } from '../agent/layout.mts'
import { agentCandidateDigest, assertDependencyArchitecture, copyAgentSnapshot, inspectAgentSnapshot } from '../agent/snapshot.mts'
import { syncBusinessArtifacts } from '../agent/artifact-groups.mts'
import { harnessDigest } from '../agent/layout.mts'
import { copyWorkspaceBusinessOutputs, prepareSelectedBusinessBuilds, restoreWorkspaceBusinessOutputs, verifyWorkspaceBusinessOutputs } from '../business-build.mts'
import { inspectWorkspaceBusinessArtifacts, packWorkspaceBusinessArtifacts, restoreWorkspaceBusinessArtifacts } from '../workspace-artifacts.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { agentSeed } from '../agent/seed.mts'
import { readBusinessDefault, BusinessDefaultError } from '../../../host/hep-context/contracts/business-default.ts'
import { validateStandaloneConfig } from '../../../runtime/hep-business-runtime/adapter/standalone/config.mts'
import { agentCommand } from '../agent/process.mts'
import { preparedBuildNpm } from '../build/build-npm.mts'
import { candidateDigest, candidateFiles } from '../../../host/hep-assets/contracts/candidate-files.ts'
import { projectHarnessPresets } from '../../../host/hep-assets/contracts/harness-preset-projection.ts'
import { parseHarnessRuntime } from '../../../host/hep-assets/contracts/harness-runtime.ts'
import { currentHarnessContractPath, nativeHarnessContractPath } from '../../../host/hep-assets/contracts/business-asset-contract.ts'
import { processBirth } from '../../../host/hep-context/contracts/platform-entry.ts'
import { standaloneAdapterFiles } from '../../../runtime/hep-business-runtime/adapter/runtime-role.mts'
import { standaloneRuntimeAdapterPath } from '../../../runtime/hep-business-runtime/adapter/standalone-runtime-adapter.mts'
import { pluginArchiveName } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { retainPluginReleaseMedia, verifyPluginReleaseArchive } from '../plugin-release-media.mts'

import { fixture, write, elf, command, catalog, exportRecord, exportedCompose } from './agent-fixture.mjs'

function useCurrentHarnessFixture(f) {
  const home = 'dsh-home', profile = `${home}/profiles/web`, bundle = `${profile}/harness-bundle`
  const packageName = '@hep-business/alpha'
  rmSync(join(f.candidate, 'dsh'), { recursive: true, force: true })
  const repository = process.env.HARNESS_BUSINESS_AGENTS_ROOT
    ?? fileURLToPath(new URL('../../../../../manager-workspace/business-agents/', import.meta.url))
  write(join(f.business, currentHarnessContractPath), readFileSync(join(repository, currentHarnessContractPath)))
  write(join(f.candidate, 'harness.yaml'), "schema_version: '3.0'\nagent: {id: alpha}\nloadable_assets: {home: dsh-home, profile: web, preset_id: alpha-main}\n")
  write(join(f.candidate, home, 'AGENTS.md'), '固定父智能体的指令\n')
  write(join(f.candidate, profile, 'package.json'), JSON.stringify({ dependencies: { [packageName]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', packageName] } } }))
  write(join(f.candidate, bundle, 'package.json'), JSON.stringify({ name: packageName, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  write(join(f.candidate, profile, 'cordis.patch.yml'), JSON.stringify([
    { name: 'cordis:include', config: { path: './harness-bundle/presets/alpha-main/agent.cordis.yml' } },
  ]))
  write(join(f.candidate, bundle, 'cordis.patch.yml'), '[]\n')
  write(join(f.candidate, bundle, 'presets/alpha-main/agent.cordis.yml'), JSON.stringify([
    { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'alpha-main' } },
  ]))
  return { home, bundle }
}

test('固定变体的独立快照和离线介质使用登记前的提交，隔离后续草稿与兄弟变体', async t => {
  const f = fixture(t)
  const { home, bundle } = useCurrentHarnessFixture(f)
  command('git', ['add', '-A'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '冻结原生父 Harness'], f.business)
  const parentCommit = command('git', ['rev-parse', 'HEAD'], f.business).trim()
  const parentDigest = inspectAgentSnapshot(f.input).candidateSha256
  const variants = ['VAR-one', 'VAR-two', 'VAR-without-main']
  const harness = readFileSync(join(f.candidate, 'harness.yaml'), 'utf8')
  for (const variant of variants) {
    const target = join(f.candidate, 'variants', variant)
    const codeOnlyBinding = '\nmodel_bindings:\n  main: {provider: harness-code-only, model: workflow-v1, reasoningEffort: "off"}\n'
    write(join(target, 'harness.yaml'), harness + (variant === 'VAR-without-main' ? '' : codeOnlyBinding))
    cpSync(join(f.candidate, home), join(target, home), { recursive: true })
    write(join(target, home, 'AGENTS.md'), variant + '\n')
  }
  const first = join(f.candidate, 'variants', variants[0]), plugin = `${bundle}/plugins/demo`
  const pkg = { name: 'fixture-variant', version: '1.0.0' }, generated = `${plugin}/lib/client.js`
  write(join(first, plugin, 'package.json'), JSON.stringify({ ...pkg, scripts: { build: 'node build.mjs' },
    hep: { build: { inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/client.js'] } } }))
  write(join(first, plugin, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }))
  const build = `import {mkdirSync,writeFileSync} from 'node:fs'; mkdirSync('lib',{recursive:true}); writeFileSync('lib/client.js','export default "frozen"\\n')\n`
  write(join(first, plugin, 'build.mjs'), build)
  const model = `${plugin}/model.bin`
  write(join(first, model), 'fixture model bytes')
  const modelSha = sha256File(join(first, model))
  write(join(first, plugin, 'SHA256SUMS'), `${modelSha}  model.bin\n`)
  write(join(first, bundle, 'plugins/artifacts.json'), JSON.stringify({ schemaVersion: 1, groups: [
    { checksums: `${plugin}/SHA256SUMS`, files: ['model.bin'] },
  ] }))
  syncBusinessArtifacts(f.data, 'business:alpha/variants/VAR-one', 'publish')
  rmSync(join(first, model))
  command('git', ['add', 'agents/alpha/variants'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '固定两个变体'], f.business)
  const fixed = command('git', ['rev-parse', 'HEAD'], f.business).trim()
  for (const id of variants) {
    write(join(f.candidate, 'variants', id, 'variant.json'), JSON.stringify({
      schema_version: 1, id, agent_id: 'alpha', variant_name: id, compute_tier: 'low',
      source_commit: fixed, parent_commit: parentCommit,
    }))
  }
  command('git', ['add', 'agents/alpha/variants'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '登记两个变体'], f.business)
  const head = command('git', ['rev-parse', 'HEAD'], f.business).trim()
  const selector = `business:alpha/variants/VAR-one@${fixed}`
  const invalid = `business:alpha/variants/VAR-without-main@${fixed}`
  const unbound = { ...f.input, experimentId: invalid }
  const projectSeed = createDeploymentSeed(f.data, async () => assert.fail('低算力预检失败后不应投影普通模型'))
  const registration = join(f.candidate, 'variants/VAR-without-main/variant.json')
  const trackedRegistration = readFileSync(registration, 'utf8')
  write(registration, JSON.stringify({ ...JSON.parse(trackedRegistration), compute_tier: 'medium' }))
  try {
    assert.throws(() => previewAgentPackage(unbound), /低算力.*main/u)
    await assert.rejects(packAgent(unbound), /低算力.*main/u)
    await assert.rejects(projectSeed({ agent_id: f.id, experiment_id: invalid }, new AbortController().signal), /低算力.*main/u)
  } finally { write(registration, trackedRegistration) }
  await prepareSelectedBusinessBuilds(f.data, selector, {}, { offline: true })
  write(join(first, plugin, 'build.mjs'), build.replace('frozen', 'local draft'))
  assert.equal(inspectAgentSnapshot(f.input).candidateSha256, parentDigest)

  const media = join(f.root, '.tmp/work/operation-variant-media'), checkout = join(media, bundlePaths.business)
  cpSync(f.business, checkout, { recursive: true, filter: path => basename(path) !== '.git' })
  copyWorkspaceBusinessOutputs(checkout, f.data, head, f.business, media)
  packWorkspaceBusinessArtifacts(media, f.data, f.business)
  const manifest = { files: collectEntries(media), workspace: { repositories: [{ name: 'business' }] } }
  const installed = join(f.root, 'installed-data')
  write(join(installed, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: f.business }] }))
  restoreWorkspaceBusinessOutputs(installed, head, verifyWorkspaceBusinessOutputs(media, manifest), f.business)
  restoreWorkspaceBusinessArtifacts(f.business, installed, inspectWorkspaceBusinessArtifacts(media, manifest))
  write(join(installed, '.hep/state/artifacts/runtime-images/registry.json'), readFileSync(join(f.data, '.hep/state/artifacts/runtime-images/registry.json')))
  retainPlatformRuntimeArchive(installed, f.platformArchive, f.platformArchive.path, f.platformArchive.sha256)
  const input = { ...f.input, assetRoot: installed, experimentId: selector }
  const one = inspectAgentSnapshot(input)
  const two = inspectAgentSnapshot({ ...input, experimentId: `business:alpha/variants/VAR-two@${fixed}` })
  assert.equal(one.git.commit, fixed)
  assert.equal(one.source.source_path, 'agents/alpha/variants/VAR-one')
  assert.notEqual(one.candidateSha256, two.candidateSha256)
  assert.match(readFileSync(one.artifacts.get(generated).sourcePath, 'utf8'), /frozen/)
  assert.equal(sha256File(one.artifacts.get(model).sourcePath), modelSha)
  assert.equal(two.artifacts.size, 0)
  const standalone = join(f.root, 'variant-standalone')
  const packed = await packAgent(input)
  zipExtract(packed.archive, standalone)
  assert.equal(packed.manifest.source.variantId, 'VAR-one')
  assert.equal(packed.manifest.source.sourcePath, one.source.source_path)
  assert.equal(packed.manifest.source.commit, fixed)
  assert.equal(readFileSync(join(standalone, 'harness', home, 'AGENTS.md'), 'utf8'), 'VAR-one\n')
  assert.equal(existsSync(join(standalone, 'harness/variant.json')), false)
})

test('所选版本的独立媒体从已准备的业务构建取客户端，缺件与损坏缓存拒绝出包', async t => {
  const f = fixture(t), directory = 'dsh/managed/voice'
  const packages = { name: 'fixture-voice', version: '1.0.0' }
  write(join(f.candidate, directory, 'package.json'), JSON.stringify({ ...packages, scripts: { build: 'node build.mjs' },
    hep: { build: { inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/client.js'] } } }))
  write(join(f.candidate, directory, 'package-lock.json'), JSON.stringify({ ...packages, lockfileVersion: 3, packages: { '': packages } }))
  write(join(f.candidate, directory, 'build.mjs'), `import {mkdirSync, writeFileSync} from 'node:fs';
mkdirSync('lib', { recursive: true }); writeFileSync('lib/client.js', 'export default ' + JSON.stringify(process.env.HEP_BUSINESS_BUILD_COMMIT))
`)
  await assert.rejects(packAgent(f.input), /业务插件构建产物尚未准备/)
  const node = process.execPath, npm = preparedBuildNpm({ PATH: process.env.PATH })
  const trace = join(f.root, 'npm-trace'), npmCache = join(f.root, 'fixture-npm-cache')
  const registry = 'https://fixture-registry.invalid/', proxy = 'http://127.0.0.1:9'
  const blocked = ['HEP_PLATFORM_MODEL_API_KEY', 'HARNESS_GATEWAY_SHARED_TOKEN', 'DATABASE_URL', 'NODE_PATH', 'NODE_OPTIONS', 'npm_config_node_options']
  write(join(f.root, 'tools/npm'), `#!${node}
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const config = ['npm_config_cache', 'npm_config_offline', 'npm_config_registry', 'HTTPS_PROXY', 'HOME'];
const env = Object.fromEntries(config.map(key => [key, process.env[key]]));
const leaked = ${JSON.stringify(blocked)}.filter(key => Object.hasOwn(process.env, key));
const [command] = process.argv.slice(2);
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ command, env, leaked }) + '\\n');
process.exit(spawnSync(${JSON.stringify(npm)}, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);
`, 0o755)
  symlinkSync(node, join(f.root, 'tools/node'))
  const buildEnv = { ...Object.fromEntries(blocked.map(key => [key, 'fixture-platform-secret'])), npm_config_cache: npmCache,
    npm_config_offline: 'true', npm_config_registry: registry, HTTPS_PROXY: proxy }
  const previous = Object.fromEntries(Object.keys(buildEnv).map(key => [key, process.env[key]]))
  Object.assign(process.env, buildEnv)
  process.execPath = join(f.root, 'tools/node')
  try {
    await prepareSelectedBusinessBuilds(f.data, f.id)
    await prepareSelectedBusinessBuilds(f.data, f.id)
  } finally {
    process.execPath = node
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const [probe, ...npmCalls] = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(probe.command, '--version')
  assert.deepEqual(probe.leaked, [])
  assert.deepEqual(npmCalls.map(call => call.command), ['ci', 'run'])
  assert.deepEqual(npmCalls.map(call => call.leaked), [[], []])
  assert.equal(npmCalls[0].env.npm_config_cache, npmCache)
  assert.equal(npmCalls[0].env.npm_config_registry, registry)
  assert.equal(npmCalls[0].env.npm_config_offline, 'true')
  assert.equal(npmCalls[0].env.HTTPS_PROXY, proxy)
  assert.deepEqual(npmCalls[1].env, { npm_config_offline: 'true', HOME: npmCalls[0].env.HOME })
  assert.notEqual(npmCalls[1].env.HOME, process.env.HOME)
  const output = `${directory}/lib/client.js`
  const stale = 'import "fixture-unlocked-dependency"'
  write(join(f.candidate, output), stale)
  const prepared = inspectAgentSnapshot(f.input)
  const { archive, manifest } = await packAgent(f.input), extracted = join(f.root, 'prebuilt-standalone')
  zipExtract(archive, extracted)
  assert.equal(harnessDigest(join(extracted, 'harness')), manifest.source.harnessSha256)
  assert.equal(readFileSync(join(extracted, 'harness', output), 'utf8'), 'export default ' + JSON.stringify(command('git', ['rev-parse', 'HEAD'], f.business)))
  assert.equal(readFileSync(join(f.candidate, output), 'utf8'), stale)
  const source = prepared.artifacts.get(output).sourcePath
  const receiptPath = join(dirname(source), '../../receipt.json'), receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
  assert.deepEqual([receipt.node, receipt.platform, receipt.arch], [process.version, process.platform, process.arch])
  write(receiptPath, JSON.stringify({ ...receipt, node: 'v1.0.0' }))
  await assert.rejects(packAgent(f.input), /业务插件构建缓存清单不完整/)
  write(receiptPath, JSON.stringify(receipt))
  write(source, 'fixture corruption')
  await assert.rejects(packAgent(f.input), /业务插件构建缓存校验失败/)
})

test('业务制品组按相同内容锁发布、恢复工作区和装入独立 ZIP', async t => {
  const f = fixture(t), assets = 'dsh/managed/voice/assets'
  const group = [['runtime.wasm', Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])], ['model.data', Buffer.from('fixture model')]]
  const files = group.map(([name, bytes]) => {
    const path = join(f.candidate, assets, name)
    write(path, bytes)
    return { name, path, bytes, sha256: sha256File(path) }
  })
  const checksums = 'dsh/managed/voice/SHA256SUMS'
  const lockedChecksums = files.map(file => `${file.sha256}  ${file.name}\n`).join('')
  write(join(f.candidate, checksums), lockedChecksums)
  const declaration = join(f.candidate, 'dsh/managed/artifacts.json')
  const declare = directory => write(declaration, JSON.stringify({ schemaVersion: 1, groups: [{ checksums, directory, files: files.map(file => file.name) }] }))
  for (const directory of ['dsh/workspace', 'dsh/managed/../workspace', '/dsh/managed/voice', null]) {
    declare(directory)
    assert.throws(() => syncBusinessArtifacts(f.data, f.id, 'publish'), /业务制品必须位于 dsh\/managed|路径必须是工作区内的 POSIX 相对路径|业务制品组目录/)
  }
  declare(assets)
  const digest = agentCandidateDigest(f.candidate)
  rmSync(files[1].path)
  assert.throws(() => syncBusinessArtifacts(f.data, f.id, 'publish'), /制品缺失/)
  assert.equal(existsSync(join(f.data, '.hep/state/artifacts/business-assets', files[0].sha256)), false)

  write(files[1].path, files[1].bytes)
  const published = syncBusinessArtifacts(f.data, f.id, 'publish')
  assert.equal(published.length, 2)
  files.forEach(file => rmSync(file.path))
  const snapshot = inspectAgentSnapshot(f.input)
  assert.equal(snapshot.candidateSha256, digest)
  write(join(f.candidate, checksums), lockedChecksums.replace('  model.data', ' *model.data'))
  assert.throws(() => copyAgentSnapshot(snapshot, join(f.root, 'changed-lock')), /业务制品摘要不符.*SHA256SUMS/)
  write(join(f.candidate, checksums), lockedChecksums)
  const result = await packAgent(f.input), extracted = join(f.root, 'artifact-package')
  zipExtract(result.archive, extracted)
  assert.equal(harnessDigest(join(extracted, 'harness')), result.manifest.source.harnessSha256)
  const record = exportRecord(f, result)
  for (const file of files) {
    const originalPath = `${assets}/${file.name}`
    assert.equal(sha256File(join(extracted, 'harness', originalPath)), file.sha256)
    assert.ok(record.sourceFiles.some(entry => entry.sourcePath === originalPath && entry.sha256 === file.sha256))
    assert.equal(existsSync(file.path), false)
  }
  rmSync(published[1].target)
  write(published[1].target, 'corrupt')
  assert.throws(() => syncBusinessArtifacts(f.data, f.id, 'prepare'), /制品摘要不符/)
  assert.equal(existsSync(files[0].path), false)
  await assert.rejects(packAgent(f.input), /制品摘要不符/)
  rmSync(published[1].target)
  write(published[1].target, files[1].bytes)
  syncBusinessArtifacts(f.data, f.id, 'prepare')
  syncBusinessArtifacts(f.data, f.id, 'prepare')
  for (const file of files) assert.equal(sha256File(file.path), file.sha256)
  assert.equal(agentCandidateDigest(f.candidate), digest)
})

test('独立包 CLI 的业务默认模型读取可由原生 Node 直接装载', t => {
  const f = fixture(t)
  assert.equal(readBusinessDefault(f.root).default, null)
  assert.equal(new BusinessDefaultError('busy', 'fixture').code, 'busy')
})

test('原生 DSH peer 由目标 Runtime 提供，不依赖打包主机安装目录', t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/managed/native-plugin/package.json'), JSON.stringify({
    name: 'native-plugin', peerDependencies: { '@deepseek-ai/cordis': '*', '@deepseek-ai/schemastery': '*', react: '*' },
    dsh: { client: { platform: 'web' } },
  }))
  assert.deepEqual(inspectAgentSnapshot(f.input).dependencies, [])
})

test('单 Agent 快照读取实际未提交字节、保留来源身份，排除其他 Agent 和运行态', t => {
  const f = fixture(t)
  const source = inspectAgentSnapshot(f.input)
  assert.equal(source.git.dirty, true)
  assert.equal(source.source.preset_id, 'alpha-main')
  assert.equal(source.candidateSha256, agentCandidateDigest(f.candidate))
  assert.equal(source.candidateSha256, candidateDigest(f.candidate))
  assert.ok(source.files.some(file => file.path === 'assets/workspace/AGENTS.md'))
  assert.ok(source.omitted.includes('dsh/workspace/.env'))
  assert.equal(source.files.some(file => /private|RuntimeHOME|\.env$/.test(file.path)), false)
  const staging = join(f.root, 'staging')
  copyAgentSnapshot(source, staging)
  assert.equal(readFileSync(join(staging, 'assets/workspace/AGENTS.md'), 'utf8'), '# 当前已保存且未提交的业务规则\n')
  const seed = agentSeed(source, { environment: { TEST_MODEL_KEY: 'replacement-fixture-value' } })
  assert.equal(seed.environment.TEST_MODEL_KEY, 'replacement-fixture-value')
  assert.deepEqual(seed.mcp, { servers: [], groups: [] })
  assert.deepEqual(agentSeed(source, { mcp: { servers: [{ id: 'fixture' }], sharedToken: 'fixture-token' } }).mcp,
    { servers: [{ id: 'fixture' }], groups: [], sharedToken: 'fixture-token' })
  assert.equal(existsSync(join(staging, 'assets/workspace/.env')), false)
})

test('独立包与运行更新共用不可变快照，复制过程中变化不能改写摘要', t => {
  const f = fixture(t)
  const source = inspectAgentSnapshot(f.input)
  const before = JSON.stringify(source)
  let count = 0
  const signal = { throwIfAborted() {
    if (++count !== 2) return
    for (const { sourcePath } of source.files.slice(0, 2)) write(join(f.candidate, sourcePath), 'new')
  } }
  assert.throws(() => copyNativeHarness(source, join(f.root, 'mixed'), signal), /文件内容变化/)
  assert.equal(JSON.stringify(source), before)
})

test('独立包拒绝复制期间新增文件或暂存副本被替换', t => {
  const f = fixture(t)
  const source = inspectAgentSnapshot(f.input)
  const target = join(f.root, 'staging')
  let count = 0
  assert.throws(() => copyAgentSnapshot(source, target, { throwIfAborted() {
    if (++count === 2) write(join(target, source.files[0].path), 'changed')
  } }), /暂存文件/)
  write(join(f.candidate, 'new.txt'), 'new')
  assert.throws(() => copyAgentSnapshot(source, target), /快照变化/)
})

test('Web 独立包单独判断角色投影支持范围', () => {
  assert.doesNotThrow(() => assertStandaloneVersionSupported({ profile: 'web' }))
  for (const harness_runtime of [{ model_bindings: { primary: 'llm' } }, { role_instructions: { main: 'hello' } }]) {
    assert.throws(() => assertStandaloneVersionSupported({ profile: 'web', harness_runtime }), /需要原生 dsh-home Profile/)
    assert.doesNotThrow(() => assertStandaloneVersionSupported({ profile: 'web', harness_schema_version: '3.0', harness_runtime }))
    assert.doesNotThrow(() => assertStandaloneVersionSupported({ profile: 'sdk', harness_runtime }))
  }
})

test('仅配置模型的独立包生成可初始化的空 MCP 配置，不要求调用方补齐可选字段', async t => {
  const f = fixture(t)
  const modelPatch = [{ name: '本地验收模型' }]
  write(join(f.candidate, 'dsh/workspace/deployment.env.example'), '# 通知服务\nBUSINESS_NATS_URL=nats://notifications.test:4222\n')
  const result = await packAgent({ ...f.input, seed: { modelPatch } })
  const extracted = join(f.root, 'model-only')
  zipExtract(result.archive, extracted)
  const json = readFileSync(join(extracted, 'config/seed/standalone.json'), 'utf8')
  const seed = JSON.parse(json)
  assert.equal(json, JSON.stringify(seed, null, 2) + '\n')
  assert.ok(json.includes('本地验收模型'))
  assert.equal(/\\u[0-9a-f]{4}/i.test(json), false)
  const environment = readFileSync(join(extracted, 'config/deployment.env'), 'utf8')
  assert.match(environment, /# 通知服务\n/)
  assert.equal(parseEnv(environment).BUSINESS_NATS_URL, 'nats://notifications.test:4222')
  const config = validateStandaloneConfig(seed)
  assert.deepEqual(config.modelPatch, modelPatch)
  assert.deepEqual(config.mcp.servers, [])
  assert.deepEqual(config.mcp.groups, [])
})

test('独立包命令行默认及 --seed-file 均绑定声明的分组，保留显式的目标地址', t => {
  const f = fixture(t)
  const managed = join(f.candidate, 'dsh/managed/web-profile.seed.patch.yml')
  const source = '- id: mcp-session-manager\n  config:\n    servers:\n      - { id: local, url: /mcp/groups/local/v2 }\n      - { id: inherited, url: /mcp/groups/inherited/v2 }\n      - { id: history, url: "https://legacy.invalid/hep/mcp/groups/history/v2" }\n'
  write(managed, source)
  write(join(f.data, 'config/sites.json'), '{"platform":"/current/"}')
  write(join(f.data, '.hep/state/platform-service/state.json'), JSON.stringify({
    phase: 'running', pid: process.pid, birth: processBirth(process.pid), dataRoot: f.data, programRoot: f.program,
    publicUrl: 'https://publish.invalid:18400/current/',
  }))
  const userUrl = 'https://configured.invalid/mcp/groups/local/v2'
  const declaredUrl = id => `https://publish.invalid:18400/current/mcp/groups/${id}/v2`
  const seedFile = join(f.root, 'explicit-seed.json'), pnpm = join(f.root, 'tools/pnpm')
  write(seedFile, JSON.stringify({ mcp: { servers: [{ id: 'local', url: userUrl }, { id: 'explicit', url: '/mcp/groups/explicit/v2' }] } }))
  write(pnpm, '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho 11.28.5\n', 0o755)
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml'), readFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/.pnpm/lock.yaml')))
  write(join(f.program, 'packages/tooling/hep-deploy/build/platform-bundles.mts'), 'export {}')
  const cases = [
    [[], { local: declaredUrl('local'), inherited: declaredUrl('inherited'), history: declaredUrl('history') }],
    [['--seed-file', seedFile], { local: userUrl, explicit: declaredUrl('explicit'), inherited: declaredUrl('inherited') }],
  ]
  for (const [index, [options, expected]] of cases.entries()) {
    const result = spawnSync(process.execPath, [new URL('../cli.mts', import.meta.url).pathname,
      'agent-pack', '--program-root', f.program, '--data-root', f.data, '--arch', 'amd64', '--mode', 'offline',
      '--agent-id', 'alpha', '--source', f.id, '--resources-dir', f.resources, '--out', f.out, ...options], {
      encoding: 'utf8', env: { ...process.env, HEP_NODE: process.execPath, HEP_PNPM: pnpm, HEP_OFFLINE: '1' },
    })
    assert.equal(result.status, 0, result.stderr)
    const extracted = join(f.root, `platform-group-pack-${index}`)
    zipExtract(JSON.parse(result.stdout).archive, extracted)
    const mcp = JSON.parse(readFileSync(join(extracted, 'config/seed/standalone.json'), 'utf8')).mcp
    assert.deepEqual(Object.fromEntries(mcp.servers.map(server => [server.id, server.url])), expected)
    assert.equal(readFileSync(join(extracted, 'harness/dsh/managed/web-profile.seed.patch.yml'), 'utf8'), source)
  }
})

test('独立包 CLI 离线缺少 Runtime 时不构建、不联网且不留下半包', t => {
  const f = fixture(t), pnpm = join(f.root, 'tools/pnpm'), trace = f.trace
  rmSync(f.platformArchive.path)
  write(pnpm, '#!/bin/sh\necho "unexpected-pnpm" >&2\nexit 90\n', 0o755)
  write(join(f.root, 'audit-bin/docker'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2))+'\\n');process.exit(91)\n`, 0o755)
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml'), readFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/.pnpm/lock.yaml')))
  write(join(f.program, 'packages/tooling/hep-deploy/build/platform-bundles.mts'), 'throw Error("unexpected-platform-build")')
  const result = spawnSync(process.execPath, [new URL('../cli.mts', import.meta.url).pathname,
    'agent-pack', '--program-root', f.program, '--data-root', f.data, '--mode', 'offline',
    '--agent-id', 'alpha', '--source', f.id, '--resources-dir', f.resources, '--out', f.out], {
    encoding: 'utf8', env: { ...process.env, HEP_NODE: process.execPath, HEP_PNPM: pnpm, HEP_OFFLINE: '0' },
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /原始文件/)
  assert.doesNotMatch(result.stderr, /unexpected-pnpm|unexpected-platform-build/)
  assert.equal(existsSync(trace), false)
  assert.equal(existsSync(join(f.resources, 'resources.json')), true)
  assert.equal(existsSync(join(f.out, 'manifest.json')), false)
  assert.equal(existsSync(f.out) && readdirSync(f.out).some(name => name.endsWith('.partial')), false)
})

test('独立包复用平台原始归档，导出过程无需 Docker save', async t => {
  const f = fixture(t)
  const archive = join(f.resources, 'images/dsh-runtime.tar')
  rmSync(archive)
  const input = { ...f.input, mode: 'offline' }
  const preview = previewAgentPackage(input)
  assert.equal(preview.image.localAvailable, true)
  assert.equal(preview.image.archiveAvailable, true)
  const result = await packAgent(input)
  assert.equal(result.manifest.image.id, preview.image.id)
  assert.equal(result.manifest.image.archiveSha256, f.platformArchive.sha256)
  const extracted = join(f.root, 'reused-platform-archive')
  zipExtract(result.archive, extracted)
  assert.equal(sha256File(join(extracted, result.manifest.image.archive)), f.platformArchive.sha256)
  assert.equal(existsSync(join(f.out, '.staging')), false)
  assert.ok(!readdirSync(join(f.input.assetRoot, '.tmp/work')).some(name => name.startsWith('operation-agent-pack-')))
  assert.equal(existsSync(archive), false)
  const calls = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(!calls.some(args => ['save', 'pull', 'build'].includes(args[0])))
})

test('普通独立出包继承已安装的插件原件及选装范围', async t => {
  const f = fixture(t), platform = join(f.root, 'installed-plugin-source')
  useCurrentHarnessFixture(f)
  const bytes = Buffer.from('fixture runtime plugin bytes\n'), sha256 = sha256Text(bytes)
  const name = '@hep-business/fixture', plugin = { name, domain: 'business', version: '1.0.0', sha256, bytes: bytes.length, commit: 'a'.repeat(40) }
  const empty = { roots: [], packages: [] }, business = { roots: [name], packages: [name] }
  const pluginMedia = { schemaVersion: 1, indexSha256: 'c'.repeat(64), packages: [plugin],
    consumers: { platform: empty, management: empty, 'business:alpha': business } }
  write(join(platform, bundlePaths.offline, pluginArchiveName(sha256)), bytes)
  retainPluginReleaseMedia(platform, f.data, pluginMedia)
  write(workspaceLocalPath(f.program, 'installation.json'), JSON.stringify({ pluginMedia }))
  const result = await packAgent({ ...f.input, mode: 'offline' })
  const embedded = await verifyPluginReleaseArchive(result.archive, pluginMedia, 'alpha')
  assert.deepEqual(embedded.consumers, { 'business:alpha': business })
  assert.equal(result.manifest.image.archiveSha256, f.platformArchive.sha256)
})

test('拒绝非平台默认归档和带历史用途标签的归档', async t => {
  const f = fixture(t)
  const managed = fixture(t, 'amd64', 'business:alpha', { role: 'managed' })
  await assert.rejects(packAgent({ ...f.input, mode: 'offline', imageArchive: managed.platformArchive.path }), /原始文件/)
  assert.equal(existsSync(f.out), false)
  await assert.rejects(packAgent({ ...managed.input, mode: 'offline' }), /共享标准 Runtime.*历史用途标签/)
  assert.equal(existsSync(managed.out), false)
})

test('独立包拒绝相同镜像的不同归档字节', async t => {
  const f = fixture(t), archive = join(f.root, 'same-image-different-tar.tar')
  write(archive, Buffer.concat([readFileSync(f.platformArchive.path), Buffer.alloc(512)]))
  await assert.rejects(packAgent({ ...f.input, mode: 'offline', imageArchive: archive }), /原始文件.*SHA-256/)
  assert.equal(existsSync(f.trace), false)
})

test('控制仓指定证据目录后，独立包导出记录不回写数据仓', async t => {
  const f = fixture(t), evidenceDir = join(f.root, 'release/evidence')
  const result = await packAgent({ ...f.input, evidenceDir })
  assert.equal(existsSync(join(evidenceDir, result.manifest.package.name + '.export.json')), true)
  assert.equal(existsSync(join(f.input.assetRoot, '.hep/state/artifacts/agent-deployments', result.manifest.package.name + '.export.json')), false)
})

test('出包保留原生模型及环境表达式，显式投影覆盖对应配置', t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/managed/alpha.patch.yml'), '- id: llm-pi-ai\n  config:\n    providers:\n      local:\n        baseURL: !!js process.env.MODEL_URL\n- id: agent-default-model\n  config: {provider: local, model: qwen}\n')
  const source = inspectAgentSnapshot(f.input)
  const seed = agentSeed(source)
  assert.deepEqual(seed.modelPatch[0].config.providers.local.baseURL, { __dshExpression: 'process.env.MODEL_URL' })
  assert.equal(seed.modelPatch[1].config.model, 'qwen')
  const replacement = { id: 'llm-pi-ai', config: { providers: {} } }
  assert.deepEqual(agentSeed(source, { modelPatch: [replacement], defaultModel: { provider: 'other', model: 'new' } }).modelPatch,
    [replacement, { id: 'agent-default-model', config: { provider: 'other', model: 'new' } }])
})

test('命令行独立包种子只保留原生和显式业务凭据，跳过未选的平台启动注入', async t => {
  const f = fixture(t), harness = join(f.candidate, 'harness.yaml')
  const managed = 'XIAOMI_TOKEN_PLAN_CN_API_KEY', marker = 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF'
  const nativeRef = 'LOCAL_LLM_API_KEY', explicitRef = 'DEEPSEEK_API_KEY'
  const selected = { provider: 'local-qwen', model: 'fixture-model' }
  write(harness, readFileSync(harness, 'utf8').replace('[TEST_MODEL_KEY]',
    JSON.stringify(['TEST_MODEL_KEY', managed, marker, nativeRef, explicitRef])))
  const previous = process.env
  process.env = { ...previous, HEP_LLM_API_KEY_PROVIDER: 'xiaomi-token-plan-cn',
    [managed]: 'platform-only-fixture', [marker]: managed, [nativeRef]: 'native-fixture' }
  t.after(() => { process.env = previous })

  const result = await packAgent({ ...f.input, seed: { defaultModel: selected, environment: { [explicitRef]: 'explicit-business-fixture' } } })
  const extracted = join(f.root, 'credential-ownership')
  zipExtract(result.archive, extracted)
  const env = JSON.parse(readFileSync(join(extracted, 'config/seed/environment.llm-api-key'), 'utf8'))
  assert.deepEqual(env, { TEST_MODEL_KEY: 'synthetic-fixture-value', [nativeRef]: 'native-fixture', [explicitRef]: 'explicit-business-fixture' })
  const seed = JSON.parse(readFileSync(join(extracted, 'config/seed/standalone.json'), 'utf8'))
  assert.deepEqual(seed.defaultModel, selected)
  assert.equal(process.env[managed], 'platform-only-fixture')
  assert.equal(agentSeed(inspectAgentSnapshot(f.input), { environment: { [managed]: 'business-authorized-fixture' } }).environment[managed],
    'business-authorized-fixture')
})

test('未承接的迁移运行声明在独立包预览和打包前明确拒绝，不能静默改变行为', async t => {
  const f = fixture(t), harness = join(f.candidate, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8') + '\nrole_instructions:\n  alpha-main: dsh/workspace/AGENTS.md\n')
  assert.throws(() => previewAgentPackage(f.input), /需要原生 dsh-home Profile/)
  await assert.rejects(packAgent(f.input), /需要原生 dsh-home Profile/)
  assert.equal(existsSync(join(f.out, 'manifest.json')), false)
})

test('独立包冻结选定的原生 Profile、Bundle、项目和配置种子', async t => {
  const f = fixture(t)
  const profile = 'dsh/profiles/web', bundle = `${profile}/harness-bundle`
  const name = '@hep-business/alpha'
  rmSync(join(f.candidate, 'dsh'), { recursive: true })
  const provider = process.env.HARNESS_BUSINESS_AGENTS_ROOT
    ?? fileURLToPath(new URL('../../../../../manager-workspace/business-agents/', import.meta.url))
  write(join(f.business, nativeHarnessContractPath), readFileSync(join(provider, nativeHarnessContractPath)))
  write(join(f.candidate, 'harness.yaml'), `schema_version: '2.0'
agent: {id: alpha, name: 测试助手}
loadable_assets: {home: dsh, profile: web, preset_id: alpha-main, guard: guard.mjs}
project_workspace: {path: project}
`)
  write(join(f.candidate, 'dsh/AGENTS.md'), '# 独立测试助手\n')
  write(join(f.candidate, 'dsh/skills/read/SKILL.md'), '# 本地资料查询\n')
  write(join(f.candidate, 'dsh/profiles/sdk/unused.md'), '# 另一个 Profile\n')
  write(join(f.candidate, 'deployment.env.example'), 'EXAMPLE_ENDPOINT=http://127.0.0.1:18087\n')
  write(join(f.candidate, 'project/note.md'), '# 本地资料\n')
  write(join(f.candidate, profile, 'package.json'), JSON.stringify({ dependencies: { [name]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } } }))
  write(join(f.candidate, bundle, 'package.json'), JSON.stringify({ name, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  write(join(f.candidate, profile, 'cordis.patch.yml'), '- id: mcp-session-manager\n  config:\n    servers: [{id: fixture, url: http://127.0.0.1:18087/mcp}]\n')
  write(join(f.candidate, bundle, 'cordis.patch.yml'), '- id: agent-default-model\n  config: {provider: fixture, model: example}\n')
  write(join(f.candidate, bundle, 'presets/alpha-main/agent.cordis.yml'), '[]\n')
  write(join(f.candidate, bundle, 'plugins/guard.mjs'), 'export const fixture = true\n')

  const result = await packAgent(f.input)
  const extracted = join(f.root, 'native-web')
  zipExtract(result.archive, extracted)
  assert.equal(result.manifest.source.paths.profileManifest, `harness/${profile}/package.json`)
  assert.equal(result.manifest.source.paths.preset, `harness/${bundle}/presets/alpha-main/agent.cordis.yml`)
  assert.equal(result.manifest.source.paths.workspace, 'harness/project')
  for (const file of ['dsh/AGENTS.md', 'dsh/skills/read/SKILL.md', `${bundle}/plugins/guard.mjs`, 'project/note.md']) {
    assert.deepEqual(readFileSync(join(extracted, 'harness', file)), readFileSync(join(f.candidate, file)))
  }
  assert.equal(existsSync(join(extracted, 'harness/dsh/profiles/sdk')), false)
  const deployed = parseEnv(readFileSync(join(extracted, 'config/deployment.env'), 'utf8'))
  assert.equal(deployed.EXAMPLE_ENDPOINT, 'http://127.0.0.1:18087')
  const seed = JSON.parse(readFileSync(join(extracted, 'config/seed/standalone.json'), 'utf8'))
  assert.equal(seed.mcp.servers[0].url, 'http://127.0.0.1:18087/mcp')
  assert.deepEqual(seed.modelPatch[0].config, { provider: 'fixture', model: 'example' })
  const runtime = exportedCompose(extracted).services.dsh
  assert.ok(runtime.volumes.some(mount => mount.target === `/var/lib/dsh/${bundle.slice('dsh/'.length)}` && mount.read_only))
  assert.ok(runtime.volumes.some(mount => mount.target === '/var/lib/dsh/skills' && mount.read_only))
  assert.ok(!runtime.volumes.some(mount => mount.target === '/work/harness/workspace'))
  assert.ok(runtime.volumes.some(mount => mount.target === '/work/project' && !mount.read_only))
})

test('原生 Web 独立 ZIP 保留角色模型、指令和实际装配文件', async t => {
  const f = fixture(t), profile = 'dsh-home/profiles/web', bundle = `${profile}/harness-bundle`
  const plugin = `${bundle}/plugins/widget`, name = '@hep-business/alpha'
  const provider = process.env.HARNESS_BUSINESS_AGENTS_ROOT
    ?? fileURLToPath(new URL('../../../../../manager-workspace/business-agents/', import.meta.url))
  rmSync(join(f.candidate, 'dsh'), { recursive: true })
  write(join(f.business, currentHarnessContractPath), readFileSync(join(provider, currentHarnessContractPath)))
  const model_bindings = { main: { provider: 'fixture', model: 'main-model' },
    presets: { reviewer: { provider: 'fixture', model: 'review-model' } } }
  write(join(f.candidate, 'harness.yaml'), JSON.stringify({ schema_version: '3.0', agent: { id: 'alpha' },
    loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'alpha-main' },
    model_bindings, role_instructions: { reviewer: 'dsh-home/AGENTS.md' } }))
  write(join(f.candidate, 'dsh-home/AGENTS.md'), '# 测试助手\n')
  write(join(f.candidate, profile, 'package.json'), JSON.stringify({ dependencies: { [name]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } } }))
  write(join(f.candidate, bundle, 'package.json'), JSON.stringify({ name, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  write(join(f.candidate, profile, 'cordis.patch.yml'), JSON.stringify(['alpha-main', 'reviewer'].map(id => ({
    name: 'cordis:include', config: { path: './harness-bundle/presets/' + id + '/agent.cordis.yml' },
  }))))
  const modulePath = file => '/var/lib/dsh/' + plugin.slice('dsh-home/'.length) + '/' + file
  write(join(f.candidate, bundle, 'cordis.patch.yml'), JSON.stringify([{ name: modulePath('lib/patch.mts'),
    config: { source: modulePath('data/source.json'), defaults: 'file://' + modulePath('settings/default.json') } },
  { name: 'named-bundle' }, { name: 'inactive-bundle', disabled: true }]))
  for (const id of ['alpha-main', 'reviewer']) write(join(f.candidate, bundle, 'presets', id, 'agent.cordis.yml'), JSON.stringify([{
    name: '@deepseek-ai/dsh-agent-preset', config: { id },
  }]))
  write(join(f.candidate, plugin, 'package.json'), JSON.stringify({ name: 'widget', type: 'module',
    files: ['lib/index.mjs', 'data/*'], exports: { '.': './lib/index.mjs', './client': './lib/client.mjs' } }))
  const legacyPlugin = `${bundle}/plugins/overview`
  write(join(f.candidate, legacyPlugin, 'package.json'), JSON.stringify({ name: 'overview', type: 'module',
    exports: './index.mjs', scripts: { test: 'node --test test-standalone.mjs runtime-example.mjs' } }))
  const wheel = `${bundle}/plugins/attachment-reader/vendor/xlrd-2.0.1-py2.py3-none-any.whl`
  const linkedBundle = `${bundle}/plugins/linked-bundle`, namedBundle = `${bundle}/plugins/named-bundle`
  const inactiveBundle = `${bundle}/plugins/inactive-bundle`
  const manifestFor = name => JSON.stringify({ name, type: 'module', files: ['lib', 'assets'],
    exports: './lib/index.mjs', dsh: { bundle: { patch: './cordis.patch.yml' } } })
  const retained = { [`${plugin}/lib/index.mjs`]: "export { value } from './internal.mjs'\n",
    [`${plugin}/lib/internal.mjs`]: "export { value } from './value.mjs'\n",
    [`${plugin}/lib/value.mjs`]: 'export const value = 42\n', [`${plugin}/lib/client.mjs`]: 'export {}\n',
    [`${plugin}/lib/patch.mts`]: "import '../../linked-bundle/lib/index.mjs'\nexport const version: number = 1\n",
    [`${plugin}/data/source.json`]: '{}\n',
    [`${plugin}/settings/default.json`]: '{}\n',
    [`${plugin}/data/table/seed.json`]: '[]\n', [wheel]: 'fixture wheel bytes',
    [`${linkedBundle}/package.json`]: manifestFor('linked-bundle'), [`${linkedBundle}/cordis.patch.yml`]: '[]\n',
    [`${linkedBundle}/lib/index.mjs`]: 'export {}\n', [`${linkedBundle}/assets/default.json`]: '{}\n',
    [`${namedBundle}/package.json`]: manifestFor('named-bundle'), [`${namedBundle}/cordis.patch.yml`]: '[]\n',
    [`${namedBundle}/lib/index.mjs`]: 'export {}\n',
    [`${legacyPlugin}/index.mjs`]: "export { version } from './runtime-example.mjs'\n",
    [`${legacyPlugin}/runtime-example.mjs`]: 'export const version = 1\n' }
  const omitted = { [`${plugin}/test/index.test.mjs`]: 'export {}\n', [`${plugin}/docs/development.md`]: '研发资产\n',
    [`${plugin}/test/package-lock.json`]: '{}\n', [`${legacyPlugin}/test-standalone.mjs`]: 'export {}\n',
    [`${inactiveBundle}/package.json`]: manifestFor('inactive-bundle'), [`${inactiveBundle}/cordis.patch.yml`]: '[]\n',
    [`${inactiveBundle}/lib/index.mjs`]: 'export {}\n' }
  for (const [path, bytes] of Object.entries(retained)) write(join(f.candidate, path), bytes)
  for (const [path, bytes] of Object.entries(omitted)) write(join(f.candidate, path), bytes)
  const patch = join(f.candidate, plugin, 'lib/patch.mts')
  const sums = `${plugin}/lib/SHA256SUMS`
  write(join(f.candidate, sums), `${sha256File(patch)}  patch.mts\n`)
  write(join(f.candidate, bundle, 'plugins/artifacts.json'), JSON.stringify({ schemaVersion: 1, groups: [{ checksums: sums, files: ['patch.mts'] }] }))
  syncBusinessArtifacts(f.data, f.input.experimentId, 'publish')
  write(join(f.candidate, 'dsh/archived-role.md'), '过时角色')
  assert.throws(() => previewAgentPackage(f.input), /包含旧装载目录：dsh/)
  rmSync(join(f.candidate, 'dsh'), { recursive: true })
  rmSync(patch)
  command('git', ['add', '.'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '固定原生装配及制品摘要'], f.business)
  const fixed = command('git', ['rev-parse', 'HEAD'], f.business).trim()
  const input = { ...f.input, experimentId: `${f.input.experimentId}@${fixed}` }
  const preview = previewAgentPackage(input)
  const packed = await packAgent({ ...input, expectedCandidateSha256: preview.candidateSha256 })
  const extracted = join(f.root, 'projected-native')
  zipExtract(packed.archive, extracted)
  for (const [path, bytes] of Object.entries(retained)) assert.equal(readFileSync(join(extracted, 'harness', path), 'utf8'), bytes)
  for (const path of Object.keys(omitted)) {
    assert.ok(preview.omitted.includes(path), path)
    assert.equal(existsSync(join(extracted, 'harness', path)), false, path)
    assert.ok(existsSync(join(f.candidate, path)), path)
  }
  assert.equal(packed.manifest.source.commit, fixed)
  assert.equal(packed.manifest.source.candidateSha256, preview.candidateSha256)
  assert.equal(existsSync(patch), false)
  const harness = join(extracted, 'harness')
  const runtime = parseHarnessRuntime(readFileSync(join(harness, 'harness.yaml'), 'utf8'))
  assert.deepEqual(runtime.model_bindings, model_bindings)
  const projection = join(f.root, 'web-role-presets')
  projectHarnessPresets(harness, projection, runtime, '/opt/standalone/runtime/model-binding-runtime.js')
  const main = readFileSync(join(projection, 'alpha-main/agent.cordis.yml'), 'utf8')
  const reviewer = readFileSync(join(projection, 'reviewer/agent.cordis.yml'), 'utf8')
  assert.match(main, /model: main-model/)
  assert.match(reviewer, /model: review-model/)
  assert.match(reviewer, /roleFile: \/opt\/harness-candidate\/dsh-home\/AGENTS\.md/)
  assert.match(reviewer, /name: file:\/\/\/opt\/standalone\/runtime\/model-binding-runtime\.js/)
})

test('资源清单缺少镜像 ID 时使用已核验归档中的实际身份', async t => {
  const f = fixture(t), path = join(f.resources, 'resources.json')
  const resource = JSON.parse(readFileSync(path, 'utf8'))
  const id = resource.image.id
  delete resource.image.id
  write(path, JSON.stringify(resource))
  const preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  const packed = await packAgent(f.input)
  assert.equal(packed.manifest.image.id, id)
})

test('单 Agent 出包隔离其他依赖，保留校验回执且凭据不进入 manifest 或普通预览', async t => {
  const f = fixture(t), messages = []
  const harness = join(f.candidate, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8') + '\nproject_workspace: {path: project}\n')
  write(join(f.candidate, 'project/任务模板.md'), '冻结的任务工作区种子')
  write(join(f.business, 'manifest.yaml'), `agents:
- {agent_id: alpha, path: agents/alpha, status: active}
- {agent_id: retired, path: agents/retired, status: inactive}
- {agent_id: other, path: agents/other, status: active}
`)
  for (const id of ['retired', 'other']) {
    write(join(f.business, 'agents', id, 'harness.yaml'), `agent: {id: ${id}}\n`)
    write(join(f.business, 'agents', id, 'dsh/managed/package.json'), JSON.stringify({ dependencies: { 'fixture-missing-dependency': '1.0.0' } }))
  }
  const preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  assert.equal(JSON.stringify(preview).includes('synthetic-fixture-value'), false)
  const result = await packAgent({ ...f.input, expectedCandidateSha256: preview.candidateSha256,
    seed: { environment: { TEST_MODEL_KEY: 'private-package-fixture' }, mcp: { servers: [], groups: [], sharedToken: 'mcp-fixture-token' } } }, { onProgress: value => messages.push(value.stage) })
  assert.match(result.archive, /\.zip$/)
  assert.deepEqual([...readFileSync(result.archive).subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  assert.equal(result.sha256, sha256File(result.archive))
  assert.equal(result.manifest.kind, 'standalone-agent')
  assert.equal(result.manifest.source.dirty, true)
  assert.equal(result.manifest.source.paths.preset, 'harness/dsh/presets/alpha-main/agent.cordis.yml')
  assert.equal(JSON.stringify(result.manifest).includes('private-package-fixture'), false)
  assert.equal(JSON.stringify(result.manifest).includes('mcp-fixture-token'), false)
  assert.ok(messages.includes('completed'))
  assert.ok(messages.indexOf('cleanup') < messages.indexOf('completed'))
  assert.equal(existsSync(join(f.out, '.staging')), false)
  assert.ok(!readdirSync(join(f.input.assetRoot, '.tmp/work')).some(name => name.startsWith('operation-agent-pack-')))
  const extracted = join(f.root, 'extracted')
  zipExtract(result.archive, extracted)
  assert.equal(readFileSync(join(extracted, 'harness/dsh/workspace/AGENTS.md'), 'utf8'), '# 当前已保存且未提交的业务规则\n')
  assert.equal(existsSync(join(extracted, 'install.sh')), false)
  assert.equal(existsSync(join(extracted, 'standalone_agent_launcher')), false)
  assert.equal(statSync(join(extracted, 'dsh-dev')).mode & 0o777, 0o755)
  const compose = exportedCompose(extracted)
  assert.equal(readFileSync(join(extracted, 'harness/project/任务模板.md'), 'utf8'), '冻结的任务工作区种子')
  assert.equal(compose.services.dsh.working_dir, '/work/project')
  assert.ok(compose.services.dsh.volumes.some(volume => volume.target === '/work/project' && !volume.read_only))
  for (const service of Object.values(compose.services)) {
    assert.equal(service.environment.HOME, '/var/lib/dsh'); assert.equal(service.environment.DSH_HOME, '/var/lib/dsh')
    assert.equal(service.image, result.manifest.image.id)
    assert.ok(service.volumes.some(volume => volume.target === '/opt/dsh-standalone/adapter' && volume.read_only))
    assert.equal(service.pull_policy, 'never')
    assert.equal(service.build, undefined)
  }
  for (const file of standaloneAdapterFiles) assert.ok(existsSync(join(extracted, standaloneRuntimeAdapterPath, file)))
  const healthcheck = compose.services.dsh.healthcheck
  assert.equal(compose.services.dsh.restart, 'unless-stopped')
  assert.equal(compose.services['home-init'].restart, undefined)
  assert.deepEqual(compose.services.dsh.logging, { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } })
  assert.deepEqual(compose.services['home-init'].secrets.map(secret => secret.source), ['standalone_seed', 'standalone_environment'])
  assert.equal(compose.services.dsh.secrets, undefined)
  assert.ok(!compose.services.dsh.volumes.some(volume => volume.source === './config/seed'))
  assert.equal(healthcheck.start_period, '180s')
  assert.equal(healthcheck.retries, 30)
  assert.deepEqual(healthcheck.test.slice(0, 3), ['CMD', 'node', '-e'])
  const [probe, port, browserUrl] = healthcheck.test.slice(3)
  assert.equal(port, '18500')
  assert.equal(new URL(browserUrl).port, port)
  assert.equal(new URL(browserUrl).pathname, '/assistant/')
  assert.match(probe, /api\/remote\.mux/u)
  assert.deepEqual(readdirSync(extracted).sort(), ['config', 'dsh-dev', 'harness', 'host-resources', 'images', 'manifest.json', 'runtime', 'runtime-dependencies.validation.json'])
  const audit = JSON.parse(readFileSync(join(extracted, 'runtime-dependencies.validation.json'), 'utf8'))
  assert.equal(audit.status, 'passed')
  assert.deepEqual(audit.agentReports.map(({ agent, problems }) => [agent, problems]), [['alpha', []]])
  assert.match(result.manifest.runtimeAdapterSha256, /^sha256:[a-f0-9]{64}$/)
  assert.deepEqual(readdirSync(join(extracted, 'runtime')).sort(), ['adapter', 'bootstrap-docker.sh', 'dsh-dev.mjs', 'node', 'runtime-environment.mts'])
  assert.equal(JSON.parse(readFileSync(join(extracted, 'host-resources/manifest.json'), 'utf8')).arch, f.input.arch)
  assert.ok(statSync(join(extracted, 'host-resources/docker-compose')).mode & 0o111)
  assert.ok(result.manifest.source.harnessSha256)
  assert.ok(exportRecord(f, result).sourceFiles.length > 0)
  const checksum = readFileSync(result.archive + '.sha256', 'utf8').trim().split(/\s+/)
  assert.equal(checksum[0], result.sha256)
  assert.equal(checksum[1], basename(result.archive))
  assert.equal(JSON.parse(readFileSync(join(extracted, 'config/seed/environment.llm-api-key'), 'utf8')).TEST_MODEL_KEY, 'private-package-fixture')
  assert.equal(existsSync(join(extracted, '.gitignore')), false)
  assert.equal(existsSync(join(extracted, 'harness/dsh/workspace/RuntimeHOME')), false)
})

test('版本变化使用当前字节，真实归档损坏与取消不留下半包', async t => {
  const f = fixture(t)
  const preview = previewAgentPackage(f.input)
  write(join(f.candidate, 'dsh/workspace/AGENTS.md'), '# 新输入\n')
  const completed = await packAgent({ ...f.input, expectedCandidateSha256: preview.candidateSha256 })
  assert.ok(existsSync(completed.archive))
  const controller = new AbortController()
  await assert.rejects(packAgent(f.input, { signal: controller.signal, onProgress(value) { if (value.stage === 'snapshot') controller.abort(new Error('用户取消测试')) } }), /用户取消测试/)
  assert.equal(existsSync(join(f.out, '.staging')), false)
  assert.ok(!readdirSync(join(f.input.assetRoot, '.tmp/work')).some(name => name.startsWith('operation-agent-pack-')))
  assert.equal(readdirSync(f.out).some(name => name.endsWith('.partial')), false)
  assert.ok(existsSync(completed.archive))
  write(f.platformArchive.path, '已变化')
  await assert.rejects(packAgent(f.input), /tar|镜像|归档/)
})

test('固定 Git 版本拒绝变化的预览摘要', async t => {
  const fixed = fixture(t, 'amd64', 'business:alpha@release-test')
  const preview = previewAgentPackage(fixed.input)
  const obsolete = preview.candidateSha256 === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64)
  await assert.rejects(packAgent({ ...fixed.input, expectedCandidateSha256: obsolete }), /固定版本的资产与已核对预览摘要不同/)
  assert.equal(existsSync(fixed.out) && readdirSync(fixed.out).some(path => path.endsWith('.zip')), false)
})

test('离线安装在触碰 Docker 前拒绝损坏或替换的归档', async t => {
  const f = fixture(t)
  const result = await packAgent({ ...f.input, mode: 'offline' })
  const root = join(f.root, 'installer-media')
  zipExtract(result.archive, root)
  const archive = join(root, result.manifest.image.archive)
  const trace = readFileSync(f.trace, 'utf8')
  const install = () => spawnSync(process.execPath, [join(root, 'runtime/dsh-dev.mjs'), '--standalone-root', root, 'install'], { encoding: 'utf8' })
  write(archive, Buffer.concat([readFileSync(archive), Buffer.alloc(512)]))
  const corrupted = install()
  assert.equal(corrupted.status, 1)
  assert.match(corrupted.stderr, /平台标准 Runtime 原始 SHA-256 不符/)

  const alternative = join(f.root, 'different-image')
  const configuration = JSON.stringify({ architecture: f.input.arch, os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: {} } })
  const configurationFile = sha256Text(configuration) + '.json'
  write(join(alternative, configurationFile), configuration)
  write(join(alternative, 'manifest.json'), JSON.stringify([{ Config: configurationFile, Layers: [] }]))
  command('tar', ['-C', alternative, '-cf', archive, 'manifest.json', configurationFile])
  const descriptor = result.manifest
  descriptor.image.archiveSha256 = sha256File(archive)
  write(join(root, 'manifest.json'), JSON.stringify(descriptor))
  const replaced = install()
  assert.equal(replaced.status, 1)
  assert.match(replaced.stderr, /镜像 ID 不符/)
  assert.equal(readFileSync(f.trace, 'utf8'), trace)
})

test('原生依赖区分目标架构，符号链接不得引用包外依赖', t => {
  const root = mkdtempSync(join(tmpdir(), 'dependency-arch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  write(join(root, 'native.node'), elf('arm64'))
  assert.doesNotThrow(() => assertDependencyArchitecture(root, 'arm64'))
  assert.doesNotThrow(() => assertDependencyArchitecture(root, 'amd64'))
  symlinkSync('/etc/passwd', join(root, 'external'))
  assert.throws(() => assertDependencyArchitecture(root, 'arm64'), /包外符号链接/)
})

test('标准镜像覆盖的依赖不复制主机缓存，缓存变化不影响出包', async t => {
  const f = fixture(t)
  catalog(f, { fixture: '1.0.0' })
  const packageFile = join(f.candidate, 'dsh/managed/local-provider/package.json')
  write(packageFile, JSON.stringify({ name: 'local-provider', dependencies: { fixture: '1.0.0' } }))
  const modules = join(f.resources, 'dependencies/managed/local-provider/node_modules')
  write(join(modules, 'fixture/index.js'), 'export default "prepared-target-dependency"\n')
  const manifest = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  manifest.dependencies.push({ path: 'managed/local-provider', lockSha256: sha256File(packageFile), files: collectEntries(modules) })
  write(join(f.resources, 'resources.json'), JSON.stringify(manifest))
  assert.equal(previewAgentPackage(f.input).resourceReady, true)
  const result = await packAgent(f.input)
  const extracted = join(f.root, 'prepared-dependencies')
  zipExtract(result.archive, extracted)
  assert.equal(existsSync(join(extracted, 'harness/dsh/managed/local-provider/node_modules')), false)
  write(join(modules, 'fixture/index.js'), '已发生变化')
  assert.ok((await packAgent(f.input)).archive)
})

test('离线包可使用已冻结的本地资料补齐必需 URL，不改源资产', async t => {
  const f = fixture(t)
  const url = 'https://docs.example.test/reference/guide.md'
  write(join(f.candidate, 'dsh/workspace/AGENTS.md'), `# 业务\n\n## 参考资料\n\n[运行手册](${url})\n`)
  write(join(f.candidate, 'dsh/workspace/knowledge/guide.md'), '# 固定手册\n\n离线应读取本地规则。\n')
  const result = await packAgent({ ...f.input, mode: 'offline', knowledgeSources: [{ url, path: 'dsh/workspace/knowledge/guide.md' }] })
  assert.equal(exportRecord(f, result).knowledge.sources.length, 1)
  assert.equal(exportRecord(f, result).knowledge.missing.length, 0)
  assert.equal(existsSync(join(f.candidate, 'dsh/workspace/knowledge/offline')), false)
  const extracted = join(f.root, 'offline')
  zipExtract(result.archive, extracted)
  const seed = JSON.parse(readFileSync(join(extracted, 'config/seed/standalone.json'), 'utf8'))
  assert.equal(seed.offlineKnowledge.indexPath, '/work/harness/workspace/knowledge/offline/index.json')
  await assert.rejects(packAgent({ ...f.input, mode: 'offline', knowledgeSources: [{ url, path: '../other.md' }] }), /已冻结/)
})

test('插件研发文档随包归档，只有业务运行入口明确引用时才成为离线知识依赖', async t => {
  const f = fixture(t), url = 'https://docs.example.test/reference/development.md'
  write(join(f.candidate, 'dsh/managed/integration.md'), `[开发实现参考](${url})\n`)
  assert.equal(previewAgentPackage({ ...f.input, mode: 'offline' }).knowledge.references.length, 0)
  const result = await packAgent({ ...f.input, mode: 'offline' })
  const extracted = join(f.root, 'runtime-knowledge')
  zipExtract(result.archive, extracted)
  assert.equal(readFileSync(join(extracted, 'harness/dsh/managed/integration.md'), 'utf8'), `[开发实现参考](${url})\n`)
  write(join(f.candidate, 'dsh/workspace/AGENTS.md'), '[运行必读](../managed/integration.md)\n')
  assert.equal(previewAgentPackage({ ...f.input, mode: 'offline' }).knowledge.references[0].url, url)
})

test('冻结后工作区环境变化终止整批导出，冻结前的本地变更可以进入新快照', async t => {
  const f = fixture(t), original = previewAgentPackage(f.input)
  await assert.rejects(packAgent({ ...f.input, expectedCandidateSha256: original.candidateSha256 }, { onProgress(progress) {
    if (progress.stage === 'knowledge') write(join(f.candidate, 'dsh/workspace/.env'), 'TEST_MODEL_KEY="later-fixture-value"\n')
  } }), /导出期间来源快照变化/)
  assert.notEqual(agentCandidateDigest(f.candidate), original.candidateSha256)
  write(join(f.candidate, 'dsh/workspace/.env'), 'TEST_MODEL_KEY="changed-before-freeze"\n')
  const changed = await packAgent(f.input)
  const extracted = join(f.root, 'frozen-environment')
  zipExtract(changed.archive, extracted)
  assert.equal(changed.manifest.source.candidateSha256, previewAgentPackage(f.input).candidateSha256)
  assert.equal(JSON.parse(readFileSync(join(extracted, 'config/seed/environment.llm-api-key'), 'utf8')).TEST_MODEL_KEY, 'changed-before-freeze')
})

test('命令取消会结束子进程而非仅忽略完成回执', async () => {
  const controller = new AbortController()
  const started = Date.now()
  const operation = agentCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: controller.signal })
  setTimeout(() => controller.abort(new Error('中止命令测试')), 30)
  await assert.rejects(operation, /中止命令测试/)
  assert.ok(Date.now() - started < 3000)
})

test('Python 依赖由标准镜像提供，不复制宿主 venv 或 vendor', async t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/workspace/tools/requirements.txt'), 'fixture_lib==1.0.0\n')
  let preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  assert.ok(preview.dependencyPackages.some(item => item.kind === 'python' && !item.ready))
  assert.ok(preview.issues.some(item => item.code === 'dependencies_missing'))
  write(join(f.candidate, 'dsh/workspace/tools/vendor/site-packages/fixture_lib/__init__.py'), 'VALUE = 1\n')
  write(join(f.candidate, 'dsh/workspace/.venv/pyvenv.cfg'), '宿主解释器信息，不应部署\n')
  assert.ok(process.env.HEP_PYTHON, '通过统一环境入口加载 Python')
  symlinkSync(process.env.HEP_PYTHON, join(f.candidate, 'dsh/workspace/.venv/python'))
  assert.throws(() => candidateFiles(f.candidate), /符号链接/)
  assert.doesNotThrow(() => candidateFiles(f.candidate, ['.venv', 'venv']))
  catalog(f, {}, 'fixture_lib==1.0.0\n')
  preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  const result = await packAgent(f.input)
  const extracted = join(f.root, 'python-package')
  zipExtract(result.archive, extracted)
  assert.deepEqual(readdirSync(join(extracted, 'runtime')).sort(), ['adapter', 'bootstrap-docker.sh', 'dsh-dev.mjs', 'node', 'runtime-environment.mts'])
  assert.equal(existsSync(join(extracted, 'harness/dsh/workspace/.venv')), false)
  const environment = JSON.parse(readFileSync(join(extracted, 'config/seed/environment.llm-api-key'), 'utf8'))
  assert.equal(environment.PYTHONPATH, undefined)
})

test('宿主原生 Python 扩展、glibc 或未知 pyproject 环境需明确准备目标依赖', t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/managed/decision/pyproject.toml'), '[project]\nname="decision"\ndependencies=["fixture-lib"]\n')
  write(join(f.candidate, 'dsh/managed/decision/vendor/site-packages/native.so'), elf('amd64'))
  const preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  assert.ok(preview.issues.some(item => item.code === 'dependencies_missing'))
  const libraries = join(f.root, 'libraries')
  write(join(libraries, 'libc.so.6'), elf('amd64'))
  assert.throws(() => assertDependencyArchitecture(libraries, 'amd64'), /glibc/)
})

test('pyproject 的包 extras 不截断依赖名，动态环境声明不伪装成空依赖', t => {
  const f = fixture(t)
  const declaration = join(f.candidate, 'dsh/workspace/python-task/pyproject.toml')
  write(declaration, '[project]\nname="task"\ndependencies=["fixture-lib[extra]>=1.0"]\n')
  write(join(f.candidate, 'dsh/workspace/python-task/vendor/site-packages/fixture_lib/__init__.py'), 'VALUE = 1\n')
  let preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  assert.deepEqual(preview.dependencyPackages.find(item => item.kind === 'python').dependencies, ['fixture-lib'])
  write(declaration, '[project]\nname="task"\ndynamic=["dependencies"]\n')
  preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  assert.ok(preview.issues.some(item => /未解析/.test(item.message)))
})

test('低算力独立交付仅允许 Web 固定变体的单一本机主路由，不能被调用方覆盖', t => {
  const f = fixture(t)
  const main = { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' }
  const snapshot = inspectAgentSnapshot(f.input)
  const runtime = { model_bindings: { main, presets: {} }, role_instructions: {} }
  const source = { ...snapshot.source, variant_id: 'VAR-code', profile: 'web', harness_runtime: runtime }
  const selected = { ...snapshot, source }
  const seed = agentSeed(selected)
  assert.deepEqual(seed.defaultModel, main)
  assert.deepEqual(seed.modelPatch.find(row => row.id === 'agent-default-model').config, main)
  assert.ok(seed.modelPatch.filter(row => row.id.startsWith('llm-')).every(row => row.disabled))
  assert.throws(() => agentSeed(selected, { defaultModel: { ...main, model: 'other' } }), /低算力/)
  for (const override of [{ profile: 'sdk' }, { variant_id: undefined },
    { harness_runtime: { ...runtime, role_instructions: { worker: 'prompt' } } },
    { harness_runtime: { model_bindings: { main, presets: { worker: main } } } },
    { harness_runtime: { model_bindings: { main: { ...main, reasoningEffort: 'high' } } } }]) {
    assert.throws(() => assertStandaloneVersionSupported({ ...source, ...override }), /平台实例/)
  }
  assert.throws(() => agentSeed(snapshot, { defaultModel: main }), /低算力/)
  assert.throws(() => agentSeed(snapshot, { modelPatch: [{ id: 'agent-default-model', config: main }] }), /低算力/)
})

for (const change of ['content', 'addition', 'mode', 'staged']) {
  test('复制途中拒绝混版 ' + change, t => {
    const f = fixture(t)
    const original = join(f.candidate, 'harness.yaml')
    write(original, readFileSync(original, 'utf8') + '\n# 预检前已稳定\n')
    const snapshot = inspectAgentSnapshot(f.input)
    copyAgentSnapshot(snapshot, join(f.root, 'stable'))
    const target = join(f.root, 'changing')
    let calls = 0
    assert.throws(() => copyAgentSnapshot(snapshot, target, { throwIfAborted() {
      if (++calls !== 2) return
      if (change === 'content') write(original, 'changed')
      if (change === 'addition') write(join(f.candidate, 'new.txt'), 'changed')
      if (change === 'mode') chmodSync(original, 0o755)
      if (change === 'staged') write(join(target, snapshot.files[0].path), 'changed')
    } }), /快照变化|暂存文件|期间/)
  })
}
