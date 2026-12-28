import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { platformEnvPath } from '@harness-engineering-platform/hep-context/environment'

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'hep-authority-projection-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function workspace(root, name) {
  const dataRoot = join(root, name)
  fs.mkdirSync(dataRoot)
  fs.writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-projection-test' }))
  return { dataRoot, cache: join(dataRoot, '.hep/state', 'platform-service', 'business-control.cache.json') }
}

test('H04 业务权威文件通过纯公开合同往返，拒绝错根、错主机和过宽权限', async t => {
  const guard = registerHooks({ resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context)
    assert.doesNotMatch(result.url, /\/(?:hep-instances|hep-persistence-postgres|platform\/store|platform\/plugin\/src)\//)
    return result
  } })
  t.after(() => guard.deregister())
  const { readBusinessAuthorityProjection: read, writeBusinessAuthorityProjection: write, invalidateBusinessAuthorityProjection: invalidate }
    = await import('@harness-engineering-platform/hep-business-control/authority-projection')
  const root = fixture(t), source = workspace(root, 'source'), other = workspace(root, 'other')
  const snapshot = { restrictionVersion: 3, sessions: [], restrictions: [] }
  assert.equal(read(source.dataRoot), undefined)
  write(source.dataRoot, snapshot)
  assert.deepEqual(read(source.dataRoot), snapshot)
  assert.equal(fs.statSync(source.cache).mode & 0o777, 0o400)

  fs.mkdirSync(dirname(other.cache), { recursive: true })
  fs.copyFileSync(source.cache, other.cache)
  assert.equal(read(other.dataRoot), undefined)

  const foreign = JSON.parse(fs.readFileSync(source.cache, 'utf8'))
  assert.deepEqual(foreign.workspace, { root: source.dataRoot, id: 'workspace-projection-test', host: hostname() })
  assert.equal(foreign.schema, 1)
  assert.equal(foreign.cache, true)
  fs.chmodSync(source.cache, 0o440)
  assert.equal(read(source.dataRoot), undefined)
  fs.chmodSync(source.cache, 0o600)
  fs.writeFileSync(source.cache, JSON.stringify({ ...foreign, workspace: { ...foreign.workspace, host: `${hostname()}-other` } }))
  fs.chmodSync(source.cache, 0o400)
  assert.equal(read(source.dataRoot), undefined)
  invalidate(source.dataRoot)
  assert.equal(fs.existsSync(source.cache), false)
  invalidate(source.dataRoot)
})

test('H04 投影原子发布失败时保留旧字节并回收本次临时文件', async t => {
  const { readBusinessAuthorityProjection: read, writeBusinessAuthorityProjection: write }
    = await import('@harness-engineering-platform/hep-business-control/authority-projection')
  const { dataRoot, cache } = workspace(fixture(t), 'source')
  const snapshot = { restrictionVersion: 3, sessions: [], restrictions: [] }
  write(dataRoot, snapshot)
  const original = fs.readFileSync(cache)
  const realRename = fs.renameSync
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (basename(to) === basename(cache) && fs.realpathSync(dirname(to)) === dirname(cache)) throw new Error('合成投影发布失败')
    return realRename(from, to)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => write(dataRoot, { ...snapshot, restrictionVersion: 4 }), /合成投影发布失败/)
  } finally {
    failure.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(fs.readFileSync(cache), original)
  assert.deepEqual(read(dataRoot), snapshot)
  assert.deepEqual(fs.readdirSync(dirname(cache)), ['business-control.cache.json'])
})

test('H04 PostgreSQL 定位器只读所选程序根，所选程序缺件即拒绝', async t => {
  const { loadBusinessAuthorityStore } = await import('@harness-engineering-platform/hep-business-control/postgres-authority')
  const root = fixture(t), dataRoot = join(root, 'business-data'), urlFile = join(root, 'connection.fixture')
  for (const [name, sessions] of [['source # one', 1], ['source two', 2]]) {
    const program = join(root, name), module = join(program, 'packages/tooling/hep-deploy/platform-support', 'store', 'business-control.mts')
    fs.mkdirSync(dirname(module), { recursive: true })
    fs.writeFileSync(module, `export async function refreshBusinessProjection(dataRoot, urlFile) {
      if (dataRoot !== ${JSON.stringify(dataRoot)} || urlFile !== ${JSON.stringify(urlFile)}) throw new Error('业务权威范围不符')
      return { status: 'projected', sessions: ${sessions}, restrictions: 0 }
    }`)
    const store = await loadBusinessAuthorityStore(program)
    assert.deepEqual(await store.refreshBusinessProjection(dataRoot, urlFile), { status: 'projected', sessions, restrictions: 0 })
  }
  await assert.rejects(loadBusinessAuthorityStore(join(root, 'missing')), /历史.*入口缺失.*business-control\.mts/)
})

