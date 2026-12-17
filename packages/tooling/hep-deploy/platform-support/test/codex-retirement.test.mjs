import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyCodexRetirement, codexPatchForUpdate, planCodexRetirement, withoutCodexPatch } from '../../profile/codex-retirement.mts'

const codexPatch = '- id: llm-openai-codex\n  config: {}\n'
const retainedPatch = '- id: local-model\n  config: !expr "{}"\n'
const codexName = 'dsh-codex-connect'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-codex-retirement-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, '管理 HOME'), profile = join(home, 'profiles/harness-platform')
  const credentials = join(home, '.openai-codex-auth.json')
  const manifest = join(profile, 'package.json'), patch = join(profile, 'cordis.patch.yml'), lock = join(profile, 'pnpm-lock.yaml')
  const write = (file, content) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content, { mode: 0o640 }) }
  write(manifest, '{"dependencies":{"dsh-codex-connect":"1.0","unrelated":"2.0"},"dsh":{"profile":{"bundles":["dsh-codex-connect","retained"]}},"fixture":{"number":900719925474099312345}}')
  write(patch, codexPatch + retainedPatch)
  write(lock, 'importers:\n  .:\n    dependencies:\n      dsh-codex-connect:\n        version: 1.0\n      unrelated:\n        version: 2.0\npackages:\n  dsh-codex-connect@1.0:\n    resolution: fixture\n  unrelated@2.0: {}\n')
  write(credentials, 'fixture credential')
  const wrapper = join(profile, 'node_modules/.bin', codexName)
  const unrelatedWrapper = wrapper + '-custom'
  const store = join(profile, 'node_modules/.pnpm', codexName + '@1.0')
  write(wrapper, 'fixture executable')
  write(unrelatedWrapper, 'unrelated executable')
  write(join(store, 'keep-in-retired-tree'), 'retired payload')
  write(join(home, 'sessions/keep.json'), 'retained session')
  return { root, home, profile, credentials, manifest, patch, lock, wrapper, unrelatedWrapper, store }
}

test('Codex 配置投影保留原生标签、相邻项和未移除的原始文本', () => {
  assert.equal(withoutCodexPatch(codexPatch + retainedPatch), retainedPatch)
  assert.equal(withoutCodexPatch('\r\n' + codexPatch.replaceAll('\n', '\r\n') + retainedPatch.replaceAll('\n', '\r\n')),
    '\r\n' + retainedPatch.replaceAll('\n', '\r\n'))
  assert.equal(withoutCodexPatch('  - id: llm-openai-codex\n  - id: keep\n'), '  - id: keep\n')
  assert.equal(withoutCodexPatch('[{id: before}, {id: llm-openai-codex}, {id: after}]\n'), '[{id: before}, {id: after}]\n')
  assert.equal(withoutCodexPatch('[{id: llm-openai-codex}, {id: llm-openai-codex}]\n'), '[]\n')
  assert.equal(withoutCodexPatch('- &old {id: llm-openai-codex}\n- *old\n- id: keep\n'), '- id: keep\n')
  assert.throws(() => withoutCodexPatch('- &old {id: llm-openai-codex}\n- id: keep\n  config: *old\n'), /未解析的 YAML 引用/)
  assert.equal(withoutCodexPatch(String.raw`- id: "llm-openai-co\u0064ex"` + '\n'), '[]\n')
})

test('计划与更新读取无写入，应用及重试只清理专属文件和登记', t => {
  const f = fixture(t)
  const aliasTarget = join(f.root, 'outside-module'), alias = join(f.profile, 'node_modules', codexName)
  writeFileSync(aliasTarget, '独立文件')
  symlinkSync(aliasTarget, alias)
  const original = readFileSync(f.manifest)
  const plan = planCodexRetirement(f.home)
  assert.deepEqual(readFileSync(f.manifest), original)
  assert.equal(codexPatchForUpdate(f.home), retainedPatch)
  assert.equal(readFileSync(f.patch, 'utf8'), codexPatch + retainedPatch)
  assert.equal(readFileSync(f.credentials, 'utf8'), 'fixture credential')
  assert.equal(lstatSync(f.profile + '/package.json.lock', { throwIfNoEntry: false }), undefined)
  applyCodexRetirement(plan, f.root)
  assert.equal(readFileSync(f.patch, 'utf8'), retainedPatch)
  assert.match(readFileSync(f.manifest, 'utf8'), /900719925474099312345/)
  const manifest = JSON.parse(readFileSync(f.manifest, 'utf8'))
  assert.deepEqual(manifest.dependencies, { unrelated: '2.0' })
  assert.deepEqual(manifest.dsh.profile.bundles, ['retained'])
  assert.equal(lstatSync(f.manifest).mode & 0o777, 0o640)
  assert.match(readFileSync(f.lock, 'utf8'), /unrelated@2\.0/)
  assert.doesNotMatch(readFileSync(f.lock, 'utf8'), /dsh-codex-connect/)
  assert.equal(readFileSync(f.unrelatedWrapper, 'utf8'), 'unrelated executable')
  assert.equal(readFileSync(join(f.home, 'sessions/keep.json'), 'utf8'), 'retained session')
  for (const file of [f.credentials, f.wrapper, f.store, alias]) assert.equal(lstatSync(file, { throwIfNoEntry: false }), undefined)
  assert.equal(readFileSync(aliasTarget, 'utf8'), '独立文件')
  assert.equal(readdirSync(f.home).some(name => name.startsWith('.hep-codex-retirement-')), false)
  const repeat = planCodexRetirement(f.home)
  assert.deepEqual(repeat.changes, [])
  assert.deepEqual(repeat.removals, [])
})

