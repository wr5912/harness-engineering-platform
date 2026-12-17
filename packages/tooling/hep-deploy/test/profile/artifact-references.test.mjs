import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pluginCatalogSourcePath } from '../../../../host/hep-context/contracts/plugin-catalog.ts'
import { unresolvedManagementArtifactReferences } from '../../profile/artifact-references.mts'

const platformPackage = '@harness-engineering-platform/harness-platform'
const compatibility = platformPackage + '/runtime-mcp-client'
const supportOutput = 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-runtime-mcp-client.js'
const manager = 'packages/host/hep-mcp'
const clientCore = manager + '/lib/client-core.js'
const runtime = 'packages/runtime/hep-business-feedback'
const runtimeWorker = runtime + '/lib/evidence.js'
const supportChunk = 'packages/tooling/hep-deploy/platform-support/plugin/lib/chunk-fixture.js'

function fixture(t, current = true) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-artifact-references-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, contents) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents))
    return file
  }
  const nodes = [
    { id: 'H03', name: 'hep-mcp', directory: manager },
    { id: 'R03', name: 'hep-business-feedback', directory: runtime, privateNodeEntries: ['evidence'] },
  ].map(({ id, name, directory, privateNodeEntries }) => ({ id, name, package: `@harness-engineering-platform/${name}`,
    source: directory + '/src/index.ts', output: directory + '/lib/index.js', privateNodeEntries }))
  write(current ? pluginCatalogSourcePath : 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json', {
    nodes, packages: { [nodes[0].package]: manager, [nodes[1].package]: runtime },
  })
  if (current) write('packages/host/hep-context/package.json', {
    exports: { './plugin-catalog-data': './resources/plugin-catalog.json' },
  })
  write(manager + '/package.json', { exports: { './client-core': './lib/client-core.js' } })
  write(runtime + '/package.json', { exports: { '.': './lib/index.js' } })
  write('packages/tooling/hep-deploy/platform-support/plugin/package.json', { name: platformPackage, exports: { './runtime-mcp-client': './lib/support-runtime-mcp-client.js' } })
  write(supportOutput, 'export const legacyClient = true')
  const link = join(root, 'node_modules', platformPackage)
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(join(root, 'packages/tooling/hep-deploy/platform-support/plugin'), link, 'dir')
  return {
    root, write,
    stage: (path, source) => [join(root, path), write('stage/' + path, source)],
  }
}

test('现行候选挡住 Node 公开入口、运行时 Worker 和共享 chunk 的兼容聚合依赖', t => {
  const f = fixture(t)
  const relativeSupport = './support-runtime-mcp-client.js'
  const staged = new Map([
    f.stage(clientCore, `export { legacyClient } from ${JSON.stringify(compatibility)}`),
    f.stage(runtimeWorker, `import(${JSON.stringify(compatibility)})`),
    f.stage(supportChunk, `require(${JSON.stringify(relativeSupport)})`),
  ])
  assert.deepEqual(unresolvedManagementArtifactReferences(f.root, staged), [
    `${clientCore} → ${compatibility} (RETIRED_AGGREGATE_EXPORT)`,
    `${runtimeWorker} → ${compatibility} (RETIRED_AGGREGATE_EXPORT)`,
    `${supportChunk} → ${relativeSupport} (RETIRED_AGGREGATE_EXPORT)`,
  ])
})

test('现盘旧 Node 入口仍可解析，候选中的注释和普通 chunk 导入通过', t => {
  const f = fixture(t)
  const source = `export { legacyClient } from ${JSON.stringify(compatibility)}`
  const installed = f.write(clientCore, source)
  assert.equal(createRequire(installed).resolve(compatibility), join(f.root, supportOutput))
  assert.deepEqual(unresolvedManagementArtifactReferences(f.root), [])
  const staged = new Map([
    f.stage(clientCore, `// ${source}\nexport const note = ${JSON.stringify(compatibility)}`),
    f.stage('packages/tooling/hep-deploy/platform-support/plugin/lib/entry-fixture.js', 'export * from "./chunk-fixture.js"'),
    f.stage(supportChunk, 'export const result = true'),
  ])
  assert.deepEqual(unresolvedManagementArtifactReferences(f.root, staged), [])
})

test('历史程序根的候选仍使用其兼容聚合公开入口', t => {
  const f = fixture(t, false)
  const source = `export { legacyClient } from ${JSON.stringify(compatibility)}`
  const staged = new Map([f.stage(clientCore, source)])
  assert.equal(createRequire(join(f.root, clientCore)).resolve(compatibility), join(f.root, supportOutput))
  assert.deepEqual(unresolvedManagementArtifactReferences(f.root, staged), [])
})
