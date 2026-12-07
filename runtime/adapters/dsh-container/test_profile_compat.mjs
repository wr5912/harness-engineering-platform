import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { projectProfile } from './profile-compat.ts'
import { linkManagedProfileBundles, managedProfileBundles } from './profile-bundles.mjs'
import { verifyManagedProfileBundles } from './profile-bundle-load.mjs'
import { ensureTarget, migrateVerificationMcpClient } from './prepare-verification-home.mjs'
import { clockForAgent } from './schedule-compat/root-scope.ts'

test('legacy Schedule profile projects without changing its fixed source and permits only exact HOME migration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-profile-compat-'))
  try {
    const source = join(dir, 'source.json')
    const original = JSON.stringify({ name: 'dsh-profile-web', dsh: { profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-schedule-bundle'],
      patchReload: 'startup',
    } } })
    writeFileSync(source, original)
    const target = join(dir, 'projection/web-profile.package.json')
    assert.equal(projectProfile(source, target), target)
    assert.equal(projectProfile(source, target), target)
    assert.equal(readFileSync(source, 'utf8'), original)
    assert.equal(statSync(target).mode & 0o222, 0)
    assert.deepEqual(JSON.parse(readFileSync(target)).dsh.profile.bundles,
      ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    const home = join(dir, 'home-package.json')
    writeFileSync(home, original)
    ensureTarget(home, target, false, false, source)
    assert.equal(readFileSync(home, 'utf8'), readFileSync(target, 'utf8'))
    writeFileSync(home, `${original}\n`)
    assert.throws(() => ensureTarget(home, target, false, false, source), /differs from controlled/)
    const settings = join(dir, 'cordis.patch.yml')
    writeFileSync(settings, '# user settings\n')
    ensureTarget(settings, source, false, true)
    assert.equal(readFileSync(settings, 'utf8'), '# user settings\n')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('selected vendored Bundle projects offline and migrates only its controlled profile entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vendored-bundle-'))
  try {
    const pin = 'github:example/repo#0123456789012345678901234567890123456789'
    const earlier = { name: 'dsh-profile-web', dependencies: {}, dsh: { profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-experimental-schedule-bundle'],
      patchReload: 'startup',
    } } }
    const profile = structuredClone(earlier)
    profile.dependencies['example-bundle'] = pin
    profile.dsh.profile.bundles.push('example-bundle')
    const names = managedProfileBundles(profile)
    assert.deepEqual(names, ['example-bundle'])
    const modules = join(dir, 'modules')
    linkManagedProfileBundles(modules, names)
    linkManagedProfileBundles(modules, names)
    assert.equal(readlinkSync(join(modules, 'example-bundle')), '/opt/dsh-managed/example-bundle')
    assert.deepEqual(managedProfileBundles({ ...profile, dependencies: { 'example-bundle': '^1.0.0', 'unselected': pin } }), [])

    const source = join(dir, 'source.json')
    const projected = join(dir, 'projected/package.json')
    const home = join(dir, 'home-package.json')
    writeFileSync(source, JSON.stringify(profile))
    projectProfile(source, projected)
    writeFileSync(home, JSON.stringify(earlier))
    ensureTarget(home, projected, false, false, source)
    assert.deepEqual(JSON.parse(readFileSync(home)).dependencies, { 'example-bundle': pin })
    earlier.dsh.profile.patchReload = 'watch'
    writeFileSync(home, JSON.stringify(earlier))
    assert.throws(() => ensureTarget(home, projected, false, false, source), /differs from controlled/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('验证 HOME 保留可用的来源入口，仅迁移到镜像内实际存在的替代模块', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mcp-profile-'))
  try {
    const path = join(dir, 'cordis.patch.yml')
    const oldUrl = 'file:///opt/dsh-managed/mcp-manager/index.mjs'
    const newUrl = 'file:///opt/dsh-standalone/mcp-client-manager.js'
    const row = `    name: '${oldUrl}' # 保留行内备注`
    const settings = `# 中文备注 ${oldUrl}\r\n- insert:\r\n  - id: mcp-session-manager\r\n${row}\r\n    config: { sharedToken: saved-value }\r\n`
    writeFileSync(path, settings)
    const managed = join(dir, 'dsh-managed/mcp-manager')
    const standalone = join(dir, 'dsh-standalone')
    mkdirSync(managed, { recursive: true })
    mkdirSync(standalone)
    migrateVerificationMcpClient(path, dir)
    assert.equal(readFileSync(path, 'utf8'), settings)
    writeFileSync(join(managed, 'index.mjs'), '')
    writeFileSync(join(standalone, 'mcp-client-manager.js'), '')
    migrateVerificationMcpClient(path, dir)
    assert.equal(readFileSync(path, 'utf8'), settings)
    rmSync(join(managed, 'index.mjs'))
    migrateVerificationMcpClient(path, dir)
    migrateVerificationMcpClient(path, dir)
    assert.equal(readFileSync(path, 'utf8'), settings.replace(row, row.replace(oldUrl, newUrl)))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('受管 Profile Bundle 必须实际解析到声明的包入口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vendored-entry-'))
  try {
    const profile = join(dir, 'web'), managedDirectory = join(dir, 'managed')
    const name = '@fixture/vendored', target = join(managedDirectory, name)
    const manifest = join(profile, 'package.json'), projection = join(profile, 'node_modules', name)
    const entry = join(target, 'lib/index.js')
    mkdirSync(join(target, 'lib'), { recursive: true })
    mkdirSync(join(profile, 'node_modules/@fixture'), { recursive: true })
    writeFileSync(manifest, JSON.stringify({
      dependencies: { [name]: 'github:example/repo#0123456789012345678901234567890123456789' },
      dsh: { profile: { bundles: [name] } },
    }))
    const bundle = { name, exports: './lib/index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }
    writeFileSync(join(target, 'package.json'), JSON.stringify(bundle))
    symlinkSync(target, projection, 'dir')
    const verify = () => verifyManagedProfileBundles(manifest, managedProfileBundles(JSON.parse(readFileSync(manifest, 'utf8'))), { managedDirectory })
    assert.throws(verify, /入口无法从 Profile 解析/)
    writeFileSync(entry, 'export const name = "fixture"')
    assert.deepEqual(verify(), [{ name, directory: target, entry }])
    rmSync(entry)
    const foreign = join(dir, 'foreign.js')
    writeFileSync(foreign, 'export const name = "foreign"')
    symlinkSync(foreign, entry)
    assert.throws(verify, /入口不在声明的受管包目录内/)
    writeFileSync(join(target, 'package.json'), JSON.stringify({ ...bundle, name: 'foreign' }))
    assert.throws(verify, /包名或 Bundle 声明与 Profile 不一致/)
    rmSync(projection)
    symlinkSync(dir, projection, 'dir')
    assert.throws(verify, /投影未指向受管包目录/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Schedule compatibility never loads reminder plugins for children or other presets', async () => {
  const original = process.env.DSH_EVAL_TARGET_PRESET
  process.env.DSH_EVAL_TARGET_PRESET = 'business'
  try {
    const agent = (header) => ({ session: { header }, ctx: { plugin() { throw new Error('must not load') } } })
    await clockForAgent({}, agent({ agentPreset: 'standard' }))
    await clockForAgent({}, agent({ agentPreset: 'business', origin: 'subagent', delegationDepth: 1 }))
  } finally {
    if (original === undefined) delete process.env.DSH_EVAL_TARGET_PRESET
    else process.env.DSH_EVAL_TARGET_PRESET = original
  }
})
