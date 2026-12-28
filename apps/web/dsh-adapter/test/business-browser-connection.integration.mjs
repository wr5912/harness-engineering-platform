import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { selectedRuntimeImage } from '@harness-engineering-platform/hep-deploy/runtime-image'
import { defaultAssetRoot } from '../../../../packages/host/hep-context/contracts/paths.ts'
import { createBusinessRuntimePatch } from '../../../../packages/runtime/hep-business-runtime/contracts/boot.ts'

const imageIdentity = fileURLToPath(new URL('../../../../packages/runtime/hep-business-runtime/adapter/image-identity.mts', import.meta.url))

test('业务 Profile 的客户端入口进入锁定 DSH 的浏览器启动清单', () => {
  let image = selectedRuntimeImage(defaultAssetRoot())?.id
  if (!image) {
    const resolved = spawnSync(process.env.HEP_NODE ?? process.execPath, [imageIdentity, '--image-metadata'], { encoding: 'utf8' })
    assert.equal(resolved.status, 0, resolved.stderr || resolved.error?.message)
    image = JSON.parse(resolved.stdout).local_image_tag
  }
  const patch = createBusinessRuntimePatch({}, '/business-runtime.js')
  const name = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'business-client-connection').name
  const result = spawnSync('docker', [
    'run', '--rm', '--pull=never', '--network', 'none', '-i',
    '--entrypoint', 'node', image, '--input-type=module', '-',
  ], {
    encoding: 'utf8',
    timeout: 30_000,
    input: `
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { ClientModuleRegistry } from '/opt/dsh/packages/client/modules/lib/index.js'
const baseUrl = 'file:///opt/dsh/apps/cli/package.json'
const require = createRequire(baseUrl)
const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')))
const name = ${JSON.stringify(name)}
const connectionRequire = createRequire('/opt/dsh/packages/client/connection/package.json')
assert.match(connectionRequire.resolve(name), /lib\/index\.js$/)
const ctx = new Context()
ctx.provide('loader', { entries: () => [{ options: { name }, parent: { tree: { ctx: { baseUrl } } }, fiber: {} }] })
const registry = new ClientModuleRegistry(ctx)
const packageName = '@deepseek-ai/dsh-client-connection'
assert.ok(registry.graph().entries.some(entry => entry.id === packageName))
assert.match(registry.clientPath(packageName), /client\.browser\.js$/)
`,
  })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})
