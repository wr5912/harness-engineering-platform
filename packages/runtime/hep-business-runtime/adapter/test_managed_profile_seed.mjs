import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createSdkWorkspaceLayout } from '../../../../tests/support/sdk-workspace.mjs'
import { bindPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'
import { loadDeleteState, removeDeletedRegistration } from './managed-instance-delete-state.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { materializeManagedInstance } from './managed-launch-assembly.mts'
import { selectManagedHome } from './managed-launch-workspace.mts'
import { ensureTarget } from './prepare-verification-home.mjs'
import { readModelPolicy } from './run-record-policy.mts'

const yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const asset = 'fixture-asset', name = 'zz-test-profile-seed', workspace = 'workspace-fixture-sdk'
const project = 'hep-' + workspace + '-' + name, publicEntry = 'https://platform.example.invalid/tenant/'
const sourceKind = 'business:' + asset
const legacyBundle = '@deepseek-ai/dsh-experimental-schedule-bundle'
const retainedSettings = Buffer.from('# 实例已保存的配置\n[]\n')
const oldUrl = 'https://legacy.example.invalid/previous/mcp/groups/legacy/v2'
const patchName = 'cordis.patch.yml', seedName = 'web-profile.seed.patch.yml', profileName = 'web-profile.package.json'

const write = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
}

