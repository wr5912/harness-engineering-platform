import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { coldAggregateConsumers } from './quality-dependencies.mts'
import { installedAggregateConsumers } from './quality-dependency-artifacts.mts'

test('冷入口只记入实际解析到聚合目录的模块引用', () => {
  const root = '/project'
  const files = new Map([
    ['packages/tooling/archive/zip.mts', [
      "import zip from '../../../packages/tooling/hep-deploy/platform-support/plugin/node_modules/yauzl/index.js'",
      "// import old from '../../../packages/tooling/hep-deploy/platform-support/plugin/node_modules/retired/index.js'",
      "const marker = '../../../packages/tooling/hep-deploy/platform-support/plugin/node_modules/marker/index.js'",
      "import different from '../../../runtime/node_modules/different/index.js'",
    ].join('\n')],
    ['packages/host/hep-compute-variants/tools/check.mts', "import { parse } from '../../../tooling/hep-deploy/platform-support/plugin/node_modules/@fixture/toml/index.js'"],
  ])
  const read = (path: string) => files.has(path) ? Buffer.from(files.get(path)!) : undefined
  assert.deepEqual(coldAggregateConsumers({ root, read, allFiles: [...files.keys()] }, join(root, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')), new Set(['yauzl', '@fixture/toml']))
})

test('选中原生包的 peer 和客户端公开制品消费真实供给，局部和未选中依赖保留发现', t => {
  const provider = join(mkdtempSync(join(tmpdir(), 'hep-quality-deps-')), 'node_modules')
  t.after(() => rmSync(dirname(provider), { recursive: true, force: true }))
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const installed = (root: string, name: string, client?: string, peerDependencies = {}) => {
    const path = join(root, name)
    const exports = { '.': './lib/index.js', ...(client ? { './client': './lib/client.js' } : {}) }
    write(join(path, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', exports, peerDependencies }))
    write(join(path, 'lib/index.js'), 'export {}')
    if (client) write(join(path, 'lib/client.js'), client)
    return path
  }
  const names = new Set(['fixture-peer', 'fixture-theme', 'fixture-local', 'fixture-unused', 'fixture-store', 'fixture-other-loader'])
  for (const name of names) installed(provider, name)
  installed(provider, 'fixture-graph', undefined, { 'fixture-peer': '^1.0.0' })
  const ui = '@deepseek-ai/fixture-ui'
  const client = installed(provider, ui, [
    "import 'fixture-theme'; import 'fixture-local';",
    "window.__ModuleLoader__.load({ factory: require => require('fixture-store') });",
    "otherLoader.load({ factory: require => require('fixture-other-loader') });",
  ].join('\n'))
  installed(join(client, 'node_modules'), 'fixture-local')
  installed(provider, '@deepseek-ai/fixture-unselected', "import 'fixture-unused';")
  assert.deepEqual(installedAggregateConsumers(provider, new Set(['fixture-graph']), new Set([ui]), names),
    new Set(['fixture-peer', 'fixture-theme', 'fixture-store']))
})
