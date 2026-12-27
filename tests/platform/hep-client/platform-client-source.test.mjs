import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { build, browserTestRequire } from '../../../packages/client/hep-platform-client/tests/browser-test-runtime.mjs'
import { client, clientSourceOptions, pluginRoot, programRoot } from './client-bundle-fixture.mjs'

test('当前客户端源码通过 DSH 浏览器加载合同注册并解析依赖', async () => {
  const result = await build(clientSourceOptions)
  const require = browserTestRequire
  const nativeRequire = createRequire(require.resolve('@deepseek-ai/dsh-web-app'))
  const loaderId = '@deepseek-ai/dsh-client-modules'
  const loaderFile = nativeRequire.resolve(loaderId + '/client')
  const { version } = nativeRequire(loaderId + '/package.json')
  const target = { mode: 'queue', pendingQueue: [], load: module => target.pendingQueue.push(module) }
  const browser = { window: { __ModuleLoader__: target } }
  runInNewContext(readFileSync(loaderFile, 'utf8'), browser, { filename: loaderFile })
  assert.equal(target.pendingQueue.length, 1)
  const bootstrap = target.pendingQueue.shift()
  assert.equal(bootstrap.id, loaderId)
  const bootstrapExports = bootstrap.factory(nativeRequire)
  const url = `plugins/??${client.package}/client.js&rev=fixture`, fetched = []
  const staticModules = clientSourceOptions.external.map(id => ({
    id, factory: () => id === '@deepseek-ai/dsh-client-ui-primitives' ? {} : require(id),
  }))
  const loader = bootstrapExports.createClientModuleSystem(target, { id: loaderId, exports: bootstrapExports }, {
    boot: {
      rev: 'fixture', release: { version },
      entries: [{ id: client.package, url, rev: 'fixture', external: clientSourceOptions.external }],
      batches: [{ phase: 'application', url, rev: 'fixture', entries: [client.package] }],
    },
    staticModules,
    async loadBundle(path) {
      assert.equal(path, url)
      fetched.push(path)
      runInNewContext(result.outputFiles[0].text, browser)
    },
  })
  const [exports, cached] = await Promise.all([loader.import(client.package), loader.import(client.package)])
  assert.equal(cached, exports)
  assert.deepEqual(fetched, [url])
  assert.equal(exports.name, client.name)
  assert.equal(typeof exports.apply, 'function')
  assert.ok(exports.inject.includes('connection'))
  assert.ok(exports.inject.includes('slots'))
})

test('客户端拒绝聚合包名及其源码和制品目录', async () => {
  const fixture = {
    name: 'legacy-source-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^legacy-fixture\/(src|lib)$/ }, ({ path }) => ({
        path: join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin', path.split('/')[1], 'restored-example.ts'),
      }))
    },
  }
  for (const [specifier, error] of [
    ['@harness-engineering-platform/harness-platform', /禁止依赖聚合包/],
    ['legacy-fixture/src', /禁止读取聚合目录中的源码或制品/],
    ['legacy-fixture/lib', /禁止读取聚合目录中的源码或制品/],
  ]) {
    await assert.rejects(build({
      ...clientSourceOptions,
      entryPoints: [],
      stdin: { contents: `import ${JSON.stringify(specifier)}`, resolveDir: pluginRoot },
      plugins: [...clientSourceOptions.plugins, fixture],
    }), error)
  }
})
