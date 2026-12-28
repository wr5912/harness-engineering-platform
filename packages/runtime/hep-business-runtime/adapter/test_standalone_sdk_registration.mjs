import assert from 'node:assert/strict'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { authoredHarnessFiles, harnessDigest } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { describeStandaloneSdkAdapter, standaloneSdkAdapterFiles, standaloneSdkAdapterPath } from './standalone-sdk-adapter.mts'
import { getVerifiedStandaloneSdkRegistration } from './standalone-sdk-registration.mts'

const profilePatch = 'dsh/managed/agent.patch.yml'
const profileSeed = 'dsh/managed/web-profile.seed.patch.yml'
const publishedGroup = (id, overrides) => ({ id, nativeBusiness: true, url: `/mcp/groups/${id}/v2`, ...overrides })
const profile = (servers, overrides) => [{ insert: [{
  id: 'mcp-session-manager', name: 'file:///opt/harness-native-mcp/index.mjs', config: { servers }, ...overrides,
}] }]

function fixture(t, { groups = ['read_only'], seed = profile(groups.map(id => publishedGroup(id))), patch = [] } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'hep-standalone-sdk-registration-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'installed')
  const harness = join(root, 'harness')
  const directory = join(root, 'state/sdk-control')
  const registrationPath = join(directory, 'registration.json')
  const adapter = join(root, standaloneSdkAdapterPath)
  mkdirSync(adapter, { recursive: true })
  for (const name of standaloneSdkAdapterFiles) {
    const path = join(adapter, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, name + '\n')
  }
  mkdirSync(join(harness, 'dsh/managed'), { recursive: true })
  writeFileSync(join(harness, 'harness.yaml'), `agent: {id: zz-test-sdk}\nloadable_assets: {profile_patch: ${profilePatch}}\n`)
  if (seed !== null) writeFileSync(join(harness, profileSeed), typeof seed === 'string' ? seed : JSON.stringify(seed))
  writeFileSync(join(harness, profilePatch), JSON.stringify(patch))
  const record = {
    schemaVersion: 1, installRoot: root, installationId: 'local-install-1', workspaceId: 'workspace-standalone',
    instanceId: 'zz-test-install', agentId: 'zz-test-sdk', profile: 'sdk', commit: '1'.repeat(40),
    candidateSha256: '2'.repeat(64), harnessSha256: harnessDigest(harness), sdkAdapter: describeStandaloneSdkAdapter(adapter),
    image: 'sha256:' + '3'.repeat(64), uid: 1000, gid: 1001, subjectId: 'machine-standalone',
    providers: { authentication: 'local-identity', identityTrust: 'local-trust', accessAuthorization: 'read-policy' },
    providerBindingRevision: 'sha256:' + '4'.repeat(64), nativeMcpGroupIds: groups,
  }
  const launch = {
    agentId: record.agentId, profile: record.profile, image: record.image,
    uid: record.uid, gid: record.gid, effectiveHarness: harness, sdkAdapterPath: adapter,
  }
  const manifest = {
    schemaVersion: 3, kind: 'standalone-agent', source: { agentId: record.agentId, profile: 'sdk', dirty: false,
      commit: record.commit, candidateSha256: record.candidateSha256, harnessSha256: record.harnessSha256,
      paths: { profilePatch: 'harness/' + profilePatch } },
    image: { id: record.image }, sdkAdapter: record.sdkAdapter,
  }
  const writeManifest = (value = manifest) => writeFileSync(join(root, 'manifest.json'), JSON.stringify(value))
  const writeRecord = (value = record) => writeFileSync(registrationPath, JSON.stringify(value), { mode: 0o600 })
  writeManifest()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeRecord()
  return { root, parent, harness, directory, registrationPath, adapter, record, launch, manifest, writeManifest, writeRecord }
}

test('独立安装可读取完整本地登记，未登记与已建立控制目录但缺文件分开处理', t => {
  const f = fixture(t)
  assert.deepEqual(getVerifiedStandaloneSdkRegistration(f.root, f.launch), f.record)
  unlinkSync(f.registrationPath)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /控制目录缺少安装登记/)
  rmSync(f.directory, { recursive: true })
  assert.equal(getVerifiedStandaloneSdkRegistration(f.root, f.launch), undefined)
  rmSync(join(f.root, 'state'), { recursive: true })
  assert.equal(getVerifiedStandaloneSdkRegistration(f.root, f.launch), undefined)
})

