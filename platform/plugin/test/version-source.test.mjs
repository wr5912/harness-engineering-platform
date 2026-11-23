import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { instanceDesiredSource, versionSource } from '../src/agents/version-source.ts'
import { assetText } from '../src/agents/asset-text.ts'
import { VERSION_ID, isVariantIdentity, validVersionId, versionRole } from '../src/version-id.ts'

const id = 'EXP-test-agent-001'
const manifest = 'loadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: test-agent\n  profile_patch: dsh/managed/test.patch.yml\ncredential_environment_keys: [TEST_TOKEN]\n'

test('旧来源桥接只接受完整固定提交，完整旧工作树也无法触发来源读取', t => {
  const root = mkdtempSync(join(tmpdir(), 'version-fixed-only-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'evolution/experiments', id), candidate = join(base, 'candidate')
  for (const path of ['dsh/workspace', 'dsh/presets/test-agent', 'dsh/managed']) mkdirSync(join(candidate, path), { recursive: true })
  writeFileSync(join(base, 'change.yaml'), `agent_id: test-agent\nexperiment_id: ${id}\n`)
  writeFileSync(join(candidate, 'harness.yaml'), manifest)
  writeFileSync(join(candidate, 'dsh/presets/test-agent/agent.cordis.yml'), '- name: fixture\n')
  writeFileSync(join(candidate, 'dsh/managed/test.patch.yml'), '- name: fixture\n')
  const command = new URL('../../../runtime/adapters/dsh-container/version-source.mts', import.meta.url)
  const bootstrap = new URL('verification-home-controls/locked-bootstrap.env', command)
  writeFileSync(join(candidate, 'dsh/workspace/.env'), readFileSync(bootstrap))
  const git = createVersionGit(root), fixed = git('固定旧工作树')

  const run = (...args) => spawnSync(process.execPath, [command.pathname, root, id, ...args], { encoding: 'utf8' })
  const rejected = [[], ['--check-assets'], ['--analysis-assets'], ['HEAD']].map(args => run(...args))
  assert.deepEqual(rejected.map(value => value.status), [1, 1, 1, 1])
  for (const value of rejected) {
    assert.equal(value.stdout, '')
    assert.match(value.stderr, /旧版本须指定 40 位固定 Git 提交/)
  }
  writeFileSync(join(candidate, 'harness.yaml'), manifest.replace('test.patch.yml', 'changed.patch.yml'))
  const archived = run(fixed)
  assert.equal(archived.status, 0, archived.stderr)
  assert.equal(JSON.parse(archived.stdout).patch, 'test.patch.yml')
  const tree = spawnSync('git', ['rev-parse', `${fixed}^{tree}`], { cwd: root, encoding: 'utf8' })
  assert.equal(tree.status, 0, tree.stderr)
  const rejectedTree = run(tree.stdout.trim())
  assert.equal(rejectedTree.status, 1)
  assert.match(rejectedTree.stderr, /对象不是可读取的 Git 提交/)
})

function createVersionGit(root) {
  const git = (...args) => {
    const value = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: root, encoding: 'utf8' })
    assert.equal(value.status, 0, value.stderr)
    return value.stdout.trim()
  }
  git('init')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  return message => {
    git('add', '.')
    git('commit', '-m', message)
    return git('rev-parse', 'HEAD')
  }
}

