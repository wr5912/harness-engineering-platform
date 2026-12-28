import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { overrideProgramRoot } from '../../support/testkit.mts'

const program = new URL('../../../', import.meta.url)
const sources = registerProgramPluginSources(program)
test.after(() => sources.deregister())
const require = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', program))
const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
const plugin = await import('@harness-engineering-platform/hep-instances')
const { instanceStateRoot } = await import('@harness-engineering-platform/hep-context/paths')

test('H07 仅向宿主提供本次在途 SDK 登记的固定镜像 ID', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-runtime-image-'))
  const assetRoot = join(root, 'data'), programRoot = join(root, 'program')
  mkdirSync(programRoot)
  const restore = overrideProgramRoot(programRoot)
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); restore(); rmSync(root, { recursive: true, force: true }) })
  ctx.provide('platformContext', { dataRoot: assetRoot, describe: () => ({ dataRoot: assetRoot, programRoot }) })
  ctx.provide('platformPersistence', { instances: {} })
  await ctx.plugin(plugin).await()
  const service = ctx.get('platformInstanceDirectory')
  const name = 'fixture-sdk', operationId = 'fixture-current', workspaceId = 'workspace-sdk-fixture', agentId = 'fixture-agent'
  const imageId = 'sha256:' + 'a'.repeat(64), replacement = 'sha256:' + 'b'.repeat(64)
  const directory = join(instanceStateRoot(assetRoot), name)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const control = { access_mode: 'authenticated', identity_mode: 'published', runtime_generation: operationId,
    sdk_machine_subject_id: 'fixture-machine', source_digest: 'sha256:' + 'c'.repeat(64),
    provider_bindings: { authentication: 'local-identity', identityTrust: 'local-trust' } }
  const row = { name, agent_id: agentId, profile: 'sdk', workspace_id: workspaceId, asset_root: assetRoot, instance_id: 'fixture-incarnation',
    source_id: `business:${agentId}`, source_ref: `git:${'a'.repeat(40)}`, status: 'starting', sdk_operation_id: operationId,
    business_control: control, image_id: imageId, image_tag: 'fixture-runtime:latest' }
  const save = overrides => writeFileSync(join(directory, 'instance.json'), JSON.stringify({ ...row, ...overrides }))
  const read = (id = operationId) => service.readSdkRuntimeImage(name, id)
  assert.equal(await read(), undefined)
  save()
  assert.equal(await read(), imageId)
  const machine = await service.readSdkMachine(name, operationId)
  assert.equal(machine.scope.operationId, operationId)
  assert.equal(JSON.stringify(machine).includes(imageId), false)
  assert.equal(await read('fixture-stale'), undefined)

  save({ status: 'running', image_id: replacement })
  assert.equal(await read(), replacement)
  for (const overrides of [
    { status: 'stopped' }, { status: 'stopping' }, { profile: 'web' }, { workspace_id: 'workspace-other' },
    { asset_root: root }, { sdk_operation_id: 'fixture-replacement' },
    { business_control: { ...control, runtime_generation: 'fixture-stale' } },
    { business_control: { ...control, source_digest: null } },
    { image_id: undefined }, { image_id: row.image_tag }, { image_id: imageId.toUpperCase() },
  ]) {
    save(overrides)
    assert.equal(await read(), undefined, JSON.stringify(overrides))
  }

  const newOperation = 'fixture-replacement'
  save({ sdk_operation_id: newOperation, business_control: { ...control, runtime_generation: newOperation }, image_id: replacement })
  assert.equal(await read(), undefined)
  assert.equal(await read(newOperation), replacement)
})
