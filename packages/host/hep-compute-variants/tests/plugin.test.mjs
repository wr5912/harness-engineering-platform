import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'

function variantRepository(t, root) {
  const repository = join(root, 'business-agents'), agent = join(repository, 'agents/alpha')
  const environment = { HEP_ROOT: root, HARNESS_PROGRAM_ROOT: root, HARNESS_BUSINESS_AGENTS_ROOT: repository }
  const previous = Object.keys(environment).map(key => [key, process.env[key]])
  Object.assign(process.env, environment)
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  mkdirSync(agent, { recursive: true })
  mkdirSync(join(root, 'config'))
  writeFileSync(join(repository, 'manifest.yaml'), 'schema_version: 1\nagents:\n- {agent_id: alpha, path: agents/alpha, status: active}\n')
  const git = args => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: repository, encoding: 'utf8' })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return result.stdout.trim()
  }
  git(['init', '-b', 'main']); git(['add', 'manifest.yaml']); git(['commit', '-m', '准备工作区测试登记'])
  return { agent, git, commit: git(['rev-parse', 'HEAD']) }
}

test('H16 冷声明的参数错误与 H02 公开资产错误使用同一构造器', async () => {
  const { AssetOperationError } = await import('@harness-engineering-platform/hep-assets/asset-error')
  const { variantDeclarationReader } = await import('@harness-engineering-platform/hep-compute-variants/declarations')
  const { containedResearchPath } = await import('@harness-engineering-platform/hep-assets/asset-files')
  assert.throws(() => variantDeclarationReader(AssetOperationError).tier('high'), AssetOperationError)
  assert.throws(() => containedResearchPath(tmpdir(), '..'), AssetOperationError)
})

test('compute-variants 装载、权限边界及卸载', async t => {
  const plugin = await import('@harness-engineering-platform/hep-compute-variants')
  const { AssetOperationError } = await import('@harness-engineering-platform/hep-assets/asset-error')
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-compute-variants-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  const business = { principal: { kind: 'business' } }
  const owner = { principal: { kind: 'owner' } }
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })
  ctx.provide('platformAssets', {
    forManagement(peer) {
      if (peer?.principal.kind !== 'owner') throw new Error('试验中拒绝资产访问')
      return {}
    },
  })
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformComputeVariants')
  assert.ok(service)
  assert.throws(() => service.forManagement(business, signal), /试验中拒绝资产访问/)
  const authorized = service.forManagement(owner, signal)
  assert.throws(() => authorized.generationStatus('absent-request', 'local-session'),
    error => error instanceof AssetOperationError && error.code === 'not_found')
  const controller = new AbortController()
  const cancelled = service.forManagement(owner, controller.signal)
  controller.abort(new Error('测试请求已取消'))
  assert.throws(() => cancelled.generationStatus('absent-request', 'local-session'), /测试请求已取消/)
  await fiber.dispose()
  assert.equal(ctx.get('platformComputeVariants'), undefined)
  assert.throws(() => authorized.generationStatus('absent-request', 'local-session'), /算力变体服务已卸载/)
})

