import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { assetContractPath, currentHarnessContractPath, readBusinessAssetContract, validateBusinessAsset, verifyBusinessAssetCatalog } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { sha256 } from '@harness-engineering-platform/hep-assets/asset-files'
import { createBusinessRepository, isolateBusinessEnvironment, writeNativeHarnessFixture } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const program = new URL('../../../', import.meta.url)
const sources = registerProgramPluginSources(program)
test.after(() => sources.deregister())
const { businessAgentIdentities, businessCatalogAsync, businessVersions, businessDetail, businessEdit, businessSource, businessSources } = await import('@harness-engineering-platform/hep-assets/source')
const { dump, load } = createRequire(new URL('packages/host/hep-assets/package.json', program))('js-yaml')

const provider = process.env.HARNESS_BUSINESS_AGENTS_ROOT
  ?? new URL('../manager-workspace/business-agents/', program).pathname
const sample = name => readFileSync(join(resolve(provider), 'contract/fixtures', name), 'utf8')
isolateBusinessEnvironment(test)

for (const [definition, name, invalid] of [
  ['harness', 'harness.yaml'],
  ['harness', 'harness-optional-field.yaml'],
  ['harness', 'harness-asset-build.yaml'],
  ['harness', 'harness-invalid-type.yaml', /must be/],
  ['harness', 'harness-invalid-unknown-field.yaml', /undeclared_label/],
  ['manifest', 'manifest.yaml'],
  ['manifest', 'manifest-home-example.yaml'],
  ['manifest', 'manifest-invalid-status.yaml', /status/],
  ['releaseManifest', 'release-manifest.yaml'],
  ['releaseManifest', 'release-manifest-invalid-path.yaml', /include/],
]) {
  test(`消费业务合同样例 ${name}`, () => {
    const fixture = load(sample(name))
    const major = definition === 'harness' && fixture.schema_version === '3.0' ? 3 : 1
    const contract = readBusinessAssetContract(provider, null, major)
    assert.ok(contract, '业务合同必须由业务仓提供')
    const validate = () => validateBusinessAsset(contract, definition, fixture, name)
    if (invalid) assert.throws(validate, invalid)
    else assert.doesNotThrow(validate)
  })
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'business-asset-contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = createBusinessRepository(root, { id: 'sample-agent' })
  const schema = join(f.business, assetContractPath)
  const harness = join(f.agent, 'harness.yaml')
  mkdirSync(dirname(schema), { recursive: true })
  copyFileSync(join(provider, assetContractPath), schema)
  writeNativeHarnessFixture(f.business, f.agent, 'sample-agent', { name: '示例助手' })
  writeFileSync(join(f.business, 'manifest.yaml'), sample('manifest.yaml'))
  writeFileSync(join(f.business, 'release-manifest.yaml'), sample('release-manifest.yaml'))
  return { ...f, schema, harness }
}

test('原生 HOME 按工作树和固定提交选择各自的当前合同', t => {
  const f = workspace(t)
  const schema = join(f.business, currentHarnessContractPath)
  f.git(['rm', '--', currentHarnessContractPath])
  assert.throws(() => businessSource(f.root, f.source), /合同在工作树中缺失/)
  f.git(['commit', '-m', '提交缺少原生 HOME 合同的来源'])
  const incomplete = f.git(['rev-parse', 'HEAD'])
  assert.throws(() => businessSource(f.root, f.source), /缺少同版本业务资产合同/)
  copyFileSync(join(provider, currentHarnessContractPath), schema)
  assert.throws(() => businessSource(f.root, `${f.source}@${incomplete}`), /缺少同版本业务资产合同/)
  writeFileSync(join(f.agent, 'deployment.env.example'), 'EXAMPLE_DEFAULT=project\n')
  const source = businessSource(f.root, f.source)
  assert.equal(source.harness_schema_version, '3.0')
  assert.equal(source.profile_manifest, 'agents/sample-agent/dsh-home/profiles/web/package.json')
  assert.deepEqual(source.environment_defaults, { EXAMPLE_DEFAULT: 'project' })
  f.git(['add', '.'])
  f.git(['commit', '-m', '补齐原生 HOME 合同'])
  const pinned = f.git(['rev-parse', 'HEAD'])
  rmSync(schema)
  assert.throws(() => businessSource(f.root, f.source), /合同在工作树中缺失/)
  assert.equal(businessSource(f.root, `${f.source}@${pinned}`).harness_schema_version, '3.0')
})

