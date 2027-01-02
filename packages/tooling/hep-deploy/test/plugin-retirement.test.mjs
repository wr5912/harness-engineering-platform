import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, lstatSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { assertRetiredPluginArtifactsAbsent, findRetiredPluginArtifacts } from '../../../../packages/host/hep-context/contracts/plugin-retirement.ts'
import { nativeManagementPackages, nativePlugins, platformPluginTypeSources, pluginCatalogSourcePath, programToolPackages } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { businessMcpManagerModule } from '../../../host/hep-mcp/contracts/native-manager-artifact.ts'
import { workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'
import { linkPlatformFixtureModules } from '../../../../tests/support/testkit.mts'

const program = fileURLToPath(new URL('../../../../', import.meta.url))
const buildEntry = join(program, 'packages/tooling/hep-deploy/build/platform-bundles.mts')

test('宿主插件的公开子入口和私有 Worker 进入同一制品清单', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-native-entry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = 'packages/host/hep-assets', packageName = '@harness-engineering-platform/hep-assets'
  const source = directory + '/src/index.ts', output = directory + '/lib/index.js'
  mkdirSync(join(root, directory, 'src'), { recursive: true })
  mkdirSync(join(root, directory, 'contracts'))
  mkdirSync(join(root, 'packages/tooling/hep-deploy/platform-support/plugin'), { recursive: true })
  mkdirSync(join(root, 'packages/tooling/hep-deploy/agent'), { recursive: true })
  const tool = '@harness-engineering-platform/hep-deploy', pack = 'packages/tooling/hep-deploy/agent/pack.mts'
  writeFileSync(join(root, 'packages/tooling/hep-deploy/package.json'), JSON.stringify({ name: tool, exports: { './agent-pack': './agent/pack.mts' } }))
  writeFileSync(join(root, pack), 'export function pack() {}')
  writeFileSync(join(root, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({
    nodes: [{ id: 'H02', name: 'hep-assets', package: packageName, source, output, privateNodeEntries: ['worker'] }],
    packages: { [packageName]: directory, [tool]: 'packages/tooling/hep-deploy' },
  }))
  writeFileSync(join(root, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), '{"name":"@harness-engineering-platform/harness-platform"}')
  const manifest = { name: packageName, type: 'module', exports: {
    '.': './lib/index.js', './source': { types: './lib/types/source.d.ts', default: './lib/source.js' },
    './test-contract': './contracts/test-contract.ts', './package.json': './package.json',
  } }
  const manifestPath = join(root, directory, 'package.json')
  writeFileSync(manifestPath, JSON.stringify(manifest))
  writeFileSync(join(root, source), 'export function apply() {}')
  const publicSource = join(root, directory, 'src/source.ts')
  writeFileSync(publicSource, 'export const source = true')
  const contract = directory + '/contracts/test-contract.ts'
  writeFileSync(join(root, contract), 'export const fixture = true')
  const resolved = spawnSync(process.execPath, ['--input-type=module', '-e',
    `console.log(import.meta.resolve(${JSON.stringify(packageName + '/source')}))`], { cwd: join(root, directory), encoding: 'utf8' })
  assert.equal(resolved.status, 0, resolved.stderr)
  const nodeOutput = fileURLToPath(resolved.stdout.trim()).slice(root.length + 1)
  assert.equal(nodeOutput, directory + '/lib/source.js')
  const [plugin] = nativeManagementPackages(root)
  const workerOutput = directory + '/lib/worker.js'
  assert.deepEqual(plugin.artifacts.map(item => item.output), [output, nodeOutput, workerOutput])
  const stage = join(root, plugin.entries.find(entry => entry.key === './source').output)
  mkdirSync(dirname(stage), { recursive: true })
  copyFileSync(publicSource, stage)
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e',
    `console.log((await import(${JSON.stringify(packageName + '/source')})).source)`], { cwd: join(root, directory), encoding: 'utf8' })
  assert.equal(loaded.status, 0, loaded.stderr)
  assert.equal(loaded.stdout.trim(), 'true')
  assert.deepEqual(plugin.privateEntries, [{ source: directory + '/src/worker.ts', output: workerOutput, stagedOutput: 'native-' + workerOutput }])
  assert.deepEqual(plugin.sourceContracts, [{ key: './test-contract', source: contract }])
  assert.deepEqual(platformPluginTypeSources(root)[packageName + '/source'], [publicSource])
  assert.deepEqual(platformPluginTypeSources(root)[packageName + '/test-contract'], [join(root, contract)])
  assert.equal(platformPluginTypeSources(root)[packageName + '/worker'], undefined)
  assert.deepEqual(platformPluginTypeSources(root)[tool + '/agent-pack'], [join(root, pack)])
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, exports: { ...manifest.exports,
    './source': { default: './lib/other.js', import: './lib/source.js' },
  } }))
  assert.throws(() => nativeManagementPackages(root), /H02.*\.\/source.*单一运行制品/)
})

