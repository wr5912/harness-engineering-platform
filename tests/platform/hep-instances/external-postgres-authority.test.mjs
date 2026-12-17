import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { isolatedWorkspace } from '../../support/testkit.mts'
import { installPostgresContracts } from '../../support/postgres-program-contracts.mjs'
import { loadExternalPostgresAuthority } from '../../../packages/host/hep-instances/src/external/postgres-authority.ts'

const contracts = [
  { label: '外接调用', domain: 'external-invocations', methods: [
    'readExternalInvocationStatus', 'readExternalSessionBinding', 'checkExternalInvocationAuthority', 'runExternalInvocation',
  ] },
  { label: '外接管理', domain: 'external-management', methods: [
    'readExternalManagement', 'reserveExternalSave', 'settleExternalSave', 'persistExternalManagement',
    'readExternalManagementReceipt', 'readExternalAuditRecords', 'writeExternalAuditRecord', 'readExternalRegistrations',
  ] },
]

for (const { label, domain, methods } of contracts) test(`${label}按所选根的 H14 声明装载，声明损坏或缺件时拒绝读取旧回执`, async t => {
  const { program } = isolatedWorkspace(t, 'hep-external-postgres-')
  const load = () => loadExternalPostgresAuthority(program, domain)
  const connection = join(program, 'fixture.url'), env = join(program, '.hep/state/config/hep-platform.env')
  const legacy = join(program, 'packages/tooling/hep-deploy/platform-support/store', domain + '.mts')
  const pkg = join(program, 'packages/host/hep-persistence-postgres'), manifest = join(pkg, 'package.json')
  const target = './contracts/' + domain + '.ts', file = join(pkg, target), key = './' + domain
  assert.equal(await load(), undefined)
  for (const path of [env, legacy, file]) mkdirSync(dirname(path), { recursive: true })
  writeFileSync(env, `HEP_INSTANCE_PG_ENABLED=true\nHEP_BUSINESS_CONTROL_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${connection}\n`)
  writeFileSync(legacy, `export function ${methods[0]}() { return "legacy" }`)
  const declare = exports => writeFileSync(manifest, JSON.stringify({ type: 'module', exports }))
  declare({})
  assert.equal((await load()).store[methods[0]](), 'legacy')
  const current = join(program, 'packages/host/hep-context/contracts/program-io.ts')
  mkdirSync(dirname(current), { recursive: true })
  writeFileSync(current, 'export {}')
  await assert.rejects(load(), { message: `业务控制 PostgreSQL 公开入口未声明：${key}` })
  declare({ [key]: './wrong.ts' })
  await assert.rejects(load(), /公开入口声明无效/)
  const declaration = JSON.stringify(key) + ':' + JSON.stringify(target)
  writeFileSync(manifest, `{"exports":{${declaration},${declaration}}}`)
  await assert.rejects(load(), /业务控制 PostgreSQL 包清单无效/)
  declare({ [key]: target })
  await assert.rejects(load(), /公开入口缺失/)
  symlinkSync(legacy, file)
  await assert.rejects(load(), /入口越界/)
  unlinkSync(file)
  writeFileSync(file, methods.slice(0, -1).map(method => `export function ${method}() {}`).join('\n'))
  await assert.rejects(load(), new RegExp(`缺少${label}入口`))
})

for (const { label, domain, methods } of contracts) test(`${label}从安装根的公开 H14 合同装载全部 ${methods.length} 项操作`, async t => {
  const { program } = isolatedWorkspace(t, 'hep-external-postgres-installed-')
  const connection = join(program, 'fixture.url')
  installPostgresContracts(program, ['./' + domain])
  mkdirSync(join(program, 'config'))
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=true\nHEP_BUSINESS_CONTROL_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${connection}\n`)
  const { store, url } = await loadExternalPostgresAuthority(program, domain)
  assert.equal(url, connection)
  const authority = await import('@harness-engineering-platform/hep-persistence-postgres/' + domain)
  for (const method of methods) {
    assert.equal(typeof store[method], 'function', method)
    assert.equal(store[method], authority[method], method)
  }
})
