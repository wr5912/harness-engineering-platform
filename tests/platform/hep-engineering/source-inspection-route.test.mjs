import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { overrideProgramRoot, temporaryDirectory } from '../../support/testkit.mts'

const program = new URL('../../../', import.meta.url)
const owner = 'packages/host/hep-engineering'
const implementation = owner + '/src/source-inspection'
const publicTarget = './contracts/source-inspection.ts'
const historicalEntry = 'packages/host/hep-compute-variants/tools/inspect-source.mts'
isolateBusinessEnvironment(test)

test('旧来源的管理入口只读所选程序根，保留状态、退出码和路径限制', async t => {
  const selectedProgram = temporaryDirectory(t, 'source-inspection-program-')
  cpSync(new URL(implementation, program), join(selectedProgram, implementation), { recursive: true })
  const contract = join(selectedProgram, owner, publicTarget)
  const manifest = join(selectedProgram, owner, 'package.json')
  mkdirSync(dirname(contract), { recursive: true })
  cpSync(new URL(owner + '/contracts/source-inspection.ts', program), contract)
  t.after(overrideProgramRoot(selectedProgram))
  assert.equal(existsSync(join(selectedProgram, historicalEntry)), false)
  const root = temporaryDirectory(t, 'source-inspection-data-')
  const repository = createBusinessRepository(root)
  const hook = registerProgramPluginSources(program)
  t.after(() => hook.deregister())
  const { createBusinessAgentsHandler } = await import('../../../apps/cli/agent-management.mts')
  const handler = createBusinessAgentsHandler(root)
  const signal = new AbortController().signal
  const inspect = path => handler('legacy/inspect', { path }, signal)
  const source = 'evolution/history/imports/basic'
  const directory = join(root, source)
  const readme = join(directory, 'README.md')
  mkdirSync(directory, { recursive: true })
  writeFileSync(readme, '# 基础资产\n')

  const missingDeclaration = await inspect(source)
  assert.equal(missingDeclaration.ok, false, JSON.stringify(missingDeclaration))
  assert.equal(missingDeclaration.error.code, 'command_failed')
  assert.match(missingDeclaration.error.message, /公开入口未声明/)
  writeFileSync(manifest, JSON.stringify({ exports: { './source-inspection': './src/source-inspection/inspect-source.mts' } }))
  const invalidDeclaration = await inspect(source)
  assert.equal(invalidDeclaration.ok, false, JSON.stringify(invalidDeclaration))
  assert.match(invalidDeclaration.error.message, /公开入口声明无效/)
  writeFileSync(manifest, JSON.stringify({ exports: { './source-inspection': publicTarget } }))

  const passed = await inspect(source)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  assert.equal(passed.value.status, 'pass')
  assert.equal(passed.value.exit_code, 0)
  writeFileSync(join(directory, '.env'), 'BASIC_LABEL=demo\n')
  const review = await inspect(source)
  assert.equal(review.ok, true, JSON.stringify(review))
  assert.equal(review.value.status, 'review_required')
  assert.equal(review.value.exit_code, 1)
  assert.ok(!JSON.stringify(review).includes('BASIC_LABEL'))
  const historicalProgram = temporaryDirectory(t, 'source-inspection-historical-')
  cpSync(new URL(implementation, program), dirname(join(historicalProgram, historicalEntry)), { recursive: true })
  const restoreProgram = overrideProgramRoot(historicalProgram)
  try { assert.deepEqual(await inspect(source), review) }
  finally { restoreProgram() }

  symlinkSync(repository.agent, join(directory, 'linked'))
  const failed = await inspect(source)
  assert.equal(failed.ok, true, JSON.stringify(failed))
  assert.equal(failed.value.status, 'fail')
  assert.equal(failed.value.exit_code, 1)
  assert.equal(readFileSync(readme, 'utf8'), '# 基础资产\n')
  for (const path of ['agents/test-agent', '../outside', 'evolution/history/imports', `${source}/linked`]) {
    const rejected = await inspect(path)
    assert.equal(rejected.ok, false, path)
    assert.match(rejected.error.code, /path_rejected|not_found/, path)
  }
  rmSync(contract)
  const missingEntry = await inspect(source)
  assert.equal(missingEntry.ok, false, JSON.stringify(missingEntry))
  assert.match(missingEntry.error.message, /公开入口缺失/)
})
