import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { migrateNativeProfileReferences, migrateProfileSource } from '../native-profile-references.mts'

const entry = fileURLToPath(new URL('../native-profile-references.mts', import.meta.url))
const source = "\ufeff# 本地 😀\r\n- id: 'platform-branding' # 用户设置\r\n"

function profile(t) {
  const directory = mkdtempSync(join(tmpdir(), 'zz-test-native-profile-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const patch = join(directory, 'cordis.patch.yml')
  writeFileSync(patch, source)
  return { directory, patch }
}

test('保持原生 YAML 文档数量、锚点身份和单标量替换范围', () => {
  assert.equal(migrateProfileSource(source), source.replace('platform-branding', 'hep-branding'))
  assert.throws(() => migrateProfileSource(source + '---\n[]\n'), /YAML 格式无效/)
  assert.throws(() => migrateProfileSource('- id: *missing\n'), /YAML 格式无效/)
  assert.throws(() => migrateProfileSource('- id: &setting platform-branding\n- id: *setting\n'), /被共享/)
})

test('旧模型行只接收唯一标量键，保留显式标签和含复合键的自定义映射', () => {
  const reference = "!!js " + JSON.stringify("process.env.HEP_LLM_API_KEY_PROVIDER === 'local-qwen' && process.env.HEP_LLM_API_KEY_FILE ? 'HEP_MANAGED_LLM_API_KEY' : 'LOCAL_LLM_API_KEY'")
  const tagged = `- !!js id: llm-pi-ai\n  config: {providers: {local-qwen: {!!js apiKeyEnv: ${reference}}}}\n`
  assert.equal(migrateProfileSource(tagged), tagged.replace(reference, 'LOCAL_LLM_API_KEY'))
  const custom = tagged + '  ? [field, number]\n  : custom\n'
  assert.equal(migrateProfileSource(custom), custom)
})

test('原生设置迁移保留文件权限、UID 和所属组，重试保持字节与原 inode', t => {
  const { directory, patch } = profile(t)
  const old = statSync(patch), group = process.getgroups().find(gid => gid !== old.gid) ?? old.gid
  chownSync(patch, old.uid, group)
  chmodSync(patch, 0o640)
  migrateNativeProfileReferences(directory)
  const changed = statSync(patch, { bigint: true })
  assert.equal(changed.mode & 0o7777n, 0o640n)
  assert.equal(changed.uid, BigInt(old.uid))
  assert.equal(changed.gid, BigInt(group))
  assert.deepEqual(readFileSync(patch), Buffer.from(source.replace('platform-branding', 'hep-branding')))
  migrateNativeProfileReferences(directory)
  const repeated = statSync(patch, { bigint: true })
  assert.equal(repeated.ino, changed.ino)
  assert.equal(repeated.mtimeNs, changed.mtimeNs)
})

test('准备发布时原生锁已被另一写入者更换，保留原配置及接替者的锁', t => {
  const { directory, patch } = profile(t)
  const preload = join(directory, 'other-writer.mjs'), lock = join(directory, 'package.json.lock')
  writeFileSync(preload, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const flush = fs.fsyncSync, lock = ${JSON.stringify(lock)}
    fs.fsyncSync = fd => {
      flush(fd)
      fs.unlinkSync(lock)
      fs.writeFileSync(lock, 'other-native-writer\\n', { flag: 'wx', mode: 0o600 })
    }
    syncBuiltinESMExports()
  `)
  const result = spawnSync(process.execPath, ['--import', preload, entry, directory], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /原生 Profile 正在写入/)
  assert.equal(readFileSync(lock, 'utf8'), 'other-native-writer\n')
  assert.equal(readFileSync(patch, 'utf8'), source)
})
