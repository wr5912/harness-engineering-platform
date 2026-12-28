import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertAssetPath, BOOTSTRAP_ENV } from '../../../../../host/hep-assets/contracts/candidate-files.ts'

const program = resolve(fileURLToPath(new URL('../../../../../../', import.meta.url)))
const template = readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/verification-home-controls/locked-bootstrap.env'))
test('仅注释型规范占位可作为资产，其他环境文件和 LLM 凭据仍被拒绝', () => {
  process.env.HARNESS_PROGRAM_ROOT = program
  assert.doesNotThrow(() => assertAssetPath(BOOTSTRAP_ENV, template))
  for (const path of ['.env', 'dsh/managed/.env', 'dsh/workspace/.env.local', 'dsh/workspace/key.llm-api-key']) assert.throws(() => assertAssetPath(path, template))
  for (const bytes of [Buffer.alloc(0), Buffer.from('VALUE=x\n'), Buffer.concat([template, Buffer.from('\n')])]) assert.throws(() => assertAssetPath(BOOTSTRAP_ENV, bytes), /逐字节一致/)
})
