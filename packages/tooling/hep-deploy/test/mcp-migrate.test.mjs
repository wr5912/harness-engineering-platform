import assert from 'node:assert/strict'
import test from 'node:test'
import fs, { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync, rmSync, symlinkSync, readlinkSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { planMcpMigration, applyMcpMigration, migrateMcpForUpgrade, planIncrementalMcpUpgrade, applyIncrementalMcpUpgrade } from '../mcp-migrate.mts'
import { initializeTestWorkspace } from '../../../../tests/support/resilience-program.mts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mcp-migrate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, value) => { const file = join(root, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)) }
  put('workspace.json', { extensions: [{ id: 'security-operations-compositions', path: 'extensions/security-operations' }] })
  put('config/mcp-manager.json', { schemaVersion: 1, servers: [], groups: [] })
  put('config/mcp-compositions.json', { schema_version: '1.0', compositions: [] })
  put('.local/credentials/mcp-manager/credentials.json', { schemaVersion: 1, sharedToken: 'local-fixture', servers: {} })
  symlinkSync('mcp-manager/credentials.json', join(root, '.local/credentials/mcp-manager.json'))
  // 空闲旧工作区的保存锁别名通常悬空，仍需按链接归档。
  symlinkSync('mcp-manager/credentials.lock', join(root, '.local/credentials/mcp-manager.lock'))
  put('extensions/security-operations/src/threat/source.ts', "export const test = 1\n")
  return { root, put }
}

test('MCP 分拆迁移保留凭据及身份，激活失败恢复旧文件与链接', async t => {
  const { root } = fixture(t)
  const original = readFileSync(join(root, 'workspace.json'), 'utf8')
  await assert.rejects(applyMcpMigration(planMcpMigration(root), async () => { throw new Error('activation failed') }), /activation failed/)
  assert.equal(readFileSync(join(root, 'workspace.json'), 'utf8'), original)
  assert.equal(readlinkSync(join(root, '.local/credentials/mcp-manager.json')), 'mcp-manager/credentials.json')
  assert.equal(readlinkSync(join(root, '.local/credentials/mcp-manager.lock')), 'mcp-manager/credentials.lock')
  assert.equal(existsSync(join(root, 'config/mcp-manager.json')), true)
  assert.equal(existsSync(join(root, 'mcp/manager.json')), false)
  await applyMcpMigration(planMcpMigration(root))
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'mcp/compositions.json'))).compositions, [])
  assert.equal(existsSync(join(root, '.local/credentials/mcp-manager.json')), false)
  assert.equal(readlinkSync(join(root, '.hep/state/mcp/migration-originals/legacy-aliases/mcp-manager.lock')), 'mcp-manager/credentials.lock')
  assert.equal(JSON.parse(readFileSync(join(root, 'mcp/manager.json'))).publicationAuth.bearerToken, 'local-fixture')
  assert.equal(JSON.parse(readFileSync(join(root, '.hep/state/mcp/migration-originals/credentials/credentials.json'))).sharedToken, 'local-fixture')
  assert.equal(planMcpMigration(root).complete, true)
})

test('来源并行变化及目标冲突均不覆盖', async t => {
  const { root, put } = fixture(t), plan = planMcpMigration(root)
  const workspace = JSON.parse(readFileSync(join(root, 'workspace.json'), 'utf8'))
  put('workspace.json', '{}')
  await assert.rejects(applyMcpMigration(plan), /来源已变化/)
  assert.equal(existsSync(join(root, 'config/mcp-manager.json')), true)
  put('workspace.json', { extensions: [...workspace.extensions, { ...workspace.extensions[0], id: 'fixture-mirror' }] })
  assert.throws(() => planMcpMigration(root), /登记不唯一/)
  assert.equal(existsSync(join(root, 'mcp/manager.json')), false)
  put('workspace.json', workspace)
  put('mcp/compositions.json', '{}')
  assert.throws(() => planMcpMigration(root), /已有数据/)
})

test('旧构建缓存的 node_modules 链接不遍历，迁移失败也完整恢复', async t => {
  const { root, put } = fixture(t)
  put('dependencies/package.json', '{}')
  put('.local/security-operations-compositions-build/cache/index.mjs', 'export {}')
  symlinkSync(join(root, 'dependencies'), join(root, '.local/security-operations-compositions-build/cache/node_modules'))
  const plan = planMcpMigration(root)
  assert.equal(plan.sources.some(item => item.path.endsWith('/node_modules/package.json')), false)
  await assert.rejects(applyMcpMigration(plan, async () => { throw new Error('rollback') }), /rollback/)
  assert.equal(readlinkSync(join(root, '.local/security-operations-compositions-build/cache/node_modules')), join(root, 'dependencies'))
})