test('目录、详情和发布使用业务合同，编辑拒绝类型错误与合同外字段', async t => {
  const f = workspace(t)
  writeNativeHarnessFixture(f.business, f.agent, 'sample-agent', { name: '示例助手' })
  assert.deepEqual(Object.keys(businessSources(f.root).sources), ['sample-agent'])
  assert.equal(businessDetail(f.root, f.source).name, '示例助手')
  assert.equal(verifyBusinessAssetCatalog(f.business).sha256, sha256(readFileSync(f.schema)))
  const bytes = readFileSync(f.harness, 'utf8')
  const current = load(bytes)
  for (const invalid of [{ credential_environment_keys: 'wrong-type' }, { undeclared_label: 'unknown' }]) {
    const content = dump({ ...current, ...invalid })
    await assert.rejects(businessEdit(f.root, f.source, [{ path: 'harness.yaml', content, expected_sha256: sha256(bytes) }]), /与业务资产合同/)
    assert.equal(readFileSync(f.harness, 'utf8'), bytes)
    writeFileSync(f.harness, content)
    assert.throws(() => businessSource(f.root, f.source), /与业务资产合同/)
    writeFileSync(f.harness, bytes)
  }
  writeFileSync(join(f.business, 'manifest.yaml'), sample('manifest-invalid-status.yaml'))
  assert.throws(() => businessSources(f.root), /manifest\.yaml.*业务资产合同/)
  writeFileSync(join(f.business, 'manifest.yaml'), sample('manifest.yaml'))
  writeFileSync(join(f.business, 'release-manifest.yaml'), sample('release-manifest-invalid-path.yaml'))
  assert.throws(() => verifyBusinessAssetCatalog(f.business), /release-manifest\.yaml.*业务资产合同/)
})