test('已迁移节点的旧共享输出由目录合同阻断', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-native-retired-output-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const plugin = join(root, 'packages/tooling/hep-deploy/platform-support/plugin')
  mkdirSync(join(plugin, 'lib'), { recursive: true })
  writeFileSync(join(plugin, 'catalog.json'), JSON.stringify({ nodes: [
    { id: 'H02', ownership: { retiredAggregateExports: { './assets-services': './lib/support-assets-services.js' } } },
    { id: 'C01', ownership: { retiredAggregateExports: { './browser': './lib/support-browser.js' } } },
    { id: 'H08', ownership: { retiredAggregateArtifacts: ['./lib/agent-deployment-worker.js'] } },
  ] }))
  assert.deepEqual(findRetiredPluginArtifacts(path => path === 'lib/support-assets-services.js', root), [
    'lib/support-assets-services.js',
  ])
  const retiredBrowser = join(plugin, 'lib/support-browser.js')
  writeFileSync(retiredBrowser, 'retained browser artifact')
  assert.throws(() => assertRetiredPluginArtifactsAbsent(root), /退役插件制品：lib\/support-browser\.js/)
  rmSync(retiredBrowser)
  const retiredWorker = join(plugin, 'lib/agent-deployment-worker.js')
  writeFileSync(retiredWorker, 'retired worker with no package export')
  assert.throws(() => assertRetiredPluginArtifactsAbsent(root), /退役插件制品：lib\/agent-deployment-worker\.js/)
  rmSync(retiredWorker)
  const retiredManager = join(root, 'packages/host/hep-assistant-tools/lib/workspace-runtime.js')
  mkdirSync(dirname(retiredManager), { recursive: true })
  writeFileSync(retiredManager, 'retired manager artifact with no package export')
  assert.throws(() => assertRetiredPluginArtifactsAbsent(root), /退役插件制品：packages\/host\/hep-assistant-tools\/lib\/workspace-runtime\.js/)
  rmSync(retiredManager)
  assert.doesNotThrow(() => assertRetiredPluginArtifactsAbsent(root))
})

