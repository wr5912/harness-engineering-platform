import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { sourceTreeDigest } from '@harness-engineering-platform/hep-context/source-tree-digest'

test('源码树摘要保持已发布的根名称、目录顺序和二进制内容，并拒绝未登记文件', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hep-source-tree-digest-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, 'source')
  const nested = join(source, 'inputs')
  const fixed = join(directory, 'fixed.txt')
  const unregistered = join(directory, 'outside.txt')
  const bytes = Buffer.from([0x48, 0x00, 0xff])
  await mkdir(nested, { recursive: true })
  await writeFile(join(nested, 'z.txt'), 'final')
  await writeFile(join(nested, 'a.bin'), bytes)
  await writeFile(fixed, 'frozen')
  await writeFile(unregistered, 'unregistered')
  const roots = { data: source, 'business/contract.txt': fixed }
  const expected = createHash('sha256')
    .update('/data/inputs/a.bin\0').update(bytes)
    .update('/data/inputs/z.txt\0final')
    .update('/business/contract.txt\0frozen')
    .digest('hex')
  assert.equal(sourceTreeDigest(roots, [nested, fixed]), expected)
  assert.notEqual(sourceTreeDigest(roots, [fixed, nested]), expected)
  assert.throws(() => sourceTreeDigest(roots, [unregistered]), /不在声明/)
  const link = join(source, 'linked.txt')
  await symlink(fixed, link)
  assert.throws(() => sourceTreeDigest(roots, [link]), /符号链接/)
})