test('H04 从安装根 H14 事务读取业务权威，仅按调用意图发布或失效投影', async t => {
  const { loadBusinessAuthorityStore } = await import('@harness-engineering-platform/hep-business-control/postgres-authority')
  const { readBusinessAuthorityProjection } = await import('@harness-engineering-platform/hep-business-control/authority-projection')
  const root = fixture(t), { dataRoot } = workspace(root, 'data')
  const pkg = join(root, 'packages/host/hep-persistence-postgres'), manifest = join(pkg, 'package.json')
  const entry = join(pkg, 'contracts/business-authority-store.ts'), url = join(root, 'fixture.url')
  fs.mkdirSync(dirname(entry), { recursive: true })
  fs.mkdirSync(join(root, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  fs.writeFileSync(join(root, 'packages/tooling/hep-deploy/platform-support/store/business-control.mts'), 'throw new Error("不应回退到历史程序入口")')
  const publish = target => fs.writeFileSync(manifest, JSON.stringify({ type: 'module', exports: { './business-authority-store': target } }))
  publish('./wrong-target.ts')
  await assert.rejects(loadBusinessAuthorityStore(root), /声明无效/)
  publish('./contracts/business-authority-store.ts')
  await assert.rejects(loadBusinessAuthorityStore(root), /公开入口缺失.*business-authority-store\.ts/)
  const snapshot = { restrictionVersion: 3, sessions: [{ sessionId: 'first' }], restrictions: [] }
  fs.writeFileSync(entry, `
    import assert from 'node:assert/strict'
    const expected = ${JSON.stringify([dataRoot, url])}
    export function withBusinessAuthoritySnapshot(data, url, read) {
      assert.deepEqual([data, url], expected)
      return read(${JSON.stringify(snapshot)})
    }
    export function persistBusinessSessions(data, url, binding, sessions) {
      assert.deepEqual([data, url], expected)
      assert.deepEqual(sessions.map(session => session.instanceId), [binding.instanceId])
    }
    export function persistBusinessRestriction(data, url, value, previous, invalidate) {
      assert.deepEqual([data, url], expected)
      assert.deepEqual(value, { ...previous, active: false })
      invalidate()
      return 4
    }
  `)
  const store = await loadBusinessAuthorityStore(root)
  assert.deepEqual(await store.loadBusinessAuthority(dataRoot, url), snapshot)
  assert.equal(readBusinessAuthorityProjection(dataRoot), undefined)
  assert.deepEqual(await store.refreshBusinessProjection(dataRoot, url), { status: 'projected', sessions: 1, restrictions: 0 })
  assert.deepEqual(readBusinessAuthorityProjection(dataRoot), snapshot)
  await store.persistBusinessSessions(dataRoot, url, { instanceId: 'instance' }, [{ instanceId: 'instance' }])
  const previous = { id: 'restriction', active: true }
  assert.equal(await store.persistBusinessRestriction(dataRoot, url, { ...previous, active: false }, previous), 4)
  assert.equal(readBusinessAuthorityProjection(dataRoot), undefined)
  assert.deepEqual(await store.loadBusinessAuthority(dataRoot, url, true), snapshot)
  assert.deepEqual(readBusinessAuthorityProjection(dataRoot), snapshot)
})

test('H04 三个必需数据库定位器先检查配置，再按各自物理地址装载', async t => {
  const { businessAuthorityStore, businessPermissionAuditStore, nativeScheduleAuthorityStore }
    = await import('@harness-engineering-platform/hep-business-control/postgres-authority')
  const root = fixture(t), previousProgram = process.env.HEP_ROOT
  t.after(() => {
    if (previousProgram === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = previousProgram
  })
  const cases = [
    [businessAuthorityStore, 'business-control', 'refreshBusinessProjection', 'business-authority-store'],
    [businessPermissionAuditStore, 'business-permission-audit', 'appendReplicaPermissionAudit', 'business-permission-audit'],
    [nativeScheduleAuthorityStore, 'native-schedule', 'useNativeScheduleAdmission', 'native-schedule'],
  ]
  for (const name of ['source-one', 'source-two']) {
    const program = join(root, name), connection = join(program, 'connection.fixture')
    const config = platformEnvPath(program), store = join(program, 'packages/tooling/hep-deploy/platform-support', 'store')
    fs.mkdirSync(dirname(config), { recursive: true })
    fs.mkdirSync(store, { recursive: true })
    process.env.HEP_ROOT = program
    fs.writeFileSync(config, 'HEP_INSTANCE_PG_ENABLED=true\n')
    for (const [load, domain] of cases) {
      fs.writeFileSync(join(store, `${domain}.mts`), 'throw new Error("无效配置时不得装载 SQL")\n')
      await assert.rejects(load(), /使用业务控制 PostgreSQL 权威前须配置实例登记与连接文件/)
    }
    fs.writeFileSync(config, `HEP_INSTANCE_PG_ENABLED=false\nHEP_DATABASE_URL_FILE=${connection}\n`)
    for (const [load] of cases) await assert.rejects(load(), /使用业务控制 PostgreSQL 权威前须配置实例登记与连接文件/)

    fs.writeFileSync(config, `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${connection}\n`)
    for (const [load, domain, operation] of cases) {
      fs.writeFileSync(join(store, `${domain}.mts`), `export function ${operation}() { return ${JSON.stringify([name, domain])} }\n`)
      const { store: selected, url } = await load()
      assert.deepEqual(selected[operation](), [name, domain])
      assert.equal(url, connection)
    }
    const current = join(program, 'packages/host/hep-context/contracts/program-io.ts')
    fs.mkdirSync(dirname(current), { recursive: true })
    fs.writeFileSync(current, 'export {}')
    for (const [load, , , entry] of cases) {
      await assert.rejects(load(), { message: `业务控制 PostgreSQL 公开入口未声明：./${entry}` })
    }
  }
  const incomplete = join(root, 'incomplete'), config = platformEnvPath(incomplete)
  fs.mkdirSync(dirname(config), { recursive: true })
  fs.writeFileSync(config, `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${join(incomplete, 'connection.fixture')}\n`)
  process.env.HEP_ROOT = incomplete
  for (const [load, domain] of cases) {
    await assert.rejects(load(), new RegExp(`历史.*入口缺失.*${domain}\\.mts`))
  }
})

test('H04 外接权威只在配置缺失或开关关闭时允许文件状态', async t => {
  const { externalBusinessAuthorityLocation } = await import('@harness-engineering-platform/hep-business-control/postgres-authority')
  const root = fixture(t), config = platformEnvPath(root), connection = join(root, 'connection.fixture')
  assert.equal(externalBusinessAuthorityLocation(root), undefined)
  fs.mkdirSync(config, { recursive: true })
  assert.throws(() => externalBusinessAuthorityLocation(root), /配置文件无法读取/)
  fs.rmdirSync(config)
  fs.writeFileSync(config, 'HEP_BUSINESS_CONTROL_PG_ENABLED=invalid\n')
  assert.throws(() => externalBusinessAuthorityLocation(root), /C-CFG-01.*HEP_BUSINESS_CONTROL_PG_ENABLED/)

  fs.writeFileSync(config, 'HEP_BUSINESS_CONTROL_PG_ENABLED=false\n')
  assert.equal(externalBusinessAuthorityLocation(root), undefined)
  fs.writeFileSync(config, 'HEP_BUSINESS_CONTROL_PG_ENABLED=true\nHEP_INSTANCE_PG_ENABLED=false\n')
  assert.throws(() => externalBusinessAuthorityLocation(root), /使用业务控制 PostgreSQL 权威前须配置实例登记与连接文件/)
  fs.writeFileSync(config, 'HEP_BUSINESS_CONTROL_PG_ENABLED=true\nHEP_INSTANCE_PG_ENABLED=true\n')
  assert.throws(() => externalBusinessAuthorityLocation(root), /使用业务控制 PostgreSQL 权威前须配置实例登记与连接文件/)

  fs.writeFileSync(config, `HEP_BUSINESS_CONTROL_PG_ENABLED=true\nHEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${connection}\n`)
  assert.deepEqual(externalBusinessAuthorityLocation(root), { root, url: connection })
})

test('H04 外接权威配置链接失去目标时拒绝切回文件状态', async t => {
  const { externalBusinessAuthorityLocation } = await import('@harness-engineering-platform/hep-business-control/postgres-authority')
  const root = fixture(t), config = platformEnvPath(root)
  const target = join(root, 'install-configuration'), url = join(root, 'connection.fixture')
  fs.mkdirSync(dirname(config), { recursive: true })
  fs.writeFileSync(target, `HEP_BUSINESS_CONTROL_PG_ENABLED=true\nHEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${url}\n`)
  fs.symlinkSync(target, config)
  assert.deepEqual(externalBusinessAuthorityLocation(root), { root, url })
  fs.unlinkSync(target)
  assert.throws(() => externalBusinessAuthorityLocation(root), /配置文件无法读取/)
})

test('H04 按所选程序根的 H14 声明装载日程与审计，现代审计只传权限事件', async t => {
  const { businessPermissionAuditStore, nativeScheduleAuthorityStore } = await import('@harness-engineering-platform/hep-business-control/postgres-authority')
  const root = fixture(t), before = process.env.HEP_ROOT
  t.after(() => {
    if (before === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = before
  })
  const loaders = [['business-permission-audit', businessPermissionAuditStore], ['native-schedule', nativeScheduleAuthorityStore]]
  const entries = loaders.map(([name]) => name)
  const declared = Object.fromEntries(entries.map(name => ['./' + name, './contracts/' + name + '.ts']))
  const config = program => {
    const url = join(program, 'connection.fixture')
    const file = platformEnvPath(program)
    fs.mkdirSync(dirname(file), { recursive: true })
    fs.writeFileSync(file, `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${url}\n`)
    return url
  }
  const modern = join(root, 'modern'), legacy = join(root, 'legacy')
  const accepted = { id: 'terminal-read', at: '2026-11-24T00:00:00Z', action: 'read', outcome: 'completed', restrictionVersion: 1 }
  const allowed = { ...accepted, id: 'allowed-read', outcome: 'allowed' }
  const other = { ...accepted, id: 'other-action', action: 'session:create' }
  const events = [allowed, other, accepted]
  for (const program of [modern, legacy]) {
    const url = config(program), pkg = join(program, 'packages/host/hep-persistence-postgres'), old = join(program, 'packages/tooling/hep-deploy/platform-support/store')
    fs.mkdirSync(join(pkg, 'contracts'), { recursive: true })
    fs.mkdirSync(old, { recursive: true })
    fs.writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: program === modern ? declared : {} }))
    fs.writeFileSync(join(old, 'business-permission-audit.mts'), 'export function appendReplicaPermissionAudit(root, url, binding, events) { return events.map(event => "legacy-" + event.id) }')
    fs.writeFileSync(join(old, 'native-schedule.mts'), 'export function useNativeScheduleAdmission() { return false }')
    if (program === modern) {
      fs.writeFileSync(join(pkg, 'contracts/business-permission-audit.ts'), 'export function appendPermissionAuditEvents(root, url, binding, events) { return events.map(event => event.id) }')
      fs.writeFileSync(join(pkg, 'contracts/native-schedule.ts'), 'export function useNativeScheduleAdmission() { return true }')
    }
    process.env.HEP_ROOT = program
    const audit = await businessPermissionAuditStore(), schedule = await nativeScheduleAuthorityStore()
    assert.equal(audit.url, url)
    assert.equal(schedule.url, url)
    assert.equal(await schedule.store.useNativeScheduleAdmission(), program === modern)
    assert.deepEqual(await audit.store.appendReplicaPermissionAudit(root, url, {}, events),
      program === modern ? [accepted.id] : events.map(event => 'legacy-' + event.id))
  }

  const broken = join(root, 'broken'), pkg = join(broken, 'packages/host/hep-persistence-postgres')
  config(broken)
  fs.mkdirSync(pkg, { recursive: true })
  const legacySupport = join(broken, 'packages/tooling/hep-deploy/platform-support')
  fs.mkdirSync(dirname(legacySupport), { recursive: true })
  fs.symlinkSync(join(legacy, 'packages/tooling/hep-deploy/platform-support'), legacySupport, 'dir')
  process.env.HEP_ROOT = broken
  const manifest = join(pkg, 'package.json')
  fs.writeFileSync(manifest, JSON.stringify({ type: 'module', exports: declared }))
  for (const [name, load] of loaders) {
    await assert.rejects(load(), new RegExp(`公开入口缺失.*${name}\\.ts`))
  }
  fs.mkdirSync(join(pkg, 'contracts'))
  for (const name of entries) fs.writeFileSync(join(pkg, 'contracts', name + '.ts'), 'export const unsupported = true')
  for (const [, load] of loaders) await assert.rejects(load(), /缺少.*入口/)
  fs.writeFileSync(manifest, JSON.stringify({ exports: Object.fromEntries(entries.map(name => ['./' + name, './unregistered.ts'])) }))
  for (const [, load] of loaders) await assert.rejects(load(), /声明|入口/)
  fs.unlinkSync(manifest)
  fs.symlinkSync(join(broken, 'lost-manifest.json'), manifest)
  for (const [, load] of loaders) await assert.rejects(load(), /入口越界/)
})
