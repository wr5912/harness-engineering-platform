import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'
import { writeStandaloneBundles } from '../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { runtimeFiles } from '../../packages/runtime/hep-business-runtime/adapter/stage-standalone.mts'
import { runtimeArtifactSources } from '../../packages/runtime/hep-business-runtime/adapter/image-identity.mts'

const programRoot = new URL('../../', import.meta.url)
const pluginRoot = new URL('packages/tooling/hep-deploy/platform-support/plugin/', programRoot)
const require = createRequire(new URL('package.json', pluginRoot))
const { build } = require('esbuild')

test('客户端产物使用 DSH ModuleLoader 和共享 React，导出可装载插件', () => {
  let registration
  vm.runInNewContext(readFileSync(new URL('packages/client/hep-platform-client/lib/client.js', programRoot), 'utf8'), {
    window: { __ModuleLoader__: { load: value => { registration = value } } },
  })
  assert.equal(registration.id, '@harness-engineering-platform/hep-platform-client')
  const dependencies = []
  const plugin = registration.factory(name => {
    dependencies.push(name)
    return name === '@deepseek-ai/dsh-client-ui-primitives' ? {} : require(name)
  })
  assert.deepEqual(new Set(dependencies), new Set(['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives']))
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(Array.from(plugin.inject), ['connection', 'remote', 'remote.fileReferences', 'slots', 'layout', 'workspaces', 'uiWorkspace', 'uiSession', 'sessions', 'conversation', 'sidebarRight', 'theme', 'configForms'])
})

test('镜像 Runtime 入口按角色生成最小制品，字节与完整构建一致', t => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-bundle-roles-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dependencyArtifacts = ['mcp-manager.js', 'business-runtime-dependencies.json']
  const runtimeEntry = 'business/packages/hep-business-runtime/lib/index.js'
  const web = new URL('apps/web/dsh-adapter/lib/', programRoot)
  const manifest = JSON.parse(readFileSync(new URL('build.outputs.json', web), 'utf8'))
  const program = fileURLToPath(programRoot)
  for (const [role, bundles] of [['managed', ['model-binding-runtime.js']], ['standalone', runtimeFiles]]) {
    const directory = join(root, role)
    execFileSync(process.execPath, [fileURLToPath(new URL('packages/tooling/hep-deploy/build/runtime-bundles.mts', programRoot)), role, '--out-dir', directory])
    const artifacts = [...dependencyArtifacts, ...bundles]
    const sources = new Map(runtimeArtifactSources(program, role).map(file => [file.name, file.source]))
    assert.deepEqual(readdirSync(directory).sort(), [...artifacts, 'business', 'dsh-web'].sort())
    assert.deepEqual(readFileSync(join(directory, runtimeEntry)), readFileSync(new URL(runtimeEntry, pluginRoot)), runtimeEntry)
    for (const file of artifacts) {
      const current = sources.get(file) ?? new URL(`lib/${file}`, pluginRoot)
      assert.deepEqual(readFileSync(join(directory, file)), readFileSync(current), file)
    }
    for (const file of ['build.outputs.json', ...manifest.files]) {
      assert.deepEqual(readFileSync(join(directory, 'dsh-web', file)), readFileSync(new URL(file, web)), file)
    }
  }
})

test('链接依赖的独立制品逐字节复现实体布局，保留 JavaScript 字面量', async t => {
  const root = mkdtempSync(join(tmpdir(), 'standalone-bundle-paths-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const physical = join(root, 'physical'), linked = join(root, 'linked')
  const dependency = join(physical, 'node_modules/.pnpm/fixture@1.0.0/node_modules/fixture')
  mkdirSync(dependency, { recursive: true })
  writeFileSync(join(dependency, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', exports: './index.js' }))
  writeFileSync(join(dependency, 'index.js'), 'export const sample = 42\n')
  symlinkSync('.pnpm/fixture@1.0.0/node_modules/fixture', join(physical, 'node_modules/fixture'))

  const comment = '// ' + relative(linked, join(dependency, 'index.js'))
  const literal = `保留标记\n${comment}\n结束`
  for (const directory of [physical, linked]) {
    mkdirSync(join(directory, 'artifacts'), { recursive: true })
    writeFileSync(join(directory, 'index.js'), `export { sample } from 'fixture'; export const example = String.raw\`${literal}\`;`)
  }
  symlinkSync(join(physical, 'node_modules'), join(linked, 'node_modules'))

  const bundle = async directory => {
    const outfile = join(directory, 'artifacts/bundle.mjs')
    const result = await build({ absWorkingDir: directory, entryPoints: ['index.js'], outfile, bundle: true,
      format: 'esm', platform: 'node', metafile: true, write: false })
    await writeStandaloneBundles(result, directory)
    return { outfile, original: Buffer.from(result.outputFiles[0].contents), bytes: readFileSync(outfile) }
  }
  const a = await bundle(physical), b = await bundle(linked)
  assert.notDeepEqual(b.original, a.original)
  assert.deepEqual(a.bytes, a.original)
  assert.deepEqual(b.bytes, a.bytes)
  const { example, sample } = await import(pathToFileURL(b.outfile).href)
  assert.equal(example, literal)
  assert.equal(sample, 42)
})