test('旧工作树和固定 v2 统一拒绝，版本目录只列原生候选', async t => {
  const f = workspace(t)
  const agentId = 'sample-agent'
  const current = readFileSync(f.harness, 'utf8')
  const old = load(current)
  old.schema_version = '2.0'
  old.loadable_assets.home = 'dsh'
  const legacy = dump(old)
  writeFileSync(f.harness, legacy)
  f.git(['rm', '--', currentHarnessContractPath])
  f.git(['add', '.'])
  f.git(['commit', '-m', '固定缺少当前合同的旧资产'])
  f.git(['tag', 'legacy-v2'])
  const legacySource = `${f.source}@${f.git(['rev-parse', 'HEAD'])}`
  const wrongHome = load(current)
  wrongHome.loadable_assets.home = 'dsh'
  writeFileSync(f.harness, legacy)
  const signal = new AbortController().signal
  const unavailable = businessAgentIdentities(f.root, signal)
  assert.deepEqual(unavailable.agents, [])
  assert.match(unavailable.source_catalog.errors[agentId], /旧装载合同已退役/)
  assert.throws(() => businessSource(f.root, f.source), /旧装载合同已退役/)
  assert.throws(() => businessSource(f.root, legacySource), /旧装载合同已退役/)
  await assert.rejects(businessEdit(f.root, f.source, [{ path: 'harness.yaml', content: current, expected_sha256: sha256(legacy) }]), /旧装载合同已退役/)
  assert.equal(readFileSync(f.harness, 'utf8'), legacy)
  writeNativeHarnessFixture(f.business, f.agent, agentId, { name: '示例助手' })
  assert.equal(readFileSync(f.harness, 'utf8'), current)
  assert.deepEqual(businessAgentIdentities(f.root, signal).agents.map(agent => agent.id), [agentId])
  const edits = content => [{ path: 'harness.yaml', content, expected_sha256: sha256(current) }]
  for (const preview of [true, false]) {
    await assert.rejects(businessEdit(f.root, f.source, edits(legacy), preview), /Harness v3 和 dsh-home\//)
    await assert.rejects(businessEdit(f.root, f.source, edits(dump(wrongHome)), preview), /3\.0\.0 不符.*loadable_assets\/home/)
    assert.equal(readFileSync(f.harness, 'utf8'), current)
  }
  const changed = dump({ ...load(current), agent: { id: agentId, name: '新名称' } })
  assert.equal((await businessEdit(f.root, f.source, edits(changed), true)).dry_run, true)
  assert.equal(readFileSync(f.harness, 'utf8'), current)
  await businessEdit(f.root, f.source, edits(changed))
  assert.equal(readFileSync(f.harness, 'utf8'), changed)
  f.git(['add', '.'])
  f.git(['commit', '-m', '迁移到 v3 资产'])
  const currentSource = `${f.source}@${f.git(['rev-parse', 'HEAD'])}`
  assert.throws(() => businessSource(f.root, legacySource), /旧装载合同已退役/)
  assert.equal(businessSource(f.root, currentSource).candidate_root, 'agents/sample-agent/dsh-home')
  f.git(['tag', '-a', 'current-v3', '-m', '当前原生版本'])
  assert.deepEqual(businessVersions(f.root, agentId).map(version => version.tag), ['current-v3'])
  assert.deepEqual((await businessCatalogAsync(f.root)).agents[0].versions, businessVersions(f.root, agentId))
  await assert.rejects(businessEdit(f.root, currentSource, edits(current)), /只读/)
})

test('仅修改业务仓扩展兼容字段，固定提交继承自己的合同', t => {
  const f = workspace(t)
  writeNativeHarnessFixture(f.business, f.agent, 'sample-agent')
  const schemaPath = join(f.business, currentHarnessContractPath)
  const harness = load(sample('harness.yaml'))
  writeFileSync(f.harness, dump(harness))
  f.git(['add', '.'])
  f.git(['commit', '-m', '引入资产合同'])
  const pinned = f.git(['rev-parse', 'HEAD'])
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'))
  const current = readBusinessAssetContract(f.business, null, 3).version
  const [major, minor] = current.split('.')
  const compatible = `${major}.${Number(minor) + 1}.0`
  schema.$id = schema.$id.replace(`/${current}/`, `/${compatible}/`)
  schema.$defs.agent.properties.display_hint = { type: 'string' }
  writeFileSync(schemaPath, JSON.stringify(schema))
  harness.agent.display_hint = '业务仓新增的展示信息'
  writeFileSync(f.harness, dump(harness))
  assert.equal(businessDetail(f.root, f.source).harness.agent.display_hint, harness.agent.display_hint)
  assert.equal(readBusinessAssetContract(f.business, null, 3).version, compatible)
  assert.equal(businessDetail(f.root, `${f.source}@${pinned}`).harness.agent.display_hint, undefined)
  assert.equal(businessSource(f.root, `${f.source}@${f.commit}`).source_commit, f.commit)

  schema.$id = schema.$id.replace(`/${compatible}/`, `/${Number(major) + 1}.0.0/`)
  writeFileSync(schemaPath, JSON.stringify(schema))
  assert.throws(() => businessSource(f.root, f.source), /合同版本不兼容/)
  assert.equal(businessDetail(f.root, `${f.source}@${pinned}`).name, '示例助手')
  rmSync(schemaPath)
  assert.throws(() => businessSource(f.root, f.source), /合同在工作树中缺失/)
})
