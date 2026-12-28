import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { lfxHistoricalRuntimePath, lfxRuntimeDirectory, lfxRuntimeResourcePath } from '../contracts/lfx-runtime-layout.ts'

test('LFX 现行根按 H03 清单找原生资源，历史根只读自己的旧路径', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-lfx-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const current = join(root, lfxRuntimeResourcePath), historical = join(root, lfxHistoricalRuntimePath)
  const owner = dirname(dirname(current)), manifest = join(owner, 'package.json')
  mkdirSync(historical, { recursive: true })
  assert.equal(lfxRuntimeDirectory(root), historical)

  const contract = join(owner, 'contracts/lfx-runtime-layout.ts')
  mkdirSync(dirname(contract), { recursive: true })
  writeFileSync(contract, 'export {}')
  assert.throws(() => lfxRuntimeDirectory(root), /公开|未声明/)
  const publish = target => writeFileSync(manifest, JSON.stringify({ exports: { './lfx-runtime-layout': target } }))
  publish('./contracts/unknown.ts')
  assert.throws(() => lfxRuntimeDirectory(root), /声明无效/)
  publish('./contracts/lfx-runtime-layout.ts')
  assert.equal(lfxRuntimeDirectory(root), current)

  mkdirSync(dirname(current), { recursive: true })
  symlinkSync(historical, current, 'dir')
  assert.throws(() => lfxRuntimeDirectory(root), /所选程序根/)
  rmSync(current)
  mkdirSync(current)
  assert.equal(lfxRuntimeDirectory(root), current)
})
