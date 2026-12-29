import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../../../../runtime/hep-business-runtime/adapter/version-source.mts', import.meta.url))

test('Runtime 只接收业务来源，拒绝历史 Experiment 和 Variant', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-retired-runtime-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const legacy = ['EXP-example-027-reab20c48f610', 'experiment:EXP-example-027-reab20c48f610',
    'VAR-example-027-reab20c48f610']
  for (const source of legacy) {
    const result = spawnSync(process.execPath, [cli, root, source, 'a'.repeat(40)], { encoding: 'utf8' })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /研究版本已停用/)
    assert.equal(result.stdout, '')
  }
})
