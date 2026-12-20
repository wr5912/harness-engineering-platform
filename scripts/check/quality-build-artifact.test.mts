import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { compileManagedAsset } from '@harness-engineering-platform/hep-engineering/asset-compiler'
import type { Context } from './types.mts'
import { verifiedManagedBuildArtifact } from './quality-build-artifact.mts'

const program = fileURLToPath(new URL('../../', import.meta.url))
const source = 'dsh-home/profiles/web/harness-bundle/plugins/example.ts'
const target = source.replace(/\.ts$/u, '.mjs')
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

test('生成制品只在能用本次检查的 TypeScript 输入重现时免于重复度量', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-build-quality-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prefix = 'agents/zz-test-quality'
  const candidate = join(root, prefix)
  const entry = join(candidate, source), output = join(candidate, target)
  mkdirSync(dirname(entry), { recursive: true })
  const input = Buffer.from('export const name = "quality-fixture"\n')
  writeFileSync(entry, input)
  const compiled = await compileManagedAsset({ program, candidate, entry, output, standardDependencyIssues: (_pkg, name) => [name] })
  const writeReceipt = (bytes: Uint8Array) => writeFileSync(join(candidate, 'harness.yaml'), JSON.stringify({ asset_builds: {
    [source]: { schema_version: 1, source_inputs_version: 1, entry_path: source, output_path: target,
      source_sha256: digest(input), build_digest: digest(input), esm_sha256: digest(bytes) },
  } }))
  const actual = Buffer.from(compiled.artifact)
  const read = (path: string) => readFileSync(join(root, path))
  const context: Pick<Context, 'root' | 'read'> = { root, read }
  const verify = (bytes: Buffer, check = context) => verifiedManagedBuildArtifact(check, join(prefix, target), join(prefix, source), bytes)
  writeReceipt(actual)
  assert.equal(await verify(actual), true)
  assert.equal(await verify(actual, { root, read: path => path.endsWith('.ts') ? Buffer.from('export const name = "other"\n') : read(path) }), false)
  const changed = Buffer.concat([actual, Buffer.from('\n// 更改后的输出\n')])
  writeReceipt(changed)
  assert.equal(await verify(changed), false)
})
