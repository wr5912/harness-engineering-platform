import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { parse } from 'yaml'

test('管理 Profile 通过原生 Loader 装载资产与工程制品，路由、权限和卸载生效', async t => {
  const profileText = await readFile(new URL('../../profile/cordis.patch.yml', import.meta.url), 'utf8')
  const profile = parse(profileText.replace(/\{\{[A-Z_]+\}\}/g, 'runtime-entry'), { logLevel: 'silent' })
  const entries = profile.flatMap(rule => rule.insert ?? [])
  const dataRoot = await mkdtemp(join(tmpdir(), 'hep-management-loader-'))
  const context = new Context()
  t.after(async () => {
    try { await context.fiber.dispose() }
    finally { await rm(dataRoot, { recursive: true, force: true }) }
  })
  const routes = new Map()
  context.provide('platformContext', { dataRoot })
  context.provide('platformWeb', {
    assetRoot: dataRoot,
    notify() {},
    register(owner, domain, request) {
      owner.effect(() => {
        assert.equal(routes.has(domain), false)
        routes.set(domain, request)
        return () => routes.delete(domain)
      })
    },
  })
  await context.plugin(Loader)

  async function mount(id) {
    const entry = entries.find(plugin => plugin.id === id)
    assert.equal(entry?.name, '@harness-engineering-platform/' + id)
    const artifact = fileURLToPath(import.meta.resolve(entry.name))
    assert.ok(artifact.endsWith('/' + id + '/lib/index.js'))
    const loaded = await context.loader.create({ id, name: artifact })
    await context.loader.await()
    assert.equal(context.loader.resolve(loaded).fiber?.state, 2)
    return loaded
  }

  async function unmount(id) {
    const fiber = context.loader.resolve(id).fiber
    context.loader.remove(id)
    await fiber.await()
  }

  const assets = await mount('hep-assets')
  const engineering = await mount('hep-engineering')
  assert.equal(typeof routes.get('engineering'), 'function')
  const owner = { principal: { kind: 'owner' } }
  const guest = { principal: { kind: 'guest' } }
  const signal = AbortSignal.timeout(5000)
  await writeFile(join(dataRoot, 'README.md'), '[说明](missing.md)')
  const documents = await routes.get('agents')('documents/inspect', { path: '.' }, signal, owner)
  assert.equal(documents.ok, true)
  assert.equal(documents.value.findings[0].evidence[0].target, 'missing.md')

  const service = context.get('platformEngineering')
  assert.throws(() => service.forManagement(guest, signal), { code: 'forbidden' })
  const operation = service.forManagement(owner, signal)
  await unmount(engineering)
  assert.equal(context.get('platformEngineering'), undefined)
  assert.equal(routes.has('engineering'), false)
  await assert.rejects(() => operation.previewBuild({}), { code: 'unavailable' })
  await unmount(assets)
  assert.equal(routes.has('agents'), false)
})
