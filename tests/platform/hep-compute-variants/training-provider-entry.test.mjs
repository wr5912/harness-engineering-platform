import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const owner = 'packages/host/hep-compute-variants'
const manifest = owner + '/package.json'
const contract = owner + '/contracts/training-provider.ts'
const oldEntry = 'packages/host/hep-compute-variants/tools/kev-training-provider.mts'

test('现役旧训练提供方地址装载同一公开实现', async () => {
  const historical = await import('../../../packages/host/hep-compute-variants/tools/kev-training-provider.mts')
  const current = await import('@harness-engineering-platform/hep-compute-variants/training-provider')
  assert.equal(historical.trainingOperation, current.trainingOperation)
})

test('H16 从指定程序根装载训练入口，并拒绝现代根的漏登记和越界', async t => {
  const hooks = registerProgramPluginSources(new URL('../../../', import.meta.url))
  t.after(() => hooks.deregister())
  const { createComputeVariants } = await import('@harness-engineering-platform/hep-compute-variants')
  const directory = mkdtempSync(join(tmpdir(), 'hep-training-provider-roots-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const modern = join(directory, 'current'), historical = join(directory, 'historical')
  const write = (root, name, source) => {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
  const module = tag => `export function trainingOperation(action, root, options) { return [${JSON.stringify(tag)}, action, root, options] }`
  const declaration = value => JSON.stringify({ type: 'module', exports: { './training-provider': value } })
  const args = { 'request-id': 'snapshot' }
  const call = program => createComputeVariants(directory, { program }).training('status', args)
  write(historical, oldEntry, module('historical'))
  write(modern, oldEntry, module('retired'))
  write(modern, contract, module('current'))
  write(modern, 'packages/host/hep-context/contracts/program-io.ts', 'export {}')
  write(modern, manifest, declaration('./contracts/training-provider.ts'))
  assert.deepEqual(await call(modern), ['current', 'status', directory, args])
  assert.deepEqual(await call(historical), ['historical', 'status', directory, args])
  write(modern, manifest, declaration(undefined))
  await assert.rejects(call(modern), /公开入口未声明/)
  write(modern, manifest, declaration('../../historical/packages/host/hep-compute-variants/tools/kev-training-provider.mts'))
  await assert.rejects(call(modern), /公开入口声明无效/)
  write(modern, manifest, declaration('./contracts/training-provider.ts'))
  rmSync(join(modern, contract))
  await assert.rejects(call(modern), /公开入口缺失/)
  symlinkSync(join(historical, oldEntry), join(modern, contract))
  await assert.rejects(call(modern), /越界/)
})