test('独立 Harness 按实际字节校验大制品并拒绝符号链接', t => {
  const f = fixture(t)
  const profileDirectory = 'dsh-home/profiles/sdk'
  const bundle = `${profileDirectory}/harness-bundle`
  const relative = `${bundle}/voice-model.data`
  const binary = join(f.harness, relative)
  rmSync(join(f.harness, 'dsh'), { recursive: true })
  mkdirSync(join(f.harness, bundle), { recursive: true })
  writeFileSync(join(f.harness, 'harness.yaml'), 'schema_version: "3.0"\nloadable_assets: {home: dsh-home, profile: sdk}\n')
  writeFileSync(join(f.harness, profileDirectory, 'package.json'), '{}\n')
  writeFileSync(join(f.harness, profileDirectory, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(f.harness, bundle, 'cordis.patch.yml'), JSON.stringify(profile([publishedGroup('read_only')])))
  writeFileSync(binary, Buffer.alloc(2 * 1024 * 1024 + 1, 7))
  const authored = authoredHarnessFiles(f.harness)
  const harnessSha256 = harnessDigest(f.harness)
  const record = { ...f.record, harnessSha256 }
  const paths = { home: 'harness/dsh-home', profileManifest: `harness/${profileDirectory}/package.json`, profilePatch: `harness/${bundle}/cordis.patch.yml` }
  const source = { ...f.manifest.source, paths, files: authored, harnessSha256 }
  f.writeRecord(record)
  f.writeManifest({ ...f.manifest, source })
  assert.throws(() => assertCandidatePath(f.harness, relative), /不可读取/)
  assert.deepEqual(getVerifiedStandaloneSdkRegistration(f.root, f.launch), record)
  f.writeManifest({ ...f.manifest, source: { ...source, paths: { ...paths, profilePatch: 'harness/' + profilePatch } } })
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /原生 Profile 路径/)
  f.writeManifest({ ...f.manifest, source })
  const saved = join(f.parent, 'voice-model.data')
  renameSync(binary, saved)
  symlinkSync(saved, binary)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /符号链接/)
})

test('独立控制登记核对所选冻结 Profile 的完整组集合，排列顺序无关', t => {
  const groups = ['read_only', 'asset_info']
  const f = fixture(t, { groups, seed: null, patch: profile([
    publishedGroup('asset_info'), publishedGroup('read_only'),
    publishedGroup('disabled', { enabled: false }),
    { id: 'ordinary', url: 'https://example.invalid/mcp/groups/ordinary/v2' },
  ]) })
  assert.deepEqual(getVerifiedStandaloneSdkRegistration(f.root, f.launch), f.record)
  for (const nativeMcpGroupIds of [[], ['read_only'], [...groups, 'ordinary'], ['read_only', 'read_only']]) {
    f.writeRecord({ ...f.record, nativeMcpGroupIds })
    assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /冻结 Harness.*发布组|登记字段无效/)
  }
  f.writeRecord()
  f.writeManifest({ ...f.manifest, source: { ...f.manifest.source, paths: { profilePatch: 'harness/' + profileSeed } } })
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /冻结 Harness.*Profile/)
})

test('独立 SDK 发布组只接受一个有效的原生完整组声明，远端地址和重复声明均拒绝', async t => {
  for (const [name, options] of [
    ['无声明', { seed: null }],
    ['普通未标记组', { seed: profile([publishedGroup('read_only', { nativeBusiness: false })]) }],
    ['已禁用的管理声明', { seed: profile([publishedGroup('read_only')], { disabled: true }) }],
    ['普通远端地址', { seed: profile([publishedGroup('read_only', { url: 'https://example.invalid/mcp/groups/read_only/v2' })]) }],
    ['动态声明', { seed: JSON.stringify(profile([publishedGroup('read_only', { tools: 'DYNAMIC' })]))
      .replace('"DYNAMIC"', '!!js "({ mode: \'all\' })"') }],
    ['工具选择子集', { seed: profile([publishedGroup('read_only', { tools: { mode: 'selected', names: ['show'] } })]) }],
    ['改名', { seed: profile([publishedGroup('read_only', { serverName: 'alias' })]) }],
    ['重复 ID', { seed: profile([publishedGroup('read_only'), publishedGroup('read_only', { enabled: false })]) }],
    ['多个管理声明', { patch: profile([publishedGroup('read_only')]) }],
    ['嵌套重复管理声明', { seed: [...profile([publishedGroup('read_only')]), { insert: profile([]) }] }],
  ]) await t.test(name, t => {
    const f = fixture(t, options)
    assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /冻结 Harness.*发布组/)
  })
})

