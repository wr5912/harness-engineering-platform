import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { projectProfile } from './profile-compat.ts'
import { linkManagedProfileBundles, managedProfileBundles } from './profile-bundles.mjs'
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

test('existing verification profiles replace the retired MCP module and keep user settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mcp-profile-'))
  try {
    const path = join(dir, 'cordis.patch.yml')
    const oldUrl = 'file:///opt/dsh-managed/mcp-manager/index.mjs'
    const newUrl = 'file:///opt/dsh-standalone/mcp-client-manager.js'
    const row = `    name: '${oldUrl}' # 保留行内备注`
    const settings = `# 中文备注 ${oldUrl}\r\n- insert:\r\n  - id: mcp-session-manager\r\n${row}\r\n    config: { sharedToken: saved-value }\r\n`
    writeFileSync(path, settings)
    migrateVerificationMcpClient(path)
    migrateVerificationMcpClient(path)
    assert.equal(readFileSync(path, 'utf8'), settings.replace(row, row.replace(oldUrl, newUrl)))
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
