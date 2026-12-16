import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadMcpRegistryWriter } from '@harness-engineering-platform/hep-mcp/postgres-registry'

test('MCP 登记写入从选定的现代或历史程序根加载，损坏的声明与缺件均拒绝', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hep-mcp-registry-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const current = join(directory, 'current'), historical = join(directory, 'historical')
  const packageRoot = root => join(root, 'packages/host/hep-mcp')
  const manifest = (root, exports) => writeFile(join(packageRoot(root), 'package.json'), JSON.stringify({ type: 'module', exports }))
  const entry = './contracts/postgres-registry.ts'
  for (const root of [current, historical]) {
    await mkdir(join(packageRoot(root), 'contracts'), { recursive: true })
    await mkdir(join(root, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
    await writeFile(join(root, 'packages/tooling/hep-deploy/platform-support/store/mcp-credentials.mts'), 'export const saveMcpRegistry = () => ' + JSON.stringify(root))
  }
  const load = async root => (await loadMcpRegistryWriter(root))()
  assert.equal(await load(historical), historical)
  await manifest(historical, {})
  assert.equal(await load(historical), historical)
  await manifest(current, { './postgres-registry': entry })
  await assert.rejects(load(current), /公开入口缺失.*postgres-registry/)
  await writeFile(join(packageRoot(current), entry), 'export const saveMcpRegistry = () => "modern"')
  assert.equal(await load(current), 'modern')
  await manifest(current, { './postgres-registry': './other.ts' })
  await assert.rejects(load(current), /公开入口声明无效/)
  await manifest(historical, { './postgres-registry': entry })
  await writeFile(join(packageRoot(historical), entry), 'export const unrelated = true')
  await assert.rejects(load(historical), /缺少.*写入/)
})

test('现行 MCP 登记漏声明或越界时停止装载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-mcp-registry-invalid-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = join(root, 'packages/host/hep-mcp')
  const manifest = join(owner, 'package.json')
  const entry = join(owner, 'contracts/postgres-registry.ts')
  const legacy = join(root, 'packages/tooling/hep-deploy/platform-support/store/mcp-credentials.mts')
  await mkdir(join(owner, 'contracts'), { recursive: true })
  await mkdir(join(root, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  await writeFile(legacy, 'export const saveMcpRegistry = () => "legacy"')
  await writeFile(entry, 'export const saveMcpRegistry = () => "current"')
  await writeFile(manifest, '{"exports":{}}')
  await assert.rejects(loadMcpRegistryWriter(root), /MCP 登记公开入口未声明.*postgres-registry/)

  await rm(owner, { recursive: true })
  await mkdir(join(root, 'packages/host/hep-context/contracts'), { recursive: true })
  await writeFile(join(root, 'packages/host/hep-context/contracts/program-io.ts'), '')
  await assert.rejects(loadMcpRegistryWriter(root), /MCP 登记公开入口未声明.*postgres-registry/)

  await mkdir(join(owner, 'contracts'), { recursive: true })
  await writeFile(manifest, '{"type":"module","exports":{"./postgres-registry":"./contracts/postgres-registry.ts"}}')
  await symlink(legacy, entry)
  await assert.rejects(loadMcpRegistryWriter(root), /MCP 登记入口越界.*postgres-registry/)
})
