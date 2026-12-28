import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { migrateNativeMcpHome } from '../native-mcp-home.mts'
import { convertNativeMcpProfile } from '../native-mcp-profile.mts'
import { isolatedWorkspace } from '../../../../tests/support/testkit.mts'
import { initializeTestWorkspace } from '../../../../tests/support/resilience-program.mts'
import { inspectLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'

test('首次准备拒绝旧归属及并行写锁，投影失败后回滚并可原样重试', t => {
  const { data, manager: profile, env } = isolatedWorkspace(t, 'native-mcp-startup-')
  const patch = join(profile, 'cordis.patch.yml'), manager = join(data, 'mcp/manager.json')
  const runtime = join(data, '.hep/state/mcp/cache/host/manager.json')
  const run = () => spawnSync(process.execPath, [new URL('../mcp-store-prepare.mts', import.meta.url).pathname, data, profile],
    { env: { ...process.env, ...env }, encoding: 'utf8' })
  writeFileSync(patch, '- id: mcp-session-manager\n')
  assert.match(run().stderr, /hep mcp migrate/)
  assert.equal(existsSync(dirname(manager)), false)
  writeFileSync(patch, '[]\n')
  mkdirSync(dirname(manager))
  writeFileSync(manager + '.lock', 'other-owner')
  assert.match(run().stderr, /正在保存/)
  assert.equal(readFileSync(manager + '.lock', 'utf8'), 'other-owner')
  assert.equal(existsSync(manager), false)
  rmSync(manager + '.lock')
  mkdirSync(runtime, { recursive: true })
  assert.equal(run().status, 1)
  assert.equal(existsSync(manager), false)
  assert.equal(existsSync(manager + '.lock'), false)
  rmSync(runtime, { recursive: true })
  const fresh = run()
  assert.equal(fresh.status, 0, fresh.stderr)
  const content = readFileSync(manager)
  assert.equal(JSON.parse(content).schemaVersion, 2)
  assert.equal(statSync(manager).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(runtime)).schemaVersion, 'runtime')
  assert.equal(run().status, 0)
  assert.deepEqual(readFileSync(manager), content)
})

for (const existing of [false, true]) test('原生 Profile 迁移回滚保留 CRLF、权限及' + (existing ? '已有投影' : '缺省投影'), t => {
  const programSource = fileURLToPath(new URL('../../../../', import.meta.url))
  const root = mkdtempSync(join(workspaceScratchDirectory(programSource, 'work'), 'test-native-mcp-home-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const { program, home, data } = initializeTestWorkspace(root)
  const profile = join(home, 'profiles/harness-platform'), patch = join(profile, 'cordis.patch.yml')
  const manager = join(data, 'mcp/manager.json'), runtime = join(data, '.hep/state/mcp/cache/host/manager.json')
  mkdirSync(profile, {recursive:true})
  mkdirSync(dirname(runtime), {recursive:true})
  const plugin = pathToFileURL(join(profile, 'node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js')).href
  const remaining = '# 相邻注释\r\n- id: another-plugin\r\n  config: !expr foo\r\n'
  const bytes = '- id: mcp-session-manager\r\n  name: ' + JSON.stringify(plugin) + '\r\n  config: {servers: [], groups: []}\r\n' + remaining
  writeFileSync(patch, bytes, {mode:0o640})
  if (existing) writeFileSync(runtime, 'old', {mode:0o640})
  const env = { HOME: root, XDG_CONFIG_HOME: join(root, 'config'), HARNESS_ASSET_ROOT: data, HARNESS_MANAGER_DSH_HOME: home }
  const opts = { programRoot: program, dataRoot: data }
  const call = prepare => migrateNativeMcpHome(opts, env, prepare)
  assert.equal(migrateNativeMcpHome({...opts, dryRun:true}, env).status, 'planned')
  assert.equal(existsSync(manager), false)
  assert.throws(() => call(() => {
    assert.equal(readFileSync(patch, 'utf8'), remaining)
    assert.equal(JSON.parse(readFileSync(manager)).schemaVersion, 2)
    writeFileSync(runtime, 'changed')
    throw Error('投影失败')
  }), /投影失败/)
  assert.equal(readFileSync(patch, 'utf8'), bytes)
  assert.equal(statSync(patch).mode & 0o777, 0o640)
  assert.equal(existsSync(manager), false)
  assert.equal(existsSync(runtime), existing)
  if (existing) assert.equal(readFileSync(runtime, 'utf8'), 'old')
  assert.equal(existsSync(join(data, '.hep/state/mcp-migration.lock')), false)
  assert.deepEqual(readdirSync(join(data, '.hep/state/mcp-migrations')), [])
  const success = call()
  assert.match(basename(success.receipt), /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  assert.deepEqual(inspectLayout(root).issues, [])
  assert.equal(JSON.parse(readFileSync(runtime)).schemaVersion, 'runtime')
  assert.equal(readFileSync(join(success.receipt, 'cordis.patch.yml'), 'utf8'), bytes)
  assert.equal(call(() => assert.fail()).status, 'unchanged')
})

test('旧管理行包含共享 YAML、重复键、未知标签或其他来源时拒绝转换', () => {
  const profile = '/tmp/sample/profiles/harness-platform'
  const name = pathToFileURL(join(profile, 'node_modules/@harness-engineering-platform/harness-platform/lib/mcp.js')).href
  const patch = '- id: mcp-session-manager\n  name: ' + name + '\n  config: '
  for (const config of ['&shared {servers: []}', '{servers: [], servers: []}', '!foreign {servers: []}']) {
    assert.throws(() => convertNativeMcpProfile(patch + config + '\n', profile))
  }
  assert.throws(() => convertNativeMcpProfile(patch.replace(name, 'file:///tmp/unknown.js') + '{}\n', profile), /不属于已知平台/)
})
