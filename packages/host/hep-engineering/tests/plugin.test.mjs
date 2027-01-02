import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { inspectMigrationSource, readMigrationSource } from '@harness-engineering-platform/hep-engineering/migration-source'
import * as plugin from '../lib/index.js'

test('engineering 装载、权限边界及卸载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-engineering-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })
  ctx.provide('platformAssets', { forManagement() { throw new Error('试验中拒绝资产访问') } })
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformEngineering')
  assert.ok(service)
  assert.throws(() => service.forManagement(undefined, signal), /试验中拒绝资产访问/)
  await fiber.dispose()
  assert.equal(ctx.get('platformEngineering'), undefined)
})

test('工程服务跟随持久化重载并在卸载后拒绝已有句柄', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-engineering-persistence-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })
  ctx.provide('platformAssets', { forManagement: () => ({}) })
  const engineering = ctx.plugin(plugin)
  await engineering.await()
  const access = ctx.get('platformEngineering').forManagement(undefined, new AbortController().signal)
  assert.deepEqual((await access.inspectMigration({ source: { kind: 'text', text: '固定资料', filename: 'notes.md' } })).frameworks, [])
  await assert.rejects(access.readEngineeringOperation('fixture'), { code: 'unavailable' })

  const installPersistence = goal => ctx.plugin({ apply(child) {
    const plan = JSON.stringify({ kind: 'improvement', goal })
    child.provide('platformPersistence', { engineeringOperations: () => ({ read: async id => ({
      operation_id: id, plan_text: plan, plan_sha256: createHash('sha256').update(plan).digest('hex'), applying_at: null, applied_at: null,
    }) }) })
  } })
  const first = installPersistence('一')
  await first.await()
  assert.equal((await access.readEngineeringOperation('fixture')).plan.goal, '一')
  await first.dispose()
  await assert.rejects(access.readEngineeringOperation('fixture'), { code: 'unavailable' })
  const second = installPersistence('二')
  await second.await()
  assert.equal((await access.readEngineeringOperation('fixture')).plan.goal, '二')
  await engineering.dispose()
  await assert.rejects(access.readEngineeringOperation('fixture'), { code: 'unavailable' })
})

test('工程 RPC 保留动作、参数和旧入口资产访问', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-engineering-rpc-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const peer = { principal: { kind: 'owner' } }, signal = AbortSignal.timeout(5000)
  const operations = {
    'inspect-migration': 'inspectMigration', 'read-migration': 'readMigration', 'prepare-migration': 'prepareMigration',
    'apply-migration': 'applyMigration', 'prepare-fusion': 'prepareFusion', 'apply-fusion': 'applyFusion',
    'prepare-improvement': 'prepareImprovement', status: 'readEngineeringOperation',
  }
  let offered = 0
  const request = plugin.createEngineeringRequest(root, (receivedPeer, receivedSignal) => {
    assert.equal(receivedPeer, peer)
    assert.equal(receivedSignal, signal)
    offered++
    return Object.fromEntries([...Object.values(operations), 'previewBuild'].map(method => [method, payload => ({ method, payload })]))
  })
  const body = { operation_id: 'test-operation', path: 'target.md' }
  for (const [action, method] of Object.entries(operations)) {
    assert.deepEqual(await request(`engineering/${action}`, body, signal, peer),
      { ok: true, value: { method, payload: action === 'status' ? body.operation_id : body } })
  }
  assert.deepEqual(await request('assets/build-preview', undefined, signal, peer), { ok: true, value: { method: 'previewBuild', payload: {} } })
  const error = (code, message, details = {}) => ({ ok: false, error: { code, message, details } })
  assert.deepEqual(await request('assets/build', {}, signal, peer), error('invalid_request', '缺少 experiment_id'))
  assert.deepEqual(await request('engineering/status', [], signal, peer), error('invalid_request', '请求参数必须是对象'))
  assert.deepEqual(await request('engineering/status', body, AbortSignal.abort(), peer), error('aborted', '智能体操作已取消'))
  assert.deepEqual(await request('engineering/unlisted', body, signal, peer), error('not_found', '未知工程操作'))
  assert.equal(offered, 10)
  const fallback = plugin.createEngineeringRequest(root, undefined, (receivedPeer, receivedSignal) => {
    assert.equal(receivedPeer, peer)
    assert.equal(receivedSignal, signal)
    return {}
  })
  const inspected = await fallback('engineering/inspect-migration', { source: { kind: 'text', text: '夹具资料', filename: 'notes.md' } }, signal, peer)
  assert.equal(inspected.ok, true, JSON.stringify(inspected))
  assert.deepEqual(inspected.value.frameworks, [])
})