test('H16 管理请求保留完整动作、登记确认及训练接入回执', async t => {
  const { createComputeVariantRequest } = await import('@harness-engineering-platform/hep-compute-variants')
  const root = await mkdtemp(join(tmpdir(), 'hep-compute-variant-request-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  variantRepository(t, root)
  let changes = 0
  const request = createComputeVariantRequest(root, () => { changes++ })
  const signal = new AbortController().signal
  assert.deepEqual(await request('compute-variants/list', undefined, signal), { ok: true, value: { variants: [], errors: {} } })
  assert.equal((await request('compute-variants/list', [], signal)).error.code, 'invalid_request')
  assert.equal((await request('compute-variants/resolve', {}, signal)).error.code, 'invalid_source')
  assert.equal((await request('compute-variants/register', {}, signal)).error.code, 'confirmation_required')
  assert.equal((await request('compute-variants/rename', {}, signal)).error.code, 'invalid_request')
  assert.equal((await request('compute-variants/unknown', {}, signal)).error.code, 'not_found')
  assert.deepEqual((await request('training-servers/list', {}, signal)).value.servers, [])
  assert.equal((await request('training-servers/probe', {}, signal)).error.code, 'invalid_request')
  assert.equal((await request('training-servers/unknown', {}, signal)).error.code, 'method_not_found')
  assert.equal((await request('training-servers/list', {}, AbortSignal.abort())).error.code, 'aborted')
  assert.equal(changes, 0)
})

test('H16 管理路由核对身份、保持通知次数，资产视图绑定工作区和生命周期', async t => {
  const plugin = await import('@harness-engineering-platform/hep-compute-variants')
  const root = await mkdtemp(join(tmpdir(), 'hep-compute-native-request-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const fixture = variantRepository(t, root)
  const id = 'VAR-local-001', sourceId = `business:alpha/variants/${id}@${fixture.commit}`
  const path = join(fixture.agent, 'variants', id, 'variant.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ schema_version: 1, id, agent_id: 'alpha', variant_name: '当前变体', compute_tier: 'low',
    source_commit: fixture.commit, parent_commit: 'a'.repeat(40) }))
  fixture.git(['add', '.']); fixture.git(['commit', '-m', '准备算力变体声明'])
  writeFileSync(join(root, 'config/business-access.json'), '{"schemaVersion":1,"enabled":true,"agents":[]}')
  const notifications = [], routes = new Map()
  let selectedRoot = root
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: selectedRoot, programRoot: root }) })
  ctx.provide('platformAssets', {})
  ctx.provide('platformWeb', {
    notify: domains => notifications.push(domains),
    register(owner, route, request) {
      routes.set(route, request)
      owner.effect(() => () => { routes.delete(route) })
    },
  })
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const route = routes.get('computeVariants'), view = ctx.get('platformAssetVariantView')
  assert.equal(typeof route, 'function')
  assert.equal(typeof view, 'function')
  const signal = AbortSignal.timeout(5000), owner = { principal: { kind: 'owner' } }
  const call = (action, body, selected = owner) => route(action, body, signal, selected)
  assert.equal((await call('compute-variants/list', {}, { principal: { kind: 'business' } })).error.code, 'forbidden')
  const listed = await call('compute-variants/list', {})
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.deepEqual(view(), { variants: [{ source_id: sourceId, agent_id: 'alpha', source_commit: fixture.commit, variant_name: '当前变体' }] })
  assert.equal(notifications.length, 0)
  const rename = { agent_id: 'alpha', variant_id: id, variant_name: '新变体名称', expected_revision: listed.value.variants[0].revision }
  const renamed = await call('compute-variants/rename', rename)
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(view().variants[0].variant_name, rename.variant_name)
  assert.deepEqual(notifications, [['agents', 'catalog'], ['agents', 'catalog']])
  assert.equal((await call('compute-variants/rename', rename)).error.code, 'conflict')
  assert.equal(notifications.length, 3)
  selectedRoot = join(root, 'other')
  assert.throws(view, /工作区已变化/u)
  selectedRoot = root
  assert.throws(() => view(AbortSignal.abort(new Error('取消视图'))), /取消视图/u)

  const training = await call('training-servers/list', {})
  const trainingFile = join(root, 'config/compute-training-servers.json')
  writeFileSync(trainingFile + '.lock', '')
  const saving = call('training-servers/save', { revision: training.value.revision,
    server: { name: '隔离服务器', host: '127.0.0.1', port: 2222, user: 'fixture', workDir: '/training', auth: 'ssh_key', credentialRef: '' } })
  await fiber.dispose()
  assert.equal((await saving).error.code, 'aborted')
  assert.equal(existsSync(trainingFile), false)
  assert.equal(routes.has('computeVariants'), false)
  assert.equal(ctx.get('platformAssetVariantView'), undefined)
  assert.throws(view, /算力变体服务已卸载/u)
  assert.equal((await call('training-servers/list', {})).error.code, 'unavailable')
})
