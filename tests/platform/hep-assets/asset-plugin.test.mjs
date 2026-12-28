import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const sources = registerProgramPluginSources(new URL('../../../', import.meta.url))
test.after(() => sources.deregister())
const { Context } = await runtimeModule('@deepseek-ai/cordis')
const plugin = await import('@harness-engineering-platform/hep-assets')

test('assets 装载、权限边界及卸载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-assets-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })

  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformAssets')
  assert.ok(service)
  assert.throws(() => service.forManagement(undefined, signal), /管理身份/)
  await fiber.dispose()
  assert.equal(ctx.get('platformAssets'), undefined)
})

test('资产包的公开入口和已装载服务共享读取、预览和实际写入', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-asset-owner-'))
  const previous = process.env.HARNESS_BUSINESS_AGENTS_ROOT
  delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
  const host = new Context()
  t.after(async () => {
    await host.fiber.dispose()
    if (previous === undefined) delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
    else process.env.HARNESS_BUSINESS_AGENTS_ROOT = previous
    await rm(root, { recursive: true, force: true })
  })
  const data = join(root, 'data'), repository = join(root, 'business-agents')
  const path = 'dsh/workspace/AGENTS.md', id = 'zz-test-asset-owner', source = `business:${id}`
  const asset = join(repository, 'agents', id)
  const evaluation = (caseId, prompt) => `#### ${caseId} 读取台账\n\n**用户输入**\n\n> ${prompt}\n\n**预期**\n\n返回台账。\n`
  const evaluationContent = '# 评测\n\n## 台账\n\n' + evaluation('U-QA-001', '查询\u2028台账')
  await mkdir(data)
  await mkdir(join(asset, 'dsh/workspace'), { recursive: true })
  await mkdir(join(asset, 'dsh/managed'))
  await writeFile(join(repository, 'manifest.yaml'), `agents:\n- {agent_id: ${id}, path: agents/${id}, status: active}\n`)
  await writeFile(join(asset, 'harness.yaml'), `agent: {id: ${id}}\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: ${id}\n  profile_patch: dsh/managed/web.patch.yml\n`)
  await writeFile(join(asset, path), '# 初始说明\n')
  await writeFile(join(asset, 'evaluation.md'), evaluationContent)
  execFileSync('git', ['init', '--quiet'], { cwd: repository })
  execFileSync('git', ['add', '.'], { cwd: repository })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', '初始资产'], { cwd: repository })
  host.provide('platformContext', { dataRoot: data, describe: () => ({ dataRoot: data, programRoot: root }) })
  const routes = new Map()
  host.provide('platformWeb', { assetRoot: data, notify() {}, register(owner, domain, request) {
    owner.effect(() => {
      routes.set(domain, request)
      return () => routes.delete(domain)
    })
  } })
  const fiber = host.plugin(plugin)
  await fiber.await()
  const { createAssetOperations } = await import('@harness-engineering-platform/hep-assets/assets')
  const { businessRead } = await import('@harness-engineering-platform/hep-assets/source')
  const signal = AbortSignal.timeout(5000)
  const operations = createAssetOperations(() => data, signal)
  const principal = { principal: { kind: 'owner' } }
  const native = host.get('platformAssets').forManagement(principal, signal)
  const request = routes.get('agents')
  assert.equal(typeof request, 'function')
  const capabilities = () => request('tasks/capabilities', {}, signal, principal)
  assert.deepEqual((await capabilities()).value.mcp, [])
  const mcp = host.plugin({ apply(ctx) {
    ctx.provide('platformAssetMcpView', { nativeServers: () => [{ id: 'fixture-mcp', enabled: true }] })
  } })
  await mcp.await()
  assert.deepEqual((await capabilities()).value.mcp.map(server => server.id), ['fixture-mcp'])
  await mcp.dispose()
  assert.deepEqual((await capabilities()).value.mcp, [])
  await writeFile(join(data, 'README.md'), '[说明](docs/old.md)\n')
  const documents = await request('documents/inspect', { path: '.' }, signal, principal)
  assert.equal(documents.ok, true)
  assert.equal(documents.value.findings[0].evidence[0].target, 'docs/old.md')
  const deniedDocuments = await request('documents/inspect', { path: '.' }, signal, { principal: { kind: 'guest' } })
  assert.equal(deniedDocuments.error.code, 'forbidden')
  const initial = businessRead(data, source, path)
  const typedDraft = { path: 'dsh/managed/workflow.ts', expected_sha256: null, content: 'export const steps: number = 2\n' }
  const edits = [{ path, expected_sha256: initial.sha256, content: '# 更新说明\n' }, typedDraft]
  const read = await request('business/read', { source, path }, signal, principal)
  assert.deepEqual(read, { ok: true, value: initial })
  const denied = await request('edit/apply', { source_id: source, edits }, signal, { principal: { kind: 'guest' } })
  assert.equal(denied.error.code, 'forbidden')
  const preview = await operations.previewChanges(source, edits)
  assert.equal(preview.dry_run, true)
  assert.equal(native.readFile(source, path).sha256, initial.sha256)
  const invalid = await request('edit/apply', { source_id: source,
    edits: [{ ...typedDraft, content: 'export const steps: =\n' }] }, signal, principal)
  assert.equal(invalid.error.code, 'invalid_request')
  assert.equal(invalid.error.details.checker, 'typescript')
  const caseEdit = { path: 'evaluation.md', expected_sha256: operations.readFile(source, 'evaluation.md').sha256,
    content: evaluationContent + '\n' + evaluation('U-QA-002', '续读台账') }
  const casePreview = await request('edit/preview', { source_id: source, edits: [caseEdit] }, signal, principal)
  assert.equal(casePreview.ok, true)
  const duplicateCase = await request('edit/apply', { source_id: source, edits: [
    { ...caseEdit, content: evaluationContent + '\n' + evaluation('U-QA-002', '查询\ufeff台账') },
  ] }, signal, principal)
  assert.equal(duplicateCase.error.code, 'invalid_request')
  assert.match(duplicateCase.error.message, /业务测试输入重复/)
  assert.equal(operations.readFile(source, 'evaluation.md').content, evaluationContent)
  const applied = await request('edit/apply', { source_id: source, edits }, signal, principal)
  assert.equal(applied.ok, true)
  assert.equal(applied.value.written[0].sha256, preview.written[0].sha256)
  assert.equal(operations.readFile(source, path).content, edits[0].content)
  assert.equal(operations.readFile(source, typedDraft.path).content, typedDraft.content)
  await assert.rejects(() => operations.applyChanges(source, edits), { code: 'conflict' })
  await fiber.dispose()
  assert.equal(routes.has('agents'), false)
  assert.throws(() => native.readFile(source, path), { code: 'unavailable' })
})
