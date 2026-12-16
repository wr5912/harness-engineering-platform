import assert from 'node:assert/strict'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readDatabaseUrl, readLocalPostgresPassword, writePrivatePostgresFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-credentials'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-postgres-credentials-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('本机 PostgreSQL 口令来自私有实体文件并包含 64 个小写十六进制字符', t => {
  const root = fixture(t), path = join(root, 'fixture.secret'), alias = join(root, 'alias.secret')
  const value = 'a7'.repeat(32)
  writeFileSync(path, value + '\n', { mode: 0o600 })
  assert.equal(readLocalPostgresPassword(path), value)
  symlinkSync(path, alias)
  assert.throws(() => readLocalPostgresPassword(alias), /权限 0600 的实体文件/)
  assert.throws(() => readLocalPostgresPassword(root), /权限 0600 的实体文件/)

  chmodSync(path, 0o640)
  assert.throws(() => readLocalPostgresPassword(path), /权限 0600 的实体文件/)
  chmodSync(path, 0o400)
  assert.equal(readLocalPostgresPassword(path), value)
  chmodSync(path, 0o600)
  for (const invalid of [value.slice(1), value.toUpperCase()]) {
    writeFileSync(path, invalid + '\n')
    assert.throws(() => readLocalPostgresPassword(path), /私有凭据文件格式无效/)
  }
})

test('PostgreSQL 连接文件仍支持私有文件链接并验证完整的 URL 约束', t => {
  const root = fixture(t), path = join(root, 'fixture.url'), alias = join(root, 'alias.url')
  const url = 'postgresql://fixture@fixture.invalid/example'
  writeFileSync(path, url + '\n', { mode: 0o600 })
  symlinkSync(path, alias)
  assert.equal(readDatabaseUrl(alias), url)
  assert.throws(() => readDatabaseUrl('fixture.url'), /必须指定绝对路径/)

  for (const invalid of [url + '#fragment', 'postgresql://fixture@fixture.invalid', 'postgresql:///example']) {
    writeFileSync(path, invalid + '\n')
    assert.throws(() => readDatabaseUrl(alias), /权限 0600 的 PostgreSQL 连接文件/)
  }
})

test('私密文件从数据仓 .tmp/work 以 0600 原子替换，失败后清理暂存', t => {
  const root = fixture(t), path = join(root, 'fixture.url'), previous = join(root, 'previous.url')
  const oldUrl = 'postgresql://fixture@fixture.invalid/old'
  const url = 'postgresql://fixture@fixture.invalid/new'
  writeFileSync(path, oldUrl + '\n', { mode: 0o640 })
  linkSync(path, previous)

  writePrivatePostgresFile(root, path, url)
  assert.equal(readFileSync(path, 'utf8'), url + '\n')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(readDatabaseUrl(path), url)
  assert.equal(readFileSync(previous, 'utf8'), oldUrl + '\n')

  const blocked = join(root, 'blocked')
  mkdirSync(blocked)
  writeFileSync(join(blocked, 'existing'), '保留')
  assert.throws(() => writePrivatePostgresFile(root, blocked, url), { code: 'EISDIR' })
  assert.equal(readFileSync(join(blocked, 'existing'), 'utf8'), '保留')
  assert.deepEqual(readdirSync(root).sort(), ['.tmp', 'blocked', 'fixture.url', 'previous.url'])
  assert.deepEqual(readdirSync(join(root, '.tmp/work')), [])
})