test('工程 RPC 随 Web 装配，保留管理权限与通知并在卸载时取消请求', { timeout: 10000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-engineering-web-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const routes = new Map(), notifications = []
  const attached = Promise.withResolvers(), waiting = Promise.withResolvers()
  const signal = AbortSignal.timeout(5000)
  const owner = { principal: { kind: 'owner' }, signal }, external = { principal: { kind: 'external' }, signal }
  registerAuthenticatedUser(owner, () => 'fixture-owner')
  let currentSignal
  ctx.provide('platformContext', { dataRoot: root })
  ctx.provide('platformAssets', { forManagement(peer, requestSignal) {
    assert.equal(peer, owner)
    currentSignal = requestSignal
    return {}
  } })
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  ctx.provide('platformWeb', {
    notify: domains => notifications.push(domains),
    register(child, route, request) {
      child.effect(() => {
        routes.set(route, request)
        attached.resolve()
        return () => routes.delete(route)
      })
    },
  })
  await attached.promise
  const request = routes.get('engineering')
  assert.equal(typeof request, 'function')
  const externalLegacy = await request('legacy/inspect', {}, signal, external)
  const legacy = await plugin.createEngineeringRequest(root)('legacy/inspect', {}, signal, owner)
  assert.equal(legacy.error?.code, 'not_found')
  assert.equal(externalLegacy.error?.code, 'forbidden')
  await mkdir(join(root, 'config'))
  await writeFile(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [] }))
  assert.deepEqual(await request('engineering/status', {}, signal, external),
    { ok: false, error: { code: 'forbidden', message: '平台管理操作要求已认证的管理身份', details: {} } })
  assert.deepEqual(notifications, [])

  const persisted = ctx.plugin({ apply(child) {
    child.provide('platformPersistence', { engineeringOperations: () => ({ async read(id) {
      if (id === 'waiting') {
        const active = currentSignal
        waiting.resolve(active)
        await new Promise(resolve => active.addEventListener('abort', resolve, { once: true }))
        active.throwIfAborted()
      }
      const plan_text = JSON.stringify({ kind: 'improvement', goal: '已装载持久记录' })
      return { operation_id: id, plan_text, plan_sha256: createHash('sha256').update(plan_text).digest('hex'), applying_at: null, applied_at: null }
    } }) })
  } })
  await persisted.await()
  const result = await request('engineering/status', { operation_id: 'fixture' }, signal, owner)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.plan.goal, '已装载持久记录')
  assert.deepEqual(notifications, [['agents', 'catalog']])
  const pending = request('engineering/status', { operation_id: 'waiting' }, signal, owner)
  const active = await waiting.promise
  await fiber.dispose()
  assert.equal(routes.has('engineering'), false)
  assert.equal(active.aborted, true)
  assert.deepEqual(await pending, { ok: false, error: { code: 'unavailable', message: '工程服务已卸载', details: {} } })
})

test('取消迁入来源不会留下可见快照', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-engineering-inspection-abort-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const original = join(root, 'original.txt')
  await writeFile(original, '固定来源资料')

  await t.test('进入前取消的文本来源', async () => {
    const signal = AbortSignal.abort()
    await assert.rejects(inspectMigrationSource(root, { source: { kind: 'text', text: '等待确认' } }, signal), { code: 'aborted' })
    assert.deepEqual(await readdir(root), ['original.txt'])
  })
  await t.test('读取 Git 附属信息时取消的本机来源', async () => {
    const controller = new AbortController()
    const inspection = inspectMigrationSource(root, { source: { kind: 'local', path: original } }, controller.signal)
    controller.abort()
    await assert.rejects(inspection, { code: 'aborted' })
    assert.deepEqual(await readdir(root), ['original.txt'])
  })
})

test('TAR 清点保留 PAX 和 GNU 长路径并绑定原档摘要', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-engineering-tar-names-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = join(root, 'input'), relative = `notes/${'source-'.repeat(16)}details.md`
  const content = '固定来源资料\n'
  await mkdir(join(input, 'notes'), { recursive: true })
  await writeFile(join(input, relative), content)

  for (const format of ['pax', 'gnu']) {
    await t.test(format, async () => {
      const path = join(root, format + '.tar')
      execFileSync('tar', [`--format=${format}`, '-cf', path, '-C', input, relative])
      const source = await inspectMigrationSource(root, { source: { kind: 'archive', path } })
      assert.equal(source.provenance.path, path)
      assert.equal(source.provenance.archive_sha256, createHash('sha256').update(await readFile(path)).digest('hex'))
      assert.deepEqual(source.entries.map(entry => entry.path), [relative])
      assert.equal(readMigrationSource(root, { source_id: source.source_id, fingerprint: source.fingerprint, path: relative }).content, content)
    })
  }
})
