import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { platformSupportSources, pluginCatalogSourcePath, programPluginCatalogFile, readOptionalProgramPluginCatalog, readProgramPluginCatalog } from '../contracts/plugin-catalog.ts'

const historical = 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'
const manifest = 'packages/host/hep-context/package.json'
const resourceExport = './plugin-catalog-data'
const resourceTarget = './resources/plugin-catalog.json'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-context-plugin-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = name => join(root, name)
  function write(name, data) {
    mkdirSync(dirname(path(name)), { recursive: true })
    writeFileSync(path(name), JSON.stringify(data))
  }
  const declare = (target = resourceTarget) => write(manifest, { exports: { [resourceExport]: target } })
  return { root, path, write, declare }
}

test('现行目录由 H01 声明并且可以脱离历史地址读取', t => {
  const f = fixture(t)
  const catalog = { nodes: [], packages: {} }
  f.declare()
  f.write(pluginCatalogSourcePath, catalog)
  assert.equal(programPluginCatalogFile(f.root), f.path(pluginCatalogSourcePath))
  assert.deepEqual(readProgramPluginCatalog(f.root), catalog)
})

test('历史程序根从自己保留的实体目录读取', t => {
  const f = fixture(t)
  const catalog = { nodes: [], packages: { legacy: 'packages/tooling/hep-deploy/platform-support/plugin' } }
  f.write(manifest, { exports: { './plugin-catalog': './contracts/plugin-catalog.ts' } })
  f.write(historical, catalog)
  assert.equal(programPluginCatalogFile(f.root), f.path(historical))
  assert.deepEqual(readProgramPluginCatalog(f.root), catalog)
})

test('可选调用允许程序根确实没有目录', t => {
  const f = fixture(t)
  assert.equal(readOptionalProgramPluginCatalog(f.root), undefined)
  assert.throws(() => readProgramPluginCatalog(f.root), /缺少插件目录/)
})

test('现行缺件或错误声明不会回退到历史地址', t => {
  const f = fixture(t)
  f.write(historical, { nodes: [], packages: {} })
  f.declare()
  assert.throws(() => readOptionalProgramPluginCatalog(f.root), /公开入口缺失/)
  f.declare('./resources/missing.json')
  assert.throws(() => readOptionalProgramPluginCatalog(f.root), /公开入口声明无效/)
})

test('现行资源必须声明并且必须是所属程序根内的实体文件', t => {
  const f = fixture(t)
  f.write(pluginCatalogSourcePath, { nodes: [], packages: {} })
  assert.throws(() => programPluginCatalogFile(f.root), /公开入口未声明/)
  f.declare()
  f.write(historical, { nodes: [], packages: {} })
  rmSync(f.path(pluginCatalogSourcePath))
  symlinkSync(f.path(historical), f.path(pluginCatalogSourcePath))
  assert.throws(() => programPluginCatalogFile(f.root), /插件目录越界/)
})

test('现行读取只使用声明的目录且不读取旧兼容地址', t => {
  const f = fixture(t)
  const catalog = { nodes: [], packages: { modern: 'packages/host/hep-context' } }
  f.declare()
  f.write(pluginCatalogSourcePath, catalog)
  f.write(historical, { nodes: [], packages: { legacy: 'packages/tooling/hep-deploy/platform-support/plugin' } })
  assert.deepEqual(readProgramPluginCatalog(f.root), catalog)
})

test('三个旧兼容制品使用所属插件的公开源，旧聚合源码已退出', () => {
  const program = fileURLToPath(new URL('../../../../', import.meta.url))
  const sources = new Map(platformSupportSources(program).map(entry => [entry.entry, entry]))
  const expected = {
    'runtime-mcp-client': 'packages/host/hep-mcp/contracts/native-client-loader.ts',
    'mcp-workspace': 'packages/host/hep-mcp/contracts/mcp-configuration-scope.ts',
    'business-mcp-access': 'packages/host/hep-business-control/src/mcp-access.ts',
  }
  for (const [name, file] of Object.entries(expected)) {
    assert.equal(relative(program, sources.get('support-' + name).forward[0].source), file)
    assert.equal(lstatSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/src/support', name + '.ts'), { throwIfNoEntry: false }), undefined)
  }
})

test('历史程序根使用自己声明的兼容制品和原始源码布局', t => {
  const f = fixture(t)
  f.write('packages/tooling/hep-deploy/platform-support/plugin/package.json', { exports: { './runtime-mcp-client': './lib/support-runtime-mcp-client.js' } })
  assert.deepEqual(platformSupportSources(f.root), [{
    specifier: '@harness-engineering-platform/harness-platform/runtime-mcp-client',
    entry: 'support-runtime-mcp-client',
    source: f.path('packages/tooling/hep-deploy/platform-support/plugin/src/support/runtime-mcp-client.ts'),
  }])
})