for (const [label, gitHome, published] of [['本地', false, false], ['版本化', true, false], ['已发布', true, true]]) {
  test(`${label} Profile 的退役 CLI 保留原生依赖、锁引用和会话`, t => {
    const f = fixture(t)
    const receipt = join(f.root, '.hep/state/installation.json')
    if (gitHome) mkdirSync(join(f.home, '.git'))
    if (published) {
      mkdirSync(dirname(receipt), { recursive: true })
      writeFileSync(receipt, '{}')
    }
    writeFileSync(f.manifest, JSON.stringify({ dependencies: { [codexName]: '1.0', '@openai/codex': '0.1.0' },
      dsh: { profile: { bundles: [codexName, 'retained'] } } }))
    writeFileSync(f.lock, `${readFileSync(f.lock, 'utf8')}\nsnapshots:\n  dsh-codex-connect@1.0:\n    dependencies:\n      unrelated: 2.0\n  unrelated@2.0: {}\n`)
    const removed = ['.openai-codex-auth.json.v1-backup', '.openai-codex-trusted-origins.json',
      'dsh-codex-connect/images/v1/fixture.png', 'codex-connect-tasks/fixture.json'].map(path => join(f.home, path))
    for (const path of [...removed, join(f.profile, 'node_modules', codexName, 'package.json')]) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'fixture')
    }

    const cli = fileURLToPath(new URL('../../profile/codex-retirement.mts', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'apply', f.home], { cwd: f.root, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, HEP_DATA_ROOT: f.root } })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const manifest = JSON.parse(readFileSync(f.manifest, 'utf8'))
    assert.deepEqual(manifest.dependencies, { '@openai/codex': '0.1.0' })
    assert.deepEqual(manifest.dsh.profile.bundles, ['retained'])
    assert.equal(readFileSync(f.patch, 'utf8'), retainedPatch)
    const lock = readFileSync(f.lock, 'utf8')
    assert.match(lock, /unrelated@2\.0/u)
    assert.doesNotMatch(lock, /dsh-codex-connect/u)
    for (const path of [...removed, f.credentials, f.wrapper, f.store, join(f.profile, 'node_modules', codexName),
      join(f.home, 'dsh-codex-connect'), join(f.home, 'codex-connect-tasks')]) {
      assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, path)
    }
    assert.equal(readFileSync(join(f.home, 'sessions/keep.json'), 'utf8'), 'retained session')
    if (published) assert.equal(readFileSync(receipt, 'utf8'), '{}')
  })
}

test('配置在并行替换或通过目录链接越界时保留原件', t => {
  const f = fixture(t)
  const plan = planCodexRetirement(f.home)
  const replacement = join(f.profile, 'parallel-patch')
  writeFileSync(replacement, retainedPatch)
  renameSync(replacement, f.patch)
  assert.throws(() => applyCodexRetirement(plan, f.root), /保留并行写入/)
  assert.equal(readFileSync(f.credentials, 'utf8'), 'fixture credential')
  assert.equal(readFileSync(f.patch, 'utf8'), retainedPatch)
  const external = join(f.root, 'external-node-modules')
  mkdirSync(external)
  writeFileSync(join(external, codexName), 'external protected')
  rmSync(join(f.profile, 'node_modules'), { recursive: true })
  symlinkSync(external, join(f.profile, 'node_modules'))
  assert.throws(() => planCodexRetirement(f.home), /保留原路径/)
  assert.equal(readFileSync(join(external, codexName), 'utf8'), 'external protected')
})

test('补丁无效时计划保留三个配置及专属状态', t => {
  const f = fixture(t)
  writeFileSync(f.patch, '[{id: llm-openai-codex\n')
  const files = [f.manifest, f.patch, f.lock, f.credentials]
  const original = files.map(file => readFileSync(file))
  assert.throws(() => planCodexRetirement(f.home), /YAML 格式无效；保留原配置/)
  assert.deepEqual(files.map(file => readFileSync(file)), original)
  assert.equal(readdirSync(f.home).some(name => name.startsWith('.hep-codex-retirement-')), false)
})

test('后续配置发布失败时恢复已经改过的配置和暂存插件文件', t => {
  const f = fixture(t)
  const plan = planCodexRetirement(f.home)
  const original = readFileSync(f.manifest)
  const fs = createRequire(import.meta.url)('node:fs'), rename = fs.renameSync
  const work = join(f.root, '.tmp/work')
  fs.renameSync = (from, to) => {
    if (to === f.patch) {
      assert.equal(dirname(dirname(from)), work)
      throw new Error('fixture patch publication failed')
    }
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try { assert.throws(() => applyCodexRetirement(plan, f.root), /fixture patch publication failed/) }
  finally { fs.renameSync = rename; syncBuiltinESMExports() }
  assert.deepEqual(readFileSync(f.manifest), original)
  assert.equal(readFileSync(f.patch, 'utf8'), codexPatch + retainedPatch)
  assert.equal(readFileSync(f.credentials, 'utf8'), 'fixture credential')
  assert.equal(readFileSync(join(f.store, 'keep-in-retired-tree'), 'utf8'), 'retired payload')
  assert.deepEqual(readdirSync(work), [])
})