function fixture(t, live, existing) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-profile-seed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { data: repository, program } = createSdkWorkspaceLayout(root, { installed: false })
  const environment = Object.fromEntries(['HARNESS_PLATFORM_SERVICE_ROOT', 'HARNESS_INSTANCE_STATE_ROOT', 'XDG_STATE_HOME']
    .map(name => [name, process.env[name]]))
  delete process.env.HARNESS_INSTANCE_STATE_ROOT
  delete process.env.XDG_STATE_HOME
  process.env.HARNESS_PLATFORM_SERVICE_ROOT = program
  t.after(() => {
    for (const [name, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const directory = join(repository, '.hep/state/instances', name), home = join(directory, 'dsh-home')
  const managed = join(repository, 'source/managed'), file = join(directory, 'compose.yaml')
  const profile = join(managed, profileName), seed = join(managed, seedName)
  const homeProfile = join(home, 'profiles/web/package.json'), homePatch = join(home, 'profiles/web', patchName)
  const manifestPath = join(directory, 'instance.json')
  write(join(repository, 'config/sites.json'), { assistant: '/assistant/', platform: '/tenant/' })
  write(join(repository, 'config/business-model-default.json'), { schema_version: '1.2',
    default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' } })
  if (live) bindPlatformEntry(repository, publicEntry)
  const bundles = existing ? [legacyBundle] : []
  write(profile, { dsh: { profile: { bundles } } })
  write(join(managed, 'main.patch.yml'), '[]\n')
  write(seed, yaml.dump([{ insert: [{ id: 'mcp-session-manager', name: 'file:///opt/dsh-managed/mcp-manager/index.mjs',
    config: { servers: [
      { id: 'readonly-fixture', enabled: true, url: '/mcp/groups/readonly-fixture/v2', tools: { mode: 'selected', names: ['lookup'] } },
      { id: 'legacy', enabled: true, url: oldUrl },
    ] } }] }]))
  const receipt = existing ? { name, project, asset_root: repository, workspace_id: workspace, source_id: sourceKind,
    agent_id: asset, mode: 'verification', port: 18511, profile: 'web', instance_id: 'a'.repeat(32), home_directory: home } : null
  if (receipt) {
    mkdirSync(join(directory, 'project-workspace/.tmp'), { recursive: true })
    write(join(directory, 'project-workspace-source.json'), { agent_id: asset, candidate_source_root: null, project_path: null })
    write(homePatch, retainedSettings)
    write(homeProfile, readFileSync(profile))
    write(manifestPath, receipt)
  }
  const imageId = 'sha256:' + '1'.repeat(64)
  const contract = { harness_schema_version: '3.0', agent_id: asset, source_id: sourceKind, source_kind: 'business', preset_id: asset,
    image: { local_image_tag: 'hep:fixture', image_id: imageId }, model_policy: readModelPolicy(repository, asset),
    workspace: join(repository, 'source/workspace'), presets: join(repository, 'source/presets'), managed,
    profile_manifest: profile, patch: '/opt/dsh-managed/main.patch.yml',
    evaluation_patch: '/opt/dsh-adapter/evaluation-registry.patch.yml' }
  const plan = { repository, directory, name, project, mode: 'verification', port: 18511, contract, imageId, current: receipt,
    basePath: '/assistant/', workspacePath: '/work/harness/workspace', requiredEnvironment: [], runtimeEnvironmentNames: [] }
  return { program, directory, file, profile, seed, home, homeProfile, homePatch, manifestPath, plan, bundles }
}

test('命名 HOME 仅在显式迁移且复制了实际文件时切换到 bind', t => {
  const f = fixture(t, false, false), selection = { directory: f.home, existing: true, migrate: false }
  assert.equal(selectManagedHome(selection), null)
  assert.throws(() => selectManagedHome({ ...selection, migrate: true }), /必须先完整复制原数据/)
  mkdirSync(f.home, { recursive: true })
  assert.throws(() => selectManagedHome({ ...selection, migrate: true }), /拒绝使用空 HOME/)
  const savedSession = join(f.home, 'sessions/retained.json')
  write(savedSession, '{}\n')
  assert.equal(selectManagedHome({ ...selection, migrate: true }), f.home)
  assert.equal(readFileSync(savedSession, 'utf8'), '{}\n')
})

test('同名重建保留 bind HOME、会话、外部链接和权限，拒绝以软链替代 Profile', t => {
  const f = fixture(t, false, false)
  materializeManagedInstance(f.program, f.plan)
  const first = readFileSync(f.manifestPath)
  const profileRoot = join(f.home, 'profiles'), old = join(f.home, 'profiles-saved')
  const session = join(f.home, 'storages/session.json'), external = join(f.plan.repository, 'outside-home')
  mkdirSync(dirname(session), { mode: 0o700, recursive: true })
  writeFileSync(session, '{"kept":true}\n', { mode: 0o600 })
  write(join(external, 'private.json'), '{}\n')
  symlinkSync(external, join(dirname(session), 'external'))
  const outside = statSync(external)
  const compile = readFileSync(f.file, 'utf8')
  const compose = yaml.load(compile)
  assert.equal(compose.services.dsh.volumes.find(row => row.target === '/var/lib/dsh').read_only, false)
  assert.equal(Object.hasOwn(compose.volumes, project + '-home'), false)
  assert.equal(statSync(profileRoot).uid, statSync(f.home).uid)
  assert.equal(statSync(dirname(f.homeProfile)).uid, statSync(f.home).uid)
  renameSync(profileRoot, old)
  symlinkSync(external, profileRoot)
  assert.throws(() => materializeManagedInstance(f.program, { ...f.plan, current: JSON.parse(first) }), /受控目录不是普通目录|登记目录须为实体目录/)
  assert.deepEqual(readFileSync(f.manifestPath), first)
  assert.ok(!existsSync(join(external, 'web')))
  unlinkSync(profileRoot)
  renameSync(old, profileRoot)
  const originalIdentity = JSON.parse(first).instance_id
  const deleted = loadDeleteState(f.program, f.plan.repository, name, originalIdentity, false)
  removeDeletedRegistration(deleted)
  materializeManagedInstance(f.program, f.plan)
  const current = JSON.parse(readFileSync(f.manifestPath, 'utf8'))
  assert.equal(current.home_directory, f.home)
  assert.notEqual(current.instance_id, originalIdentity)
  assert.equal(statSync(session).mode & 0o777, 0o600)
  assert.equal(statSync(dirname(session)).mode & 0o777, 0o700)
  assert.equal(readFileSync(session, 'utf8'), '{"kept":true}\n')
  const retainedOwner = statSync(external)
  assert.deepEqual([retainedOwner.uid, retainedOwner.gid], [outside.uid, outside.gid])
  assert.equal(readFileSync(join(external, 'private.json'), 'utf8'), '{}\n')
})

test('生命周期按 bind HOME 属主或宿主用户配置 UID、GID，root 使用标准 Runtime UID', t => {
  const f = fixture(t, false, false)
  mkdirSync(f.home, { recursive: true })
  const { uid, gid } = statSync(f.home)
  const target = { directory: f.directory, project, file: f.file }
  const identity = (manifest = {}) => {
    const environment = managedInstanceEnvironment(f.program, { ...target, manifest })
    return [environment.DSH_RUNTIME_UID, environment.DSH_RUNTIME_GID]
  }
  assert.deepEqual(identity({ home_directory: f.home }), uid ? [String(uid), String(gid)] : ['1000', '1000'])
  const uidMock = t.mock.method(process, 'geteuid', () => 0), gidMock = t.mock.method(process, 'getegid', () => 0)
  assert.deepEqual(identity(), ['1000', '1000'])
  uidMock.mock.mockImplementation(() => 1006)
  gidMock.mock.mockImplementation(() => 1011)
  assert.deepEqual(identity(), ['1006', '1011'])
})

for (const [live, existing] of [[true, false], [false, false], [true, true]]) {
  test(`运行 Profile 种子保持工具范围、来源字节与原 HOME，live=${live} existing=${existing}`, t => {
    const f = fixture(t, live, existing), original = readFileSync(f.seed)
    materializeManagedInstance(f.program, f.plan)
    const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'))
    const environment = managedInstanceEnvironment(f.program, { ...f, project, manifest })
    const projected = join(f.home, 'profiles/web/profile-seed')
    assert.equal(manifest.web_profile_seed_directory, projected)
    assert.equal(environment.DSH_WEB_PROFILE_SEED_DIR_HOST, projected)
    const seed = join(projected, seedName)
    assert.deepEqual(readFileSync(f.seed), original)
    assert.deepEqual(readFileSync(join(projected, profileName)), readFileSync(f.profile))
    const [allowed, previous] = yaml.load(readFileSync(seed, 'utf8'))[0].insert[0].config.servers
    assert.deepEqual(allowed.tools, { mode: 'selected', names: ['lookup'] })
    assert.equal(allowed.url, live ? publicEntry + 'mcp/groups/readonly-fixture/v2' : undefined)
    assert.equal(allowed.enabled, live)
    assert.equal(previous.url, oldUrl)
    ensureTarget(f.homePatch, seed, false, true)
    ensureTarget(f.homeProfile, environment.DSH_WEB_PROFILE_MANIFEST_HOST, false, false, join(projected, profileName))
    assert.deepEqual(readFileSync(f.homePatch), existing ? retainedSettings : readFileSync(seed))
    assert.deepEqual(JSON.parse(readFileSync(f.homeProfile, 'utf8')).dsh.profile.bundles, [])
    assert.deepEqual(JSON.parse(readFileSync(f.profile, 'utf8')).dsh.profile.bundles, f.bundles)
  })
}