function stagedBuild(t, options, folder = tmpdir()) {
  const stage = mkdtempSync(join(folder, 'hep-plugin-retirement-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  const run = spawnSync(process.execPath, [buildEntry, '--out-dir', stage, ...options], {
    cwd: join(program, 'packages/tooling/hep-deploy/platform-support/plugin'), encoding: 'utf8', timeout: 120_000,
  })
  assert.equal(run.status, 0, run.error?.message ?? run.stderr)
  const remaining = findRetiredPluginArtifacts(path => Boolean(lstatSync(join(stage, path.replace(/^lib\//, '')), { throwIfNoEntry: false })), program)
  assert.deepEqual(remaining, [], `构建仍产出退役入口：${remaining.join('、')}`)
  return stage
}

test('仅更新浏览器时使用 C01 独立制品', { timeout: 150_000 }, t => {
  const stage = stagedBuild(t, ['--client-only'])
  const { stagedOutput } = nativeManagementPackages(program).find(node => node.id === 'C01')
  assert.equal(lstatSync(join(stage, stagedOutput)).isFile(), true)
  const code = readFileSync(join(stage, stagedOutput), 'utf8')
  assert.match(code, /window\.__ModuleLoader__\.load\(\{id:"@harness-engineering-platform\/hep-platform-client"/)
})

for (const managementOnly of [true, false]) {
  test(`${managementOnly ? '管理' : '全量'}空目录构建只产出当前独立包装配`, { timeout: 150_000 }, async t => {
    const stage = managementOnly ? stagedBuild(t, ['--management-only']) : stagedBuild(t, [], workspaceScratchDirectory(program, 'work'))
    const nodes = (managementOnly ? nativeManagementPackages : nativePlugins)(program)
    assert.equal(nodes.length, managementOnly ? 21 : 25)
    const declared = nodes.flatMap(node => node.artifacts.map(({ stagedOutput }) => stagedOutput)).sort()
    const emitted = readdirSync(join(stage, 'native-packages'), { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory())
      .map(entry => {
        const path = relative(stage, join(entry.parentPath, entry.name))
        assert.equal(entry.isFile(), true, path)
        return path
      }).sort()
    assert.deepEqual(emitted, declared, '暂存的独立包制品与更新合同一致')
    if (!managementOnly) {
      assert.deepEqual(readdirSync(join(stage, 'native-mcp')).sort(), ['client.js', 'index.mjs', 'package.json'])
      await linkPlatformFixtureModules(stage, new Map(nodes.map(node =>
        [node.package, dirname(dirname(join(stage, node.stagedOutput)))])))
      const managerPath = join(stage, 'mcp-manager.js')
      const manager = await import(pathToFileURL(managerPath).href)
      assert.equal(manager.name, 'mcp-session-manager')
      assert.equal(typeof manager.apply, 'function')
      const temporaryCompatibility = await import(pathToFileURL(join(stage, 'business/mcp-manager.js')).href)
      assert.deepEqual(temporaryCompatibility, manager)

      const installed = join(stage, 'installed'), installedBusiness = join(installed, 'business')
      mkdirSync(installedBusiness, { recursive: true })
      mkdirSync(join(installed, 'lib'))
      symlinkSync(managerPath, join(installed, 'lib/mcp-manager.js'))
      const manifest = join(installedBusiness, 'package.json')
      copyFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/business/package.json'), manifest)
      writeFileSync(join(installedBusiness, 'mcp-manager.js'), businessMcpManagerModule())
      const installedEntry = createRequire(manifest).resolve('@harness-engineering-platform/business-mcp-compat/mcp-manager')
      assert.deepEqual(await import(pathToFileURL(installedEntry).href), manager)
      const r03 = nodes.find(node => node.id === 'R03')
      assert.ok(r03.privateEntries.some(entry => entry.output === join(r03.directory, 'lib/evidence.js')),
        '完整更新须能处理 R03 的私有证据制品')
      assert.deepEqual(JSON.parse(readFileSync(join(stage, 'business/runtime-layout.json'), 'utf8')), {
        schemaVersion: 1, layout: 'independent-packages',
      })
      for (const { name } of nodes.filter(node => node.id.startsWith('R') || node.id === 'C02')) {
        assert.equal(lstatSync(join(stage, 'business/packages', name, 'package.json'))?.isFile(), true, name)
        assert.equal(lstatSync(join(stage, 'business/packages', name, 'lib/index.js'))?.isFile(), true, name)
      }
    }
    const index = JSON.parse(readFileSync(join(stage, 'composition-source-index.json'), 'utf8'))
    assert.match(index.source_digest, /^[a-f0-9]{64}$/)
    assert.ok(index.files.some(entry => entry.path === 'packages/host/hep-mcp/contracts/configuration-json.ts'))
    assert.ok(index.artifacts.some(entry => basename(entry.path) === 'support-composition-assets.js'))
    const retiredMcpArtifacts = new Set(['support-mcp-services.js', 'support-mcp-configuration.js'])
    assert.ok(index.artifacts.every(entry => !retiredMcpArtifacts.has(basename(entry.path))))
    for (const { path, sha256 } of index.artifacts) {
      const file = join(stage, basename(path))
      assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), sha256, path)
    }
  })
}

test('管理更新的实际 Node 支持制品可在当前安装的依赖布局装载', { timeout: 150_000 }, async t => {
  const candidate = process.env.HEP_TEST_MANAGEMENT_CANDIDATE
  const artifacts = candidate ? resolve(candidate) : stagedBuild(t, ['--management-only'])
  const stage = mkdtempSync(join(tmpdir(), 'hep-management-load-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  const aggregate = join(stage, 'packages/tooling/hep-deploy/platform-support/plugin')
  const packages = join(artifacts, 'native-packages')
  mkdirSync(aggregate, { recursive: true })
  cpSync(artifacts, join(aggregate, 'lib'), { recursive: true, verbatimSymlinks: true, filter: source => source !== packages })
  cpSync(packages, join(stage, 'packages'), { recursive: true, verbatimSymlinks: true })
  await linkPlatformFixtureModules(stage)
  writeFileSync(join(stage, 'package.json'), '{"type":"module"}\n')
  const retired = ['support-assistant-tools-services.js', 'document-parser.js', 'document-parser-worker.js',
    'support-host-web.js', 'support-persistence.js', 'support-feedback-services.js', 'support-compute-variants-services.js',
    'support-database.js', 'platform-database-browser.js', 'identity-local.js', 'identity-http.js',
    'assessment-local.js', 'assessment-http.js', 'policy-local.js', 'policy-http.js']
  for (const name of retired) assert.equal(lstatSync(join(aggregate, 'lib', name), { throwIfNoEntry: false }), undefined, name)

  const nodes = nativeManagementPackages(program)
  const h11 = nodes.find(node => node.id === 'H11')
  const h12 = nodes.find(node => node.id === 'H12')
  const h14 = nodes.find(node => node.id === 'H14')
  const h16 = nodes.find(node => node.id === 'H16')
  const h17 = nodes.find(node => node.id === 'H17')
  const h18 = nodes.find(node => node.id === 'H18')
  const h19 = nodes.find(node => node.id === 'H19')
  const h20 = nodes.find(node => node.id === 'H20')
  const owners = new Map(nodes.map(node => [node.package, join(stage, node.directory)]))
  owners.set('@harness-engineering-platform/harness-platform', aggregate)
  copyFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), join(aggregate, 'package.json'))
  symlinkSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/src'), join(aggregate, 'src'), 'dir')
  cpSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/contracts'), join(aggregate, 'contracts'), { recursive: true })
  for (const [packageName, owner] of owners) {
    const link = join(stage, 'node_modules', packageName)
    unlinkSync(link)
    symlinkSync(owner, link, 'dir')
  }
  for (const node of nodes) {
    const owner = owners.get(node.package), modules = join(owner, 'node_modules')
    const installed = join(program, node.directory)
    copyFileSync(join(installed, 'package.json'), join(owner, 'package.json'))
    // 升级后的程序快照同时保留公开 TypeScript 合同及其源码依赖。
    for (const directory of ['src', 'contracts', 'resources']) {
      const source = join(installed, directory)
      if (existsSync(source)) cpSync(source, join(owner, directory), { recursive: true })
    }
    const manifest = JSON.parse(readFileSync(join(owner, 'package.json'), 'utf8'))
    for (const peer of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
      const link = join(modules, peer)
      mkdirSync(dirname(link), { recursive: true })
      const target = owners.get(peer) ?? join(installed, 'node_modules', peer)
      symlinkSync(target, link, 'dir')
    }
  }
  const parser = programToolPackages(program).find(tool => tool.package === '@harness-engineering-platform/hep-document-parser')
  const parserRoot = join(program, parser.directory)
  const parserManifest = JSON.parse(readFileSync(join(parserRoot, 'package.json'), 'utf8'))
  assert.equal(Object.values(parserManifest.exports).includes('./worker.mts'), false)
  const parseEntry = pathToFileURL(join(parserRoot, parserManifest.exports['./parse'])).href
  const load = `
    import { strict as assert } from 'node:assert'
    import { PLATFORM_DOMAINS } from '@harness-engineering-platform/hep-web/realtime'
    import { variantGenerationInput } from '@harness-engineering-platform/hep-compute-variants'
    import { businessVariantPath } from '@harness-engineering-platform/hep-compute-variants/variant-generation'
    import { businessVariantDeclarations } from '@harness-engineering-platform/hep-compute-variants/declarations'
    import { createFeedbackHandler } from '@harness-engineering-platform/hep-feedback/feedback'
    import { name, apply } from ${JSON.stringify(pathToFileURL(join(stage, h11.output)).href)}
    import { registerShell } from ${JSON.stringify(pathToFileURL(join(stage, h12.output)).href)}
    import { createPlatformModules } from ${JSON.stringify(pathToFileURL(join(stage, h12.entries.find(entry => entry.key === './host-services').output)).href)}
    import { name as persistence, apply as applyPersistence } from ${JSON.stringify(pathToFileURL(join(stage, h14.output)).href)}
    import { name as database, apply as applyDatabase } from ${JSON.stringify(pathToFileURL(join(stage, h17.output)).href)}
    import { name as identity, apply as applyIdentity } from ${JSON.stringify(pathToFileURL(join(stage, h18.output)).href)}
    import { HttpAuthenticationProvider } from '@harness-engineering-platform/hep-identity-provider/http-identity'
    import { name as assessment, apply as applyAssessment } from ${JSON.stringify(pathToFileURL(join(stage, h19.output)).href)}
    import { HttpRiskAssessmentProvider } from '@harness-engineering-platform/hep-assessment-provider/http-assessment'
    import { name as policy, apply as applyPolicy } from ${JSON.stringify(pathToFileURL(join(stage, h20.output)).href)}
    import { authorizationBinding } from '@harness-engineering-platform/hep-business-control/authorization-binding'
    import { HttpAccessAuthorizationProvider } from '@harness-engineering-platform/hep-policy-provider/http-policy'
    import { parseDocument } from ${JSON.stringify(parseEntry)}
    assert.equal(import.meta.resolve('@harness-engineering-platform/hep-compute-variants'),
      ${JSON.stringify(pathToFileURL(join(stage, h16.output)).href)})
    assert.equal(typeof variantGenerationInput, 'function')
    assert.equal(typeof businessVariantPath, 'function')
    assert.equal(typeof businessVariantDeclarations, 'function')
    assert.equal(typeof applyPersistence, 'function')
    assert.equal(typeof applyDatabase, 'function')
    assert.equal(database, 'hep-database-browser')
    assert.equal(identity, 'hep-identity-provider')
    assert.equal(typeof applyIdentity, 'function')
    assert.equal(typeof HttpAuthenticationProvider, 'function')
    assert.equal(assessment, 'hep-assessment-provider')
    assert.equal(typeof applyAssessment, 'function')
    assert.equal(typeof HttpRiskAssessmentProvider, 'function')
    assert.equal(policy, 'hep-policy-provider')
    assert.equal(typeof applyPolicy, 'function')
    assert.equal(typeof authorizationBinding, 'function')
    assert.equal(typeof HttpAccessAuthorizationProvider, 'function')
    assert.equal(typeof createFeedbackHandler, 'function')
    const document = await parseDocument({ bytes: Buffer.from('固定本地文档'), filename: 'fixture.txt' })
    assert.equal(document.blocks[0].text, '固定本地文档')
    console.log(JSON.stringify({ domains: PLATFORM_DOMAINS, shell: typeof registerShell, services: typeof createPlatformModules, name, assistant: typeof apply, persistence }))
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', load], { cwd: stage, encoding: 'utf8', timeout: 25_000 })
  assert.equal(run.status, 0, run.error?.message ?? run.stderr)
  assert.deepEqual(JSON.parse(run.stdout), { domains: ['catalog', 'agents', 'instances', 'mcp', 'assistant'], shell: 'function', services: 'function',
    name: h11.name, assistant: 'function', persistence: h14.name })
})