test('环境合同从同一版本的公开模板和凭据名生成，增删变量不借用其他版本', t => {
  const root = mkdtempSync(join(tmpdir(), 'version-environment-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const exp = join(root, 'evolution/experiments', id), workspace = join(exp, 'candidate/dsh/workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(exp, 'change.yaml'), `agent_id: test-agent\nexperiment_id: ${id}\n`)
  writeFileSync(join(exp, 'candidate/harness.yaml'), manifest)
  const file = join(workspace, 'deployment.env.example')
  writeFileSync(file, '# 公开业务参数\nNOTIFICATIONS_URL=nats://notifications.test:4222\nOPTIONAL_MODEL=\n')
  const git = createVersionGit(root), fixed = git('固定环境合同')
  const original = versionSource(root, id, fixed)
  assert.deepEqual(original.optional_env_names, ['TEST_TOKEN', 'NOTIFICATIONS_URL', 'OPTIONAL_MODEL'])
  assert.deepEqual(original.environment_defaults, { NOTIFICATIONS_URL: 'nats://notifications.test:4222', OPTIONAL_MODEL: '' })
  writeFileSync(file, 'REPLACEMENT_URL=https://replacement.test\n')
  assert.deepEqual(versionSource(root, id, git('替换环境变量')).optional_env_names, ['TEST_TOKEN', 'REPLACEMENT_URL'])
  assert.deepEqual(versionSource(root, id, fixed).environment_defaults, original.environment_defaults)
  writeFileSync(file, 'invalid_name=example\n')
  const invalid = git('包含无效环境变量')
  assert.throws(() => versionSource(root, id, invalid), /deployment\.env\.example.*无效环境变量名：invalid_name/)
  rmSync(file)
  const removed = git('移除可选环境模板')
  assert.deepEqual(versionSource(root, id, removed).optional_env_names, ['TEST_TOKEN'])
  assert.deepEqual(versionSource(root, id, fixed).optional_env_names, original.optional_env_names)
})

test('m/f 角色、VAR 及旧 Agent 编号遵循固定来源解析合同', t => {
  const root = mkdtempSync(join(tmpdir(), 'version-roles-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const role of ['m', 'f']) {
    const identity = `EXP-test-agent-027-${role}-r0123456789ab`, directory = join(root, 'evolution/experiments', identity)
    assert.equal(validVersionId(identity), true)
    assert.equal(versionRole(identity), role)
    assert.equal(VERSION_ID.exec(identity)[1], 'test-agent')
    mkdirSync(join(directory, 'candidate'), { recursive: true })
    writeFileSync(join(directory, 'change.yaml'), `agent_id: test-agent\nexperiment_id: ${identity}\n`)
    writeFileSync(join(directory, 'candidate/harness.yaml'), manifest)
  }
  for (const identity of ['EXP-test-agent-001', 'EXP-test-agent-002-r0123456789ab', 'VAR-test-agent-003-r0123456789ab', 'VAR-test-027-f-agent-003-r0123456789ab']) assert.equal(validVersionId(identity), true)
  for (const identity of ['VAR-test-agent-003-m-r0123456789ab', 'VAR-test-agent-003-f-r0123456789ab', 'EXP-test-agent-027-m', 'EXP-test-agent-027-x-r0123456789ab']) assert.equal(validVersionId(identity), false)
  const ref = createVersionGit(root)('固定角色来源')
  for (const role of ['m', 'f']) {
    const source = versionSource(root, `EXP-test-agent-027-${role}-r0123456789ab`, ref)
    assert.equal(source.agent_id, 'test-agent')
    assert.equal(source.patch, 'test.patch.yml')
  }
})
test('EXP与VAR共享来源读取并保留Agent捕获，VAR必须声明变体计划', t => {
  const root = mkdtempSync(join(tmpdir(), 'variant-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const variant = 'VAR-test-agent-001-r123456abcdef', exp = join(root, 'evolution/experiments', variant)
  assert.equal(VERSION_ID.exec(variant)[1], 'test-agent')
  assert.equal(VERSION_ID.exec(variant)[2], '001')
  mkdirSync(join(exp, 'candidate'), { recursive: true })
  writeFileSync(join(exp, 'candidate/harness.yaml'), manifest)
  const identity = `agent_id: test-agent\nexperiment_id: ${variant}\n`
  writeFileSync(join(exp, 'change.yaml'), identity)
  const git = createVersionGit(root), invalid = git('缺少变体计划')
  assert.throws(() => versionSource(root, variant, invalid), /必须声明 compute_variant/)
  writeFileSync(join(exp, 'change.yaml'), identity + 'compute_variant: {strategy: 保留查询}\n')
  assert.equal(versionSource(root, variant, git('补齐变体计划')).agent_id, 'test-agent')
  const bridge = fileURLToPath(new URL('../../../runtime/adapters/dsh-container/version-source.mts', import.meta.url))
  const listing = spawnSync(process.execPath, [bridge, root], { encoding: 'utf8' })
  assert.equal(listing.status, 1)
  assert.match(listing.stderr, /请指定业务来源或旧版本 ID/)
  assert.equal(isVariantIdentity(variant), true)
  assert.equal(isVariantIdentity(id), false)
  for (const metadata of [{ compute_variant: {} }, { variant_kind: 'exploratory' }, { variant_kind: 'end' }, { kind: 'end' }, { variant: 'end' }]) assert.equal(isVariantIdentity(id, metadata), true)
})

test('固定提交不借用工作树，旧版装载登记仅从同一提交读取', t => {
  const root = mkdtempSync(join(tmpdir(), 'version-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const exp = join(root, 'evolution/experiments', id)
  mkdirSync(join(exp, 'candidate'), { recursive: true })
  writeFileSync(join(exp, 'change.yaml'), `agent_id: test-agent\nexperiment_id: ${id}\n`)
  writeFileSync(join(exp, 'candidate/harness.yaml'), manifest)
  const git = createVersionGit(root), fixed = git('声明不依赖旧版登记')
  assert.equal(versionSource(root, id, fixed).patch, 'test.patch.yml')
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/sources.json'), '{broken registry')
  assert.deepEqual(versionSource(root, id, fixed).optional_env_names, ['TEST_TOKEN'])
  writeFileSync(join(exp, 'candidate/harness.yaml'), manifest.replace('test.patch.yml', 'current.patch.yml'))
  assert.equal(versionSource(root, id, fixed).patch, 'test.patch.yml')
  writeFileSync(join(exp, 'candidate/harness.yaml'), 'name: old\n')
  writeFileSync(join(root, 'config/sources.json'), '{"sources":{}}')
  const missing = git('缺少旧版装载声明')
  assert.throws(() => versionSource(root, id, missing), /缺少.*装载声明/)
  writeFileSync(join(root, 'config/sources.json'), JSON.stringify({ sources: { [id]: { patch: 'old.patch.yml', preset: 'test-agent/old.yml', guard: null } } }))
  const old = git('保留旧版装载登记')
  assert.equal(versionSource(root, id, old).patch, 'old.patch.yml')
  writeFileSync(join(exp, 'candidate/harness.yaml'), manifest.replace('dsh/managed/test.patch.yml', '../outside'))
  const invalidPath = git('包含越界装载路径')
  assert.throws(() => versionSource(root, id, invalidPath), /相对路径/)
  writeFileSync(join(exp, 'change.yaml'), 'agent_id: wrong-agent\nexperiment_id: wrong\n')
  const invalidIdentity = git('包含错误历史身份')
  assert.throws(() => versionSource(root, id, invalidIdentity), /身份不一致/)
})

test('旧实例登记投影为业务来源，固定旧版本和 Run 原文仍可读取', t => {
  const root = mkdtempSync(join(tmpdir(), 'historical-instance-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agent = 'security-operations-expert', legacyId = 'EXP-security-operations-expert-027-reab20c48f610'
  const base = join(root, 'evolution/experiments', legacyId), candidate = join(base, 'candidate')
  const change = join(base, 'change.yaml'), observations = join(base, 'runs/run-historical/observations.md')
  const identity = `agent_id: ${agent}\nexperiment_id: ${legacyId}\n`, original = `historical ${legacyId}\n`
  mkdirSync(candidate, { recursive: true })
  mkdirSync(join(base, 'runs/run-historical'), { recursive: true })
  writeFileSync(change, identity)
  writeFileSync(join(candidate, 'harness.yaml'), manifest)
  writeFileSync(observations, original)
  const fixed = createVersionGit(root)('封存历史来源')
  rmSync(candidate, { recursive: true })
  writeFileSync(change, `${identity}current_version_id: EXP-security-operations-expert-027-m-reab20c48f610\narchived_ref: git:${fixed}\n`)

  const source_id = `experiment:${legacyId}`
  assert.equal(instanceDesiredSource(root, { source_id }), `business:${agent}`)
  assert.equal(instanceDesiredSource(root, { source_id, source_ref: `git:${fixed}` }), `business:${agent}`)
  assert.throws(() => versionSource(root, legacyId), /旧版本须指定 40 位固定 Git 提交/)
  const archived = versionSource(root, legacyId, fixed)
  assert.equal(archived.agent_id, agent)
  const command = new URL('../../../runtime/adapters/dsh-container/version-source.mts', import.meta.url)
  const source = spawnSync(process.execPath, [command.pathname, root, legacyId, fixed], { encoding: 'utf8' })
  assert.equal(source.status, 0, source.stderr)
  assert.deepEqual(JSON.parse(source.stdout), archived)
  assert.equal(readFileSync(observations, 'utf8'), original)
})

test('源码变量引用原样可编辑，凭据常量只读且正文摘要与源码摘要分开', () => {
  const code = 'const authorization = `Bearer ${options.token}`;\n'
  const view = assetText('bridge.ts', code)
  assert.equal(view.content, code)
  assert.equal(view.editable, true)
  assert.equal(view.redacted, false)
  assert.equal(view.sha256, view.content_sha256)
  assert.equal(assetText('bridge.ts', "const token = '';\n").editable, true)
  const secret = 'Bearer fixture-secret-literal-12345'
  const masked = assetText('bridge.ts', `const authorization = '${secret}'`)
  assert.equal(masked.editable, false)
  assert.equal(masked.redacted, true)
  assert.notEqual(masked.sha256, masked.content_sha256)
  assert.equal(masked.content.includes(secret), false)
})

test('凭据字段匹配完整名称，界面说明保持原文，带前缀的真实常量仍脱敏', () => {
  const labels = JSON.stringify({ '配置文件 config.yml 的 systemoneApiKey': 'config.yml field systemoneApiKey', '环境变量 TYPESAFE_API_KEY': 'env var TYPESAFE_API_KEY' })
  assert.equal(assetText('client.js', labels).content, labels)
  assert.equal(assetText('client.js', labels).redacted, false)
  for (const code of ['const customApiKey = "fixture-private-value"', '{"apiKey":"fixture-private-value"}', "{'client_secret':'fixture-private-value'}", '{"client-token":"fixture-private-value"}', 'const authToken = "fixture-private-value"']) {
    const view = assetText('credentials.js', code)
    assert.equal(view.redacted, true, code)
    assert.equal(view.content.includes('fixture-private-value'), false)
  }
})

test('模型标准词元保留原文，认证 token 和词元中的真实密钥仍脱敏', () => {
  const config = JSON.stringify({ bos_token: '<s>', eos_token: '<|endoftext|>', pad_token: '[PAD]', unk_token: '<unk>', mask_token: '[MASK]', sep_token: '[SEP]', cls_token: '[CLS]', decoder_start_token: '</s>', image_token: '<|image_pad|>', model_specific_special_tokens: { audio_bos_token: '<|audio_start|>', vision_eos_token: '<|vision_end|>' } })
  assert.equal(assetText('tokenizer_config.json', config).content, config)
  assert.equal(assetText('tokenizer_config.json', config).editable, true)
  for (const code of ['{"access_token":"fixture-private-value"}', '{"hf_token":"fixture-private-value"}', '{"eos_token":"sk-fixture-private-value"}']) {
    assert.equal(assetText('tokenizer_config.json', code).editable, false)
  }
  assert.equal(assetText('credentials.json', '{"eos_token":"<|endoftext|>"}').editable, false)
})

test('完整Candidate的约定Profile从同一版本补齐，显式错误不退回，固定提交不借当前文件', t => {
  const root = mkdtempSync(join(tmpdir(), 'version-profile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const exp = join(root, 'evolution/experiments', id), managed = join(exp, 'candidate/dsh/managed')
  mkdirSync(managed, { recursive: true })
  writeFileSync(join(exp, 'change.yaml'), `agent_id: test-agent\nexperiment_id: ${id}\n`)
  const file = join(exp, 'candidate/harness.yaml'), profile = join(managed, 'web-profile.package.json')
  writeFileSync(file, manifest)
  const git = createVersionGit(root), absent = git('未声明 Profile')
  writeFileSync(profile, '{"dsh":{"profile":{"bundles":["candidate-profile"]}}}')
  writeFileSync(join(managed, 'web-profile.seed.patch.yml'), '- id: candidate-mcp-provider\n')
  const present = git('包含默认 Profile'), expected = `evolution/experiments/${id}/candidate/dsh/managed/web-profile.package.json`
  assert.equal(versionSource(root, id, absent).profile_manifest, undefined)
  rmSync(profile)
  assert.equal(versionSource(root, id, present).profile_manifest, expected)
  for (const value of ['""', 'null', '../outside']) {
    writeFileSync(file, manifest.replace('  profile_patch:', `  profile_manifest: ${value}\n  profile_patch:`))
    const invalid = git(`无效 Profile 声明 ${value}`)
    assert.throws(() => versionSource(root, id, invalid), /相对路径/)
  }
  writeFileSync(file, manifest)
  symlinkSync(join(managed, 'web-profile.seed.patch.yml'), profile)
  assert.equal(versionSource(root, id, present).profile_manifest, expected)
})

test('SDK来源使用版本声明及自身Profile，旧版本保持Web，未知模式不静默回退', t => {
  const root = mkdtempSync(join(tmpdir(), 'version-sdk-profile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const exp = join(root, 'evolution/experiments', id), managed = join(exp, 'candidate/dsh/managed')
  mkdirSync(managed, { recursive: true })
  writeFileSync(join(exp, 'change.yaml'), `agent_id: test-agent\nexperiment_id: ${id}\n`)
  const file = join(exp, 'candidate/harness.yaml')
  writeFileSync(file, manifest)
  const git = createVersionGit(root), web = git('固定 Web 来源')
  assert.equal(versionSource(root, id, web).profile, 'web')
  writeFileSync(join(managed, 'web-profile.package.json'), '{}')
  writeFileSync(join(managed, 'sdk-profile.package.json'), '{}')
  writeFileSync(file, manifest.replace('loadable_assets:\n', 'loadable_assets:\n  profile: sdk\n'))
  const source = versionSource(root, id, git('固定 SDK 来源'))
  assert.equal(source.profile, 'sdk')
  assert.equal(source.profile_manifest, `evolution/experiments/${id}/candidate/dsh/managed/sdk-profile.package.json`)
  writeFileSync(file, manifest.replace('loadable_assets:\n', 'loadable_assets:\n  profile: headless\n'))
  const invalid = git('未知历史运行模式')
  assert.throws(() => versionSource(root, id, invalid), /只支持 web 或 sdk/)
})