test('整包与增量升级保留冲突的现场管理文件，随包默认配置不参与判断', t => {
  const { root, put } = fixture(t)
  const target = join(root, 'installation')
  const manager = 'mcp/manager.json', previous = 'config/mcp-manager.json'
  const v2 = { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' } }
  put(manager, v2)
  put(`installation/${manager}`, v2)
  put(`installation/${previous}`, { schemaVersion: 1, servers: [], groups: [] })
  const original = [manager, previous].map(path => readFileSync(join(root, path)))
  const bundled = readFileSync(join(target, manager))

  const programRoot = join(root, 'program')
  assert.throws(() => migrateMcpForUpgrade({ programRoot, dataRoot: target }, root, {}), /新旧配置并存/)
  assert.throws(() => planIncrementalMcpUpgrade({ programRoot, dataRoot: root }, {}), /新旧配置并存/)
  assert.deepEqual([manager, previous].map(path => readFileSync(join(root, path))), original)
  assert.deepEqual(readFileSync(join(target, manager)), bundled)
})

test('整包升级在数据仓暂存随包管理文件，失败后原样恢复，成功后清理暂存', t => {
  const { root, put } = fixture(t)
  const programRoot = join(root, 'program'), dataRoot = join(root, 'installation')
  const home = join(root, 'platform-manager-dsh-home')
  mkdirSync(home)
  const environment = { HARNESS_ASSET_ROOT: dataRoot, HARNESS_MANAGER_DSH_HOME: home }
  const manager = join(dataRoot, 'mcp/manager.json')
  put('installation/mcp/manager.json', { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' } })
  put('installation/config/mcp-manager.json', '{')
  const bundled = readFileSync(manager)
  assert.throws(() => migrateMcpForUpgrade({ programRoot, dataRoot }, root, environment), /MCP 配置缺失或 JSON 无效/)
  assert.deepEqual(readFileSync(manager), bundled)
  assert.deepEqual(readdirSync(join(dataRoot, '.tmp/work')), [])
  assert.deepEqual(readdirSync(dirname(manager)), ['manager.json'])

  put('installation/config/mcp-manager.json', { schemaVersion: 1, servers: [], groups: [] })
  migrateMcpForUpgrade({ programRoot, dataRoot }, root, environment)
  assert.equal(JSON.parse(readFileSync(manager)).publicationAuth.bearerToken, 'local-fixture')
  assert.deepEqual(readdirSync(join(dataRoot, '.tmp/work')), [])
})

test('增量升级回滚从数据仓暂存发布管理 Patch 与原有链接', async t => {
  const installation = mkdtempSync(join(tmpdir(), 'mcp-rollback-'))
  t.after(() => rmSync(installation, { recursive: true, force: true }))
  const { program, data, home } = initializeTestWorkspace(installation)
  const profile = 'profiles/harness-platform/cordis.patch.yml'
  const projection = '.hep/state/mcp/cache/host/manager.json'
  const patch = join(home, profile), link = join(data, projection)
  for (const path of [patch, link]) mkdirSync(dirname(path), { recursive: true })
  writeFileSync(patch, 'original\n', { mode: 0o640 })
  chmodSync(patch, 0o640)
  symlinkSync('previous.json', link)

  const destinations = new Map()
  const original = { renameSync: fs.renameSync, linkSync: fs.linkSync }
  t.after(() => { Object.assign(fs, original); syncBuiltinESMExports() })
  for (const method of Object.keys(original)) {
    fs[method] = (from, to) => {
      const target = join(fs.realpathSync(dirname(to)), basename(to))
      if (target === patch || target === link) destinations.set(target, join(fs.realpathSync(dirname(from)), basename(from)))
      return original[method](from, to)
    }
  }
  syncBuiltinESMExports()
  const plan = {
    dataRoot: data,
    files: [{ root: home, path: profile }, { root: data, path: projection }],
    apply() {
      writeFileSync(patch, 'updated\n')
      chmodSync(patch, 0o600)
      rmSync(link)
    },
  }
  await assert.rejects(applyIncrementalMcpUpgrade(program, plan, () => { throw new Error('prepare failed') }), /prepare failed/)
  assert.equal(readFileSync(patch, 'utf8'), 'original\n')
  assert.equal(statSync(patch).mode & 0o777, 0o640)
  assert.equal(readlinkSync(link), 'previous.json')
  assert.equal(destinations.size, 2)
  const staging = join(data, '.tmp/work')
  for (const source of destinations.values()) assert.ok(source.startsWith(staging + '/'))
  assert.deepEqual(readdirSync(staging), [])
})

test('随包管理文件不掩盖孤立旧凭据，整包与增量升级均拒绝写入', t => {
  const { root, put } = fixture(t)
  const target = join(root, 'installation'), programRoot = join(root, 'program')
  const sidecar = '.local/credentials/mcp-manager/credentials.json'
  const retiredAlias = '.local/credentials/mcp-manager.json'
  const manager = 'mcp/manager.json'
  rmSync(join(root, 'config/mcp-manager.json'))
  put(`installation/${manager}`, { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' } })
  const original = readFileSync(join(root, sidecar))
  const bundled = readFileSync(join(target, manager))
  const targetLink = readlinkSync(join(root, retiredAlias))

  const check = () => {
    assert.throws(() => migrateMcpForUpgrade({ programRoot, dataRoot: target }, root, {}), /仅有旧 MCP 凭据/)
    assert.throws(() => planIncrementalMcpUpgrade({ programRoot, dataRoot: root }, {}), /仅有旧 MCP 凭据/)
    assert.deepEqual(readFileSync(join(target, manager)), bundled)
    assert.equal(existsSync(join(root, manager)), false)
    assert.equal(readlinkSync(join(root, retiredAlias)), targetLink)
  }
  check()
  assert.deepEqual(readFileSync(join(root, sidecar)), original)
  rmSync(join(root, sidecar))
  check()
})