test('独立文本 SDK 保留旧无组安装及普通连接', t => {
  const f = fixture(t, { groups: [], seed: profile([
    { id: 'ordinary', url: 'https://example.invalid/mcp/groups/ordinary/v2' },
    publishedGroup('disabled', { enabled: false }),
  ]) })
  assert.deepEqual(getVerifiedStandaloneSdkRegistration(f.root, f.launch), f.record)
})

test('独立控制登记拒绝链接、宽松权限和自报凭据', t => {
  const f = fixture(t)
  chmodSync(f.registrationPath, 0o640)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /0600/)
  chmodSync(f.registrationPath, 0o600)
  const linkTarget = join(f.parent, 'registration-backup.json')
  renameSync(f.registrationPath, linkTarget)
  symlinkSync(linkTarget, f.registrationPath)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /普通文件/)
  unlinkSync(f.registrationPath)
  linkSync(linkTarget, f.registrationPath)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /单链接/)
  unlinkSync(f.registrationPath)
  renameSync(linkTarget, f.registrationPath)

  f.writeRecord({ ...f.record, credential: 'not-allowed-in-registration' })
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /登记字段无效/)
  f.writeRecord({ ...f.record, providers: { authentication: 'local-identity', identityTrust: 'local-trust' } })
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /登记字段无效/)
  const duplicateKey = JSON.stringify(f.record).replace('"profile":"sdk"', '"profile":"web","profile":"sdk"')
  writeFileSync(f.registrationPath, duplicateKey)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /登记 JSON 无效/)
  const outsideDirectory = join(f.parent, 'outside-control')
  renameSync(f.directory, outsideDirectory)
  symlinkSync(outsideDirectory, f.directory)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /0700 实体目录/)
})

test('独立控制登记拒绝发行身份、运行 UID 或实际适配器漂移', t => {
  const f = fixture(t)
  for (const sourceChanges of [
    { dirty: true }, { profile: 'web' }, { agentId: 'zz-test-other' }, { commit: '5'.repeat(40) },
    { candidateSha256: '5'.repeat(64) }, { harnessSha256: '5'.repeat(64) },
  ]) {
    f.writeManifest({ ...f.manifest, source: { ...f.manifest.source, ...sourceChanges } })
    assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /安装清单与冻结登记不符/)
  }
  f.writeManifest({ ...f.manifest, image: { id: 'sha256:' + '5'.repeat(64) } })
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /安装清单与冻结登记不符/)
  f.writeManifest({ ...f.manifest, sdkAdapter: { ...f.record.sdkAdapter, sha256: '5'.repeat(64) } })
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /安装清单与冻结登记不符/)
  f.writeManifest()
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, { ...f.launch, uid: 2000 }), /启动身份与安装登记不符/)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, { ...f.launch, sdkAdapterPath: f.parent }), /实际装载的适配器/)
  writeFileSync(join(f.adapter, standaloneSdkAdapterFiles[0]), 'altered')
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /适配器摘要不符/)
})

test('独立控制登记只核验安装内冻结 Harness，链接摘要匹配也拒绝装载', t => {
  const f = fixture(t)
  const alternate = join(f.parent, 'external')
  mkdirSync(alternate)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, { ...f.launch, effectiveHarness: alternate }), /安装目录中的实体 Harness/)
  const asset = join(f.harness, 'harness.yaml')
  writeFileSync(asset, 'changed')
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /实际 Harness 摘要与安装登记不符/)
  const externalFile = join(alternate, 'harness.yaml')
  renameSync(asset, externalFile)
  symlinkSync(externalFile, asset)
  const matchesLink = harnessDigest(f.harness)
  f.writeManifest({ ...f.manifest, source: { ...f.manifest.source, harnessSha256: matchesLink } })
  f.writeRecord({ ...f.record, harnessSha256: matchesLink })
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /冻结 Harness.*普通文件/)
  unlinkSync(asset)
  linkSync(externalFile, asset)
  assert.throws(() => getVerifiedStandaloneSdkRegistration(f.root, f.launch), /冻结 Harness.*单链接/)
})
