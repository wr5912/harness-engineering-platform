import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { sha256File } from '../manifest.mts'
import { activeMcpUpdateEntry, readUpdateActivity, updatePlatform } from '../update.mts'
import { managedState, processBirth, renderAutostartUnit, restoreManagedProcess,
  waitForPlatformModuleReadiness, workspaceAutostartService } from '../platform-lifecycle.mts'
import { createCompositionExecutionStore } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { workspaceIdentity } from '../../../host/hep-context/contracts/workspace.ts'
import { workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { acquireUpdateLock } from '../platform-update-lock.mts'
import { mcpLocalPath } from '../../../host/hep-mcp/contracts/local-state-path.ts'
import { codexPatchForUpdate } from '../profile/codex-retirement.mts'
import { linkProfile } from '../profile/program-links.mts'
import { pluginCatalogSourcePath, readProgramPluginCatalog } from '../../../host/hep-context/contracts/plugin-catalog.ts'

const sourceProgram = fileURLToPath(new URL('../../../../', import.meta.url))

test('持有更新锁时通过共用生命周期停服，沿用原自启动单元', t => {
  const { options } = fixture(t)
  const home = join(options.programRoot, 'isolated-home')
  const userUnits = join(home, '.config/systemd/user')
  const unit = join(userUnits, workspaceAutostartService(options.dataRoot))
  mkdirSync(userUnits, { recursive: true })
  const before = renderAutostartUnit(options.programRoot, options.dataRoot)
  writeFileSync(unit, before)
  const launcher = join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  const calls = join(home, 'calls.txt')
  mkdirSync(dirname(launcher), { recursive: true })
  writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(calls)}\ntest "$1" = stop\n`, { mode: 0o755 })
  chmodSync(launcher, 0o755)
  const lock = acquireUpdateLock(options.programRoot)
  try {
    const script = `
      import assert from 'node:assert/strict'
      import { platformUpdateServices } from ${JSON.stringify(new URL('../update.mts', import.meta.url).href)}
      import { serviceOwner } from ${JSON.stringify(new URL('../platform-lifecycle.mts', import.meta.url).href)}
      const [programRoot, dataRoot] = process.argv.slice(1)
      assert.equal(serviceOwner(dataRoot), true)
      await platformUpdateServices.lifecycle('stop', { programRoot, dataRoot }, { environment: process.env })
    `
    const result = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '--eval', script,
      options.programRoot, options.dataRoot], { encoding: 'utf8', timeout: 10000,
      env: { ...process.env, HOME: home, HARNESS_PROGRAM_ROOT: options.programRoot, HEP_PROGRAM_ROOT: options.programRoot, HEP_ROOT: options.programRoot } })
    assert.equal(result.status, 0, result.stderr || result.error?.message)
  } finally { lock.release() }
  assert.equal(readFileSync(calls, 'utf8'), 'stop\n')
  assert.equal(readFileSync(unit, 'utf8'), before)
})

test('MCP 热更新从实际 Profile 解析 H03 的公开包入口并拒绝错误的目标或重复装载', t => {
  const profile = mkdtempSync(join(workspaceScratchDirectory(sourceProgram, 'work'), 'test-mcp-update-'))
  t.after(() => rmSync(profile, {recursive: true, force: true}))
  const pkg = join(profile, 'node_modules/@harness-engineering-platform/hep-mcp')
  mkdirSync(pkg, {recursive: true})
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({exports: {'.':'./index.js'}}))
  const target = join(pkg, 'index.js'), other = join(pkg, 'client.js')
  writeFileSync(target, ''); writeFileSync(other, '')
  const entry = {patchId:'hep-mcp', enabled:true, fiberPhase:'active', entryId:'native-h03', moduleName:'@harness-engineering-platform/hep-mcp'}
  assert.equal(activeMcpUpdateEntry([entry], profile, target), 'native-h03')
  for (const rows of [[entry, entry], [{...entry, patchId:'mcp-session-manager'}], [{...entry, enabled:false}]]) {
    assert.throws(() => activeMcpUpdateEntry(rows, profile, target), /与更新目标一致/)
  }
  assert.throws(() => activeMcpUpdateEntry([entry], profile, other), /与更新目标一致/)
})

const clientNode = { id: 'C01', name: 'hep-platform-client', directory: 'packages/client/hep-platform-client' }
const mcpNode = { id: 'H03', name: 'hep-mcp', directory: 'packages/host/hep-mcp' }
const deliveryNode = { id: 'H08', name: 'hep-delivery', directory: 'packages/host/hep-delivery', privateNodeEntries: ['worker'] }
const sdkNode = { id: 'H09', name: 'hep-sdk', directory: 'packages/host/hep-sdk', privateNodeEntries: ['worker'] }
const nativeClient = clientNode.directory + '/lib/client.js'
const nativeMcp = mcpNode.directory + '/lib/index.js'
const nativeDeliveryWorker = deliveryNode.directory + '/lib/worker.js'
const nativeSdkWorker = sdkNode.directory + '/lib/worker.js'
const nativeBusiness = 'packages/tooling/hep-deploy/platform-support/plugin/business/packages/hep-business-runtime/lib/index.js'
const runtimeProjectionFile = 'packages/tooling/hep-deploy/platform-support/plugin/lib/business-runtime-dependencies.json'
const deployManifest = 'packages/tooling/hep-deploy/package.json'
const platformBuilder = 'packages/tooling/hep-deploy/build/platform-bundles.mts'

function fixture(t, { target = 'support-host-context.js', initialBusy = [], afterBuildBusy = [], failBuild = false, conflict = false, failVerify = false } = {}) {
  const base = workspaceScratchDirectory(sourceProgram, 'work')
  const programRoot = mkdtempSync(join(base, 'test-deploy-update-')), dataRoot = join(programRoot, 'data')
  t.after(() => rmSync(programRoot, { recursive: true, force: true }))
  const home = join(programRoot, 'platform-manager-dsh-home')
  mkdirSync(home)
  const write = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, value) }
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-update-test', legacyRoots: [] }))
  write(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/src/index.ts'), 'source')
  write(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), '{"name":"@harness-engineering-platform/harness-platform","exports":{}}')
  write(join(programRoot, deployManifest), JSON.stringify({ exports: { './platform-bundles': './build/platform-bundles.mts' } }))
  write(join(programRoot, platformBuilder), 'export {}\n')
  const selected = [clientNode, mcpNode]
  if (target === nativeSdkWorker) selected.push(sdkNode)
  if (target === nativeDeliveryWorker) selected.push(deliveryNode, sdkNode)
  const nodes = selected.map(({ directory, ...node }) => ({ ...node, package: '@harness-engineering-platform/' + node.name,
    source: directory + '/src/' + (node.id === 'C01' ? 'client.tsx' : 'index.ts'),
    output: directory + '/lib/' + (node.id === 'C01' ? 'client.js' : 'index.js') }))
  const packages = Object.fromEntries(nodes.map(({ package: name }, i) => [name, selected[i].directory]))
  write(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({ nodes, packages }))
  write(join(programRoot, nativeClient), 'old-client')
  write(join(programRoot, clientNode.directory, 'lib/index.js'), 'old-client-loader')
  if (target !== 'mcp.js') write(join(programRoot, nativeMcp), 'old-mcp')
  const live = join(programRoot, target.includes('/') ? target : 'packages/tooling/hep-deploy/platform-support/plugin/lib/' + target); write(live, 'old-code')
  mkdirSync(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib'), { recursive: true })
  const state = { pid: 123, birth: 'birth', programRoot, dataRoot, url: 'http://127.0.0.1:18120/hep/', host: '127.0.0.1', port: 18120, log: 'log', phase: 'running', detached: true }
  const events = []; let inspections = 0, verifications = 0
  let generation = 0
  const observation = busy => ({ state: { ...state, pid: state.pid + generation, birth: generation ? `birth-${generation}` : state.birth },
    workspaceId: 'workspace-update-test', environment: { HARNESS_MANAGER_DSH_HOME: home, DSH_HOME: home }, busy })
  const services = {
    async inspect() { inspections++; return observation(inspections > 1 ? afterBuildBusy : initialBusy) },
    async build(_options, stage) {
      events.push('build')
      if (failBuild) throw Error('fixture build failed')
      const source = join(stage, 'new.js'); write(source, 'new-code')
      if (conflict) write(live, 'parallel-code')
      return [{ source, target: live }]
    },
    async lifecycle(action) { events.push(action); if (action === 'start' || action === 'restore') generation++ },
    async verify() { verifications++; events.push('verify'); if (failVerify && verifications === 1) throw Error('fixture verification failed'); return observation([]) },
  }
  return { options: { programRoot, dataRoot }, services, events, live, home, programRoot, get inspections() { return inspections } }
}

test('当前业务 Runtime 缺少独立包时，定向更新不能选用同目录旧制品', async t => {
  const f = fixture(t, { target: 'business-runtime.js' })
  const artifact = { scope: 'business-runtime', path: f.live, baseSha256: sha256File(f.live) }
  await assert.rejects(updatePlatform({ ...f.options, preparedArtifact: artifact, dryRun: true }, f.services), /独立.*Runtime|当前.*制品/)
  assert.deepEqual(f.events, [])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

test('当前 MCP 管理更新缺少 H03 独立制品时拒绝旧聚合文件', async t => {
  const f = fixture(t, { target: 'mcp.js' })
  const artifact = { scope: 'mcp-manager', path: f.live, baseSha256: sha256File(f.live) }
  await assert.rejects(updatePlatform({ ...f.options, preparedArtifact: artifact, dryRun: true }, f.services), /独立.*MCP|当前.*制品/)
  assert.deepEqual(f.events, [])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

test('旧 H03 安装须整体更新后才能应用新版单文件制品，原有包保持可读', async t => {
  const f = fixture(t, { target: nativeMcp })
  const directory = join(f.programRoot, mcpNode.directory), manifest = join(directory, 'package.json')
  const old = { name: '@harness-engineering-platform/hep-mcp', version: '0.1.0', exports: {
    '.': './lib/index.js', './http': './lib/http.js', './openapi-http': './lib/openapi-http.js', './client-http': './lib/client-http.js',
  } }
  writeFileSync(manifest, JSON.stringify(old))
  for (const name of ['http', 'openapi-http', 'client-http']) writeFileSync(join(directory, 'lib', name + '.js'), 'export {}')
  const prepared = join(f.programRoot, 'prepared.js')
  writeFileSync(prepared, 'new-code')
  const artifact = { scope: 'mcp-manager', path: prepared, baseSha256: sha256File(f.live) }
  await assert.rejects(updatePlatform({ ...f.options, preparedArtifact: artifact }, f.services), /--management-only/)
  assert.equal(f.inspections, 0)
  assert.deepEqual(f.events, [])
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), old)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

test('更新预览只核对，不创建stage、构建、启停或改制品', async t => {
  const f = fixture(t)
  const report = await updatePlatform({ ...f.options, dryRun: true }, f.services)
  assert.equal(report.status, 'planned'); assert.deepEqual(f.events, []); assert.equal(f.inspections, 1)
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

function stageManagementFixture(f, additionalArtifacts = {}) {
  const build = f.services.build, lib = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib')
  const directory = 'packages/host/hep-branding', name = 'hep-branding'
  const pkg = '@harness-engineering-platform/hep-branding'
  const source = directory + '/src/index.ts', output = directory + '/lib/index.js'
  const catalog = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
  const previous = JSON.parse(readFileSync(catalog, 'utf8'))
  writeFileSync(catalog, JSON.stringify({ packages: { ...previous.packages, [pkg]: directory }, nodes: [...previous.nodes, { id: 'H13', name, package: pkg, source, output }] }))
  const pluginSource = join(f.programRoot, source), target = join(f.programRoot, output)
  mkdirSync(join(pluginSource, '..'), { recursive: true })
  writeFileSync(pluginSource, 'branding-source')
  const driverNames = ['dsh-eval-common.mjs', 'evaluation-wait.mjs']
  for (const name of driverNames) writeFileSync(join(lib, name), name)
  f.services.build = async (options, stage, inspection) => {
    assert.equal(options.managementOnly, true)
    const entries = await build(options, stage, inspection)
    const manifest = join(stage, 'composition-source-index.json')
    writeFileSync(manifest, JSON.stringify({ artifacts: [{ path: 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-host-context.js', sha256: sha256File(entries[0].source) }] }))
    const drivers = driverNames.map(name => {
      const source = join(stage, 'artifacts', name)
      mkdirSync(join(source, '..'), { recursive: true })
      writeFileSync(source, name)
      return { source, target: join(lib, name) }
    })
    const targets = new Set([nativeClient, clientNode.directory + '/lib/index.js', nativeMcp, output, ...Object.keys(additionalArtifacts)])
    const native = [...targets].map(target => {
      const source = join(stage, 'artifacts/native-' + target)
      mkdirSync(join(source, '..'), { recursive: true })
      writeFileSync(source, additionalArtifacts[target] ?? (target === output ? 'new-branding' : readFileSync(join(f.programRoot, target))))
      return { source, target: join(f.programRoot, target) }
    })
    return [...entries, { source: manifest, target: join(lib, 'composition-source-index.json') }, ...drivers, ...native]
  }
  return { output, catalog, pluginSource, target }
}

function prepareCurrentCatalog(f, historicalCatalog) {
  const manifest = 'packages/host/hep-context/package.json'
  const current = join(f.programRoot, pluginCatalogSourcePath)
  mkdirSync(join(current, '..'), { recursive: true })
  copyFileSync(join(sourceProgram, manifest), join(f.programRoot, manifest))
  copyFileSync(historicalCatalog, current)
  writeFileSync(historicalCatalog, 'retired location')
  return current
}

test('现行管理更新拒绝重新引用仍可解析的兼容聚合出口，保留旧制品', async t => {
  const f = fixture(t)
  const scope = '@harness-engineering-platform/harness-platform'
  const legacy = scope + '/host-context'
  const legacyCode = 'export const fixture = true'
  const staged = stageManagementFixture(f, { [nativeMcp]: `export { fixture } from ${JSON.stringify(legacy)}` })
  prepareCurrentCatalog(f, staged.catalog)
  const liveMcp = join(f.programRoot, nativeMcp)
  const libDir = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib')
  const dependency = join(f.programRoot, 'packages/host/hep-mcp/node_modules/@harness-engineering-platform')
  mkdirSync(dependency, { recursive: true })
  symlinkSync(join(libDir, '..'), join(dependency, 'harness-platform'), 'dir')
  writeFileSync(join(libDir, '../package.json'), JSON.stringify({ name: scope, exports: { './host-context': './lib/support-host-context.js' } }))
  writeFileSync(f.live, legacyCode)
  writeFileSync(join(libDir, 'composition-source-index.json'), JSON.stringify({
    artifacts: [{ path: 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-host-context.js', sha256: sha256File(f.live) }],
  }))
  assert.equal(createRequire(liveMcp).resolve(legacy), f.live)
  await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), error =>
    error.message.includes(`${nativeMcp} → ${legacy} (RETIRED_AGGREGATE_EXPORT)`))
  assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(liveMcp, 'utf8'), 'old-mcp')
  assert.equal(readFileSync(f.live, 'utf8'), legacyCode)
})

test('仅管理平台更新在共享制品变化时受管重启，保留业务产物与 Profile', async t => {
  const f = fixture(t)
  const native = stageManagementFixture(f)
  const runtime = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-runtime.js')
  writeFileSync(runtime, 'old-model-runtime')
  const profile = join(f.home, 'profiles/harness-platform')
  mkdirSync(profile, { recursive: true })
  const userPatch = join(profile, 'cordis.patch.yml')
  writeFileSync(userPatch, 'old-profile')
  const report = await updatePlatform({ ...f.options, managementOnly: true }, f.services)
  assert.equal(report.status, 'applied')
  assert.equal(report.activation, 'managed-restart')
  assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
  assert.deepEqual(report.changed, ['packages/tooling/hep-deploy/platform-support/plugin/lib/support-host-context.js', 'packages/tooling/hep-deploy/platform-support/plugin/lib/composition-source-index.json', native.output])
  assert.equal(readFileSync(native.target, 'utf8'), 'new-branding')
  assert.equal(readFileSync(runtime, 'utf8'), 'old-model-runtime')
  assert.equal(readFileSync(userPatch, 'utf8'), 'old-profile')
})

test('全量更新把旧聚合文件和业务目录移出活动根，并在启动验证失败时恢复', async t => {
  for (const failVerify of [true, false]) {
    const f = fixture(t, { failVerify })
    const catalogPath = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'))
    catalog.nodes.find(node => node.id === 'H03').ownership = { retiredAggregateExports: {
      './mcp-services': './lib/support-mcp-services.js', './mcp-configuration': './lib/support-mcp-configuration.js',
    } }
    catalog.nodes.find(node => node.id === 'C01').ownership = { retiredAggregateExports: { './browser': './lib/support-browser.js' } }
    writeFileSync(catalogPath, JSON.stringify(catalog))
    const oldPaths = ['packages/tooling/hep-deploy/platform-support/plugin/lib/mcp.js', 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-mcp-services.js',
      'packages/tooling/hep-deploy/platform-support/plugin/lib/support-mcp-configuration.js', 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-browser.js', 'packages/tooling/hep-deploy/platform-support/plugin/business/host/dist/runtime.js']
    for (const path of oldPaths) {
      const file = join(f.programRoot, path)
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, 'previous-runtime')
    }
    const historical = join(f.options.dataRoot, '.hep/state/artifacts/managed-runtime/fixed/business/host/dist/runtime.js')
    mkdirSync(join(historical, '..'), { recursive: true })
    writeFileSync(historical, 'pinned-runtime')
    if (failVerify) {
      await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
      for (const path of oldPaths) assert.equal(readFileSync(join(f.programRoot, path), 'utf8'), 'previous-runtime')
      assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
    } else {
      const report = await updatePlatform(f.options, f.services)
      assert.equal(report.activation, 'managed-restart')
      for (const path of oldPaths) {
        assert.equal(existsSync(join(f.programRoot, path)), false)
        const relative = path.slice('packages/tooling/hep-deploy/platform-support/plugin/'.length)
        assert.equal(readFileSync(join(report.stage, 'retired', relative), 'utf8'), 'previous-runtime')
      }
    }
    assert.equal(readFileSync(historical, 'utf8'), 'pinned-runtime')
  }
})

test('管理更新在检查平台前拒绝 H14 缺少的退役源，历史同根文件仍可用', async t => {
  const f = fixture(t)
  const catalogPath = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'))
  const declared = readProgramPluginCatalog(sourceProgram)
  const h14 = declared.nodes.find(node => node.id === 'H14')
  catalog.nodes.push(h14)
  catalog.packages[h14.package] = declared.packages[h14.package]
  writeFileSync(catalogPath, JSON.stringify(catalog))
  const output = join(f.programRoot, h14.output), retired = 'packages/tooling/hep-deploy/platform-support/store/engineering.mts'
  const historicalSource = join(f.programRoot, retired)
  const oldFactory = (input, loader = 'return import(pathToFileURL(join(rawRoot, file)).href);') => `
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';
    async function createPlatformPersistence(scope) {
      const rawRoot = join(scope().programRoot, 'packages/tooling/hep-deploy/platform-support/store');
      function importStore(file) { ${loader} }
      const result = await Promise.all([${input}]);
      return result;
    }`
  mkdirSync(join(output, '..'), { recursive: true })
  writeFileSync(output, oldFactory('importStore("engineering.mts")'))
  const preview = () => updatePlatform({ ...f.options, managementOnly: true, dryRun: true }, f.services)
  await assert.rejects(preview(), error => error.message.includes('未开始本机更新')
    && error.message.includes(h14.output + ' → ' + retired + ' (ERR_MODULE_NOT_FOUND)'))
  assert.equal(f.inspections, 0)
  assert.deepEqual(f.events, [])
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)

  mkdirSync(join(historicalSource, '..'), { recursive: true })
  writeFileSync(historicalSource, 'export const original = true\n')
  assert.equal((await preview()).status, 'planned')
  assert.equal(readFileSync(historicalSource, 'utf8'), 'export const original = true\n')
  rmSync(historicalSource)

  writeFileSync(output, oldFactory('/* importStore("engineering.mts"), */ importStore("instances.mts")'))
  assert.equal((await preview()).status, 'planned')
  writeFileSync(output, oldFactory('importStore("engineering.mts")', 'return Promise.resolve(file);'))
  assert.equal((await preview()).status, 'planned')
  assert.equal(f.inspections, 3)
  assert.deepEqual(f.events, [])
})

test('管理更新在启停前检查候选 H05 制品的退役引用', async t => {
  const declared = readProgramPluginCatalog(sourceProgram)
  const node = declared.nodes.find(node => node.id === 'H05')
  const directory = declared.packages[node.package]
  const aggregate = '@harness-engineering-platform/harness-platform'
  const retired = aggregate + '/engineering-services'
  const oldBytes = 'export const prior = true\n'
  const reference = `export { run } from ${JSON.stringify(retired)}`
  for (const mode of ['实际导入', '旧兼容出口仍可解析', '仅字符串和注释']) await t.test(mode, async t => {
    const f = fixture(t)
    const dangling = mode !== '仅字符串和注释'
    const candidate = dangling ? reference : `// ${reference}\nexport const note = ${JSON.stringify(reference)}\n`
    const { catalog } = stageManagementFixture(f, { [node.output]: candidate })
    const current = JSON.parse(readFileSync(catalog, 'utf8'))
    current.nodes.push(node)
    current.packages[node.package] = directory
    writeFileSync(catalog, JSON.stringify(current))
    const loader = join(f.programRoot, node.output)
    const modules = join(f.programRoot, directory, 'node_modules/@harness-engineering-platform')
    mkdirSync(modules, { recursive: true })
    symlinkSync(join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin'), join(modules, 'harness-platform'), 'dir')
    mkdirSync(join(loader, '..'), { recursive: true })
    writeFileSync(join(f.programRoot, directory, 'package.json'), JSON.stringify({ name: node.package, type: 'module', exports: { '.': './lib/index.js' } }))
    writeFileSync(loader, oldBytes, { mode: 0o640 })
    chmodSync(loader, 0o640)
    const compatible = mode === '旧兼容出口仍可解析'
    const packagePath = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')
    if (compatible) {
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'))
      const target = node.ownership.retiredAggregateExports['./engineering-services']
      manifest.exports = { ...manifest.exports, './engineering-services': target }
      writeFileSync(packagePath, JSON.stringify(manifest))
      const legacy = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin', target)
      writeFileSync(legacy, 'export const run = () => undefined\n')
      assert.equal(createRequire(loader).resolve(retired), legacy)
    } else assert.throws(() => createRequire(loader).resolve(retired), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })

    const update = () => updatePlatform({ ...f.options, managementOnly: true }, f.services)
    if (dangling) {
      const reason = compatible ? 'RETIRED_AGGREGATE_EXPORT' : 'ERR_PACKAGE_PATH_NOT_EXPORTED'
      await assert.rejects(update(), error => error.message.includes(`${node.output} → ${retired} (${reason})`))
      assert.deepEqual(f.events, ['build'])
      assert.equal(f.inspections, 1)
      assert.equal(readFileSync(loader, 'utf8'), oldBytes)
      assert.equal(statSync(loader).mode & 0o777, 0o640)
      assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
      return
    }
    assert.equal((await update()).status, 'applied')
    assert.equal(readFileSync(loader, 'utf8'), candidate)
    assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
  })
})

test('客户端热更新只替换 C01，管理更新负责退役旧浏览器制品并拒绝重新发出', async t => {
  for (const mode of ['client', 'management', 'negative']) {
    const f = fixture(t, mode === 'client' ? { target: nativeClient } : {})
    if (mode !== 'client') stageManagementFixture(f)
    const catalogFile = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
    const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'))
    catalog.nodes.find(node => node.id === 'C01').ownership = { retiredAggregateExports: { './browser': './lib/support-browser.js' } }
    writeFileSync(catalogFile, JSON.stringify(catalog))
    const previous = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-browser.js')
    writeFileSync(previous, 'old browser support')
    if (mode === 'negative') {
      const build = f.services.build
      f.services.build = async (...args) => {
        const entries = await build(...args), source = join(args[1], 'artifacts/support-browser.js')
        writeFileSync(source, 'unexpected retired build')
        return [...entries, { source, target: previous }]
      }
      await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), /更新含退役插件制品：lib\/support-browser\.js/)
      assert.deepEqual(f.events, ['build'])
      assert.equal(readFileSync(previous, 'utf8'), 'old browser support')
    } else {
      const report = await updatePlatform({ ...f.options, clientOnly: mode === 'client', managementOnly: mode === 'management' }, f.services)
      assert.equal(report.status, 'applied')
      assert.equal(report.activation, mode === 'client' ? 'native-hmr' : 'managed-restart')
      assert.equal(existsSync(previous), mode === 'client')
      const recovered = mode === 'client' ? previous : join(report.stage, 'retired/lib/support-browser.js')
      assert.equal(readFileSync(recovered, 'utf8'), 'old browser support')
    }
  }
})

test('停止期间有并行写入的退役文件保持原样，当前制品不被覆盖', async t => {
  const f = fixture(t), target = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/mcp.js')
  writeFileSync(target, 'previous-runtime')
  const lifecycle = f.services.lifecycle
  f.services.lifecycle = async action => {
    await lifecycle(action)
    if (action === 'stop') writeFileSync(target, 'parallel-runtime')
  }
  await assert.rejects(updatePlatform(f.options, f.services), /平台停止期间源码或制品发生变化/)
  assert.equal(readFileSync(target, 'utf8'), 'parallel-runtime')
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

test('停止期间并行替换现用制品时只恢复服务，不覆盖并行替换', async t => {
  const f = fixture(t), lifecycle = f.services.lifecycle, verify = f.services.verify
  let stopped = false
  f.services.lifecycle = async action => {
    await lifecycle(action)
    stopped = action === 'stop'
    if (stopped) writeFileSync(f.live, 'parallel-current-output')
  }
  f.services.verify = async options => {
    if (stopped) throw new Error('platform stopped')
    return verify(options)
  }
  await assert.rejects(updatePlatform(f.options, f.services), /平台停止期间源码或制品发生变化.*旧制品已恢复并核验/)
  assert.deepEqual(f.events, ['build', 'stop', 'restore', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'parallel-current-output')
})

test('仅管理平台更新拒绝清单外制品和不匹配的摘要，不启停平台', async t => {
  for (const variant of ['unexpected', 'changed', 'missing-native', 'misplaced-native']) {
    const f = fixture(t)
    stageManagementFixture(f)
    const build = f.services.build
    f.services.build = async (...args) => {
      const entries = await build(...args)
      if (variant === 'unexpected') entries.push({ source: entries[0].source, target: join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-runtime.js') })
      if (variant === 'changed') writeFileSync(entries[0].source, 'changed')
      if (variant === 'missing-native') entries.pop()
      if (variant === 'misplaced-native') entries.at(-1).source = entries[0].source
      return entries
    }
    await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), /管理平台.*制品|管理平台.*其他目标/)
    assert.deepEqual(f.events, ['build'])
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  }
})

test('本机更新在构建前核对旧聚合索引，缺件或摘要变化无法作为回退', async t => {
  const f = fixture(t)
  const index = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/composition-source-index.json')
  const path = 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-host-context.js'
  writeFileSync(index, JSON.stringify({ artifacts: [{ path, sha256: sha256File(f.live) }] }))
  assert.equal((await updatePlatform({ ...f.options, managementOnly: true, dryRun: true }, f.services)).status, 'planned')

  writeFileSync(f.live, 'changed')
  for (const managementOnly of [false, true]) {
    await assert.rejects(updatePlatform({ ...f.options, managementOnly, dryRun: true }, f.services), /support-host-context\.js.*SHA-256/)
  }
  rmSync(f.live)
  await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), /聚合制品缺失.*support-host-context\.js/)
  assert.equal(f.inspections, 1)
  assert.deepEqual(f.events, [])
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
})

test('仅管理平台更新检测独立插件源码、目录和现用制品在构建期间发生变化', async t => {
  for (const path of ['pluginSource', 'catalog', 'modernCatalog', 'target', 'testContract', 'mcpConfiguration']) {
    const f = fixture(t)
    const native = stageManagementFixture(f), build = f.services.build
    if (path === 'modernCatalog') native.modernCatalog = prepareCurrentCatalog(f, native.catalog)
    const mcpRoot = join(f.programRoot, mcpNode.directory)
    native.testContract = join(mcpRoot, 'contracts/test-contract.ts')
    native.mcpConfiguration = join(mcpRoot, 'src/client-configuration.ts')
    writeFileSync(join(mcpRoot, 'package.json'), JSON.stringify({ exports: { './test-contract': './contracts/test-contract.ts' } }))
    mkdirSync(join(mcpRoot, 'src'), { recursive: true })
    writeFileSync(native.mcpConfiguration, 'export const fixture = true\n')
    f.services.build = async (...args) => {
      const entries = await build(...args)
      const file = native[path]
      mkdirSync(join(file, '..'), { recursive: true })
      const bytes = existsSync(file) ? readFileSync(file, 'utf8') : ''
      writeFileSync(file, bytes + '\n')
      return entries
    }
    await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), /构建期间变化/)
    assert.deepEqual(f.events, ['build'])
  }
})

test('完整管理更新只接受指向所属资源的已登记源码链接', async t => {
  for (const mode of ['canonical', 'redirected', 'unregistered']) await t.test(mode, async t => {
    const f = fixture(t)
    const { catalog } = stageManagementFixture(f)
    const current = prepareCurrentCatalog(f, catalog)
    const registration = JSON.parse(readFileSync(current, 'utf8'))
    registration.packages['@harness-engineering-platform/hep-deploy'] = dirname(deployManifest)
    writeFileSync(current, JSON.stringify(registration))
    rmSync(catalog)
    const redirect = join(dirname(catalog), 'catalog-unregistered.json')
    if (mode === 'redirected') copyFileSync(current, redirect)
    symlinkSync(relative(dirname(catalog), mode === 'redirected' ? redirect : current), catalog)
    if (mode === 'unregistered') symlinkSync('absent.ts', join(dirname(catalog), 'unregistered.ts'))

    const update = updatePlatform({ ...f.options, managementOnly: true }, f.services)
    if (mode === 'canonical') {
      assert.equal((await update).status, 'applied')
      assert.ok(f.events.includes('build'))
    } else {
      await assert.rejects(update, /更新来源不能是符号链接/)
      assert.deepEqual(f.events, [])
    }
  })
})

test('仅管理平台更新失败时恢复已存在的独立插件制品并删除新制品', async t => {
  for (const existing of [true, false]) {
    const f = fixture(t, { failVerify: true })
    const native = stageManagementFixture(f)
    if (existing) {
      mkdirSync(join(native.target, '..'), { recursive: true })
      writeFileSync(native.target, 'old-branding', { mode: 0o640 })
      chmodSync(native.target, 0o640)
    }
    await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), /旧制品已恢复并核验/)
    assert.equal(existsSync(native.target), existing)
    if (existing) {
      assert.equal(readFileSync(native.target, 'utf8'), 'old-branding')
      assert.equal(statSync(native.target).mode & 0o777, 0o640)
    }
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
    assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify', 'stop', 'restore', 'verify'])
  }
})

async function checkDeclaredRetirement(t, id, newOutput, expectedRetired, relatedOutputs = []) {
  const declared = readProgramPluginCatalog(sourceProgram)
  const node = declared.nodes.find(node => node.id === id)
  const directory = declared.packages[node.package]
  const manifestPath = directory + '/package.json'
  const manifest = readFileSync(new URL('../../../../' + manifestPath, import.meta.url), 'utf8')
  const retired = [...Object.values(node.ownership.retiredAggregateExports), ...(node.ownership.retiredAggregateArtifacts ?? [])]
  assert.deepEqual(retired, expectedRetired)

  for (const failVerify of [false, true]) await t.test(failVerify ? '回滚' : '应用', async t => {
    const f = fixture(t, { failVerify })
    const related = Object.fromEntries(relatedOutputs.map(path => [join(directory, path), 'new related artifact']))
    const additional = newOutput ? { [join(directory, newOutput)]: 'new Node artifact' } : {}
    const staged = stageManagementFixture(f, { ...related, ...additional, [node.output]: 'new loader' })
    const catalog = JSON.parse(readFileSync(staged.catalog, 'utf8'))
    catalog.nodes.push(node)
    catalog.packages[node.package] = directory
    writeFileSync(staged.catalog, JSON.stringify(catalog))
    mkdirSync(join(f.programRoot, directory, 'lib'), { recursive: true })
    writeFileSync(join(f.programRoot, manifestPath), manifest)
    const loader = join(f.programRoot, node.output)
    const installed = newOutput ? join(f.programRoot, directory, newOutput) : undefined
    const previous = retired.map(path => ({ destination: path, file: join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin', path) }))
    writeFileSync(loader, 'old loader')
    for (const { destination, file } of previous) {
      writeFileSync(file, destination, { mode: 0o640 })
      chmodSync(file, 0o640)
    }
    const lifecycle = f.services.lifecycle
    f.services.lifecycle = async action => {
      await lifecycle(action)
      if (action === 'start') {
        for (const { file } of previous) assert.equal(existsSync(file), false)
        assert.equal(readFileSync(loader, 'utf8'), 'new loader')
      }
    }

    const apply = updatePlatform({ ...f.options, managementOnly: true }, f.services)
    if (failVerify) {
      await assert.rejects(apply, /旧制品已恢复并核验/)
      for (const { destination, file } of previous) {
        assert.equal(readFileSync(file, 'utf8'), destination)
        assert.equal(statSync(file).mode & 0o777, 0o640)
      }
      assert.equal(readFileSync(loader, 'utf8'), 'old loader')
      if (installed) assert.equal(existsSync(installed), false)
      for (const path of Object.keys(related)) assert.equal(existsSync(join(f.programRoot, path)), false)
      assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify', 'stop', 'restore', 'verify'])
    } else {
      const report = await apply
      assert.equal(report.status, 'applied')
      assert.equal(report.activation, 'managed-restart')
      for (const { destination, file } of previous) {
        assert.equal(existsSync(file), false)
        assert.equal(readFileSync(join(report.stage, 'retired', destination), 'utf8'), destination)
      }
      if (installed) assert.equal(readFileSync(installed, 'utf8'), 'new Node artifact')
      for (const [path, bytes] of Object.entries(related)) assert.equal(readFileSync(join(f.programRoot, path), 'utf8'), bytes)
      assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
    }
  })
}

test('H07 管理更新移出旧聚合制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H07', 'lib/management.js', [
  './lib/support-instances-services.js', './lib/support-model-projection.js', './lib/support-model-settings.js',
], ['lib/model-projection.js', 'lib/model-settings.js']))

test('H08 管理更新用独立 Worker 替换旧聚合制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H08', 'lib/worker.js', [
  './lib/support-delivery-services.js', './lib/standalone-knowledge.js', './lib/agent-deployment-worker.js',
], ['lib/offline-knowledge.js']))

test('H09 管理更新用独立 Worker 替换旧聚合制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H09', 'lib/worker.js', [
  './lib/support-sdk-services.js', './lib/sdk-worker.js',
], ['lib/operations.js', 'lib/control-channel.js']))

test('H10 管理更新退役两个聚合网关制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H10', 'lib/gateway.js', [
  './lib/support-gateway-services.js', './lib/business-gateway.js',
]))

test('H11 管理更新退役聚合助手及解析器制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H11', 'lib/workspace-runtime.js', [
  './lib/support-assistant-tools-services.js', './lib/document-parser.js', './lib/document-parser-worker.js',
]))

test('H12 管理更新退役聚合 Web 宿主制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H12', 'lib/host-services.js', [
  './lib/support-agent-routes.js', './lib/support-host-web.js',
]))

test('H14 管理更新退役聚合持久化制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H14', undefined, [
  './lib/support-persistence.js',
]))

test('H15 管理更新退役聚合反馈制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H15', 'lib/feedback.js', [
  './lib/support-feedback-services.js',
]))

test('H16 管理更新退役聚合算力变体制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H16', 'lib/variant-generation.js', [
  './lib/support-compute-variants-services.js',
], ['lib/variants.js']))

test('H17 管理更新退役聚合数据库工作台制品，验证失败时恢复原件', t => checkDeclaredRetirement(t, 'H17', undefined, [
  './lib/support-database.js', './lib/platform-database-browser.js',
]))

test('本机完整和管理更新在旧 H11 无法解析退役出口时拒绝构建与启停', async t => {
  const f = fixture(t)
  const declared = readProgramPluginCatalog(sourceProgram)
  const h11 = declared.nodes.find(node => node.id === 'H11')
  const directory = declared.packages[h11.package]
  const catalogPath = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
  const catalog = JSON.parse(readFileSync(catalogPath))
  catalog.nodes.push(h11)
  catalog.packages[h11.package] = directory
  writeFileSync(catalogPath, JSON.stringify(catalog))

  const aggregate = '@harness-engineering-platform/harness-platform'
  const subpath = './assistant-tools-services'
  const specifier = aggregate + subpath.slice(1)
  const aggregateRoot = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
  const retired = join(aggregateRoot, h11.ownership.retiredAggregateExports[subpath])
  const retiredBytes = 'export const createAssistant = () => null'
  const loader = join(f.programRoot, h11.output)
  const scope = join(f.programRoot, directory, 'node_modules/@harness-engineering-platform')
  mkdirSync(scope, { recursive: true })
  symlinkSync(aggregateRoot, join(scope, 'harness-platform'), 'dir')
  mkdirSync(join(loader, '..'), { recursive: true })
  writeFileSync(join(f.programRoot, directory, 'package.json'), JSON.stringify({ name: h11.package, type: 'module', exports: { '.': './lib/index.js' } }))
  const legacyBytes = `import { createAssistant }\n  from ${JSON.stringify(specifier)};\nexport { createAssistant }`
  writeFileSync(loader, legacyBytes, { mode: 0o640 })
  writeFileSync(retired, retiredBytes, { mode: 0o640 })
  chmodSync(loader, 0o640)
  chmodSync(retired, 0o640)
  assert.throws(() => createRequire(loader).resolve(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })

  for (const managementOnly of [false, true]) for (const dryRun of [false, true]) {
    await assert.rejects(updatePlatform({ ...f.options, managementOnly, dryRun }, f.services), error => {
      assert.ok(error.message.includes(h11.output), error.message)
      assert.ok(error.message.includes(specifier), error.message)
      assert.ok(error.message.includes('ERR_PACKAGE_PATH_NOT_EXPORTED'), error.message)
      return true
    })
  }
  assert.equal(f.inspections, 0)
  assert.deepEqual(f.events, [])
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
  assert.equal(readFileSync(loader, 'utf8'), legacyBytes)
  assert.equal(statSync(loader).mode & 0o777, 0o640)
  assert.equal(readFileSync(retired, 'utf8'), retiredBytes)
  assert.equal(statSync(retired).mode & 0o777, 0o640)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')

  writeFileSync(retired, legacyBytes)
  writeFileSync(loader, `// import ${JSON.stringify(specifier)}\nconst note = ${JSON.stringify(legacyBytes)}`)
  const preview = await updatePlatform({ ...f.options, managementOnly: true, dryRun: true }, f.services)
  assert.equal(preview.status, 'planned')
  assert.ok(preview.changed.includes('packages/tooling/hep-deploy/platform-support/plugin/' + h11.ownership.retiredAggregateExports[subpath].slice(2)))
  assert.deepEqual(f.events, [])
})

test('已有在途对象时构建核对差异，需要重启则拒绝应用，不取消任务', async t => {
  const busy = [{ kind: 'session', id: 'session-running', state: 'running' }]
  const f = fixture(t, { initialBusy: busy, afterBuildBusy: busy })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.status, 'busy'); assert.deepEqual(report.busy, busy); assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.equal(report.activation, 'none')
  const preview = fixture(t, { initialBusy: busy })
  assert.equal((await updatePlatform({ ...preview.options, dryRun: true }, preview.services)).status, 'busy')
  assert.deepEqual(preview.events, [])
})

test('构建后再次发现任务时保留stage和live，不执行停止', async t => {
  const f = fixture(t, { afterBuildBusy: [{ kind: 'sdk', id: 'sdk-1', state: 'starting' }] })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.status, 'busy'); assert.ok(existsSync(report.stage)); assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.equal(JSON.parse(readFileSync(report.receipt)).status, 'busy')
})

test('明确允许中断会话时重载并保留在途清单，业务任务仍阻止重载', async t => {
  const sessions = [{ kind: 'session', id: 'active', state: 'running' }, { kind: 'assistant', id: 'active', state: 'pending' }]
  const f = fixture(t, { initialBusy: sessions, afterBuildBusy: sessions })
  const report = await updatePlatform({ ...f.options, interruptSessions: true }, f.services)
  assert.equal(report.status, 'applied'); assert.equal(report.activation, 'managed-restart')
  assert.deepEqual(report.busy, sessions); assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
  for (const kind of ['sdk', 'evaluation', 'workflow', 'composition']) {
    const busy = [...sessions, { kind, id: 'business', state: 'running' }]
    const blocked = fixture(t, { initialBusy: busy, afterBuildBusy: busy })
    assert.equal((await updatePlatform({ ...blocked.options, interruptSessions: true }, blocked.services)).status, 'busy')
    assert.deepEqual(blocked.events, ['build']); assert.equal(readFileSync(blocked.live, 'utf8'), 'old-code')
  }
})

test('隔离构建失败不影响运行制品，失败回执和目录保留', async t => {
  const f = fixture(t, { failBuild: true })
  await assert.rejects(updatePlatform(f.options, f.services), /fixture build failed/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build'])
  const directory = join(f.programRoot, '.hep/state/platform-updates')
  const stage = readdirSync(directory).find(name => name !== 'update.lock')
  assert.equal(JSON.parse(readFileSync(join(directory, stage, 'receipt.json'))).status, 'failed')
})

test('平台更新拒绝读取仓外目录伪装的旧锁', async t => {
  const f = fixture(t), lock = join(f.programRoot, '.hep/state/platform-updates/update.lock')
  const foreign = join(f.options.dataRoot, 'foreign-lock'), marker = '{"pid":1,"birth":"1"}'
  mkdirSync(foreign)
  writeFileSync(join(foreign, 'owner.json'), marker)
  mkdirSync(dirname(lock), { recursive: true })
  symlinkSync(foreign, lock, 'dir')
  await assert.rejects(updatePlatform(f.options, f.services), /更新锁归属不明/)
  assert.equal(readFileSync(join(foreign, 'owner.json'), 'utf8'), marker)
  assert.deepEqual(f.events, [])
})

test('构建期间并行制品修改保留原样，不被更新覆盖', async t => {
  const f = fixture(t, { conflict: true })
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'parallel-code'); assert.deepEqual(f.events, ['build'])
})

test('应用后验证失败时保留并行写入的第三份客户端制品', async t => {
  const f = fixture(t, { target: nativeClient })
  f.services.verify = async () => {
    writeFileSync(f.live, 'another-writer')
    throw new Error('本次更新读回失败')
  }
  await assert.rejects(updatePlatform({ ...f.options, clientOnly: true }, f.services), /恢复未确认/)
  assert.equal(readFileSync(f.live, 'utf8'), 'another-writer')
  assert.deepEqual(f.events, ['build'])
})

test('独立运行适配源码在受管构建期间变化会阻止更新启停', async t => {
  const f = fixture(t), build = f.services.build
  const directory = join(f.programRoot, 'packages/runtime/hep-business-runtime/adapter/standalone')
  mkdirSync(directory, { recursive: true })
  const source = join(directory, 'bootstrap.mts')
  writeFileSync(source, 'export const version = 1')
  f.services.build = async (...args) => {
    const artifacts = await build(...args)
    writeFileSync(source, 'export const version = 2')
    return artifacts
  }
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

test('已登记扩展的程序源码在构建期间变化时拒绝应用', async t => {
  const f = fixture(t), build = f.services.build
  const entries = join(f.programRoot, 'platform/extensions/entries.json')
  const moduleDirectory = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/mcp/fixture-module')
  const entry = 'packages/tooling/hep-deploy/platform-support/mcp/fixture-module/build.mjs'
  const source = join(moduleDirectory, 'implementation.mjs')
  mkdirSync(join(entries, '..'), { recursive: true })
  mkdirSync(moduleDirectory, { recursive: true })
  writeFileSync(entries, JSON.stringify({ 'fixture-module': entry }))
  writeFileSync(join(f.programRoot, entry), 'export {}')
  writeFileSync(source, 'export const value = 1')
  writeFileSync(join(f.options.dataRoot, 'workspace.json'), JSON.stringify({
    schemaVersion: 1, id: 'workspace-update-test', extensions: [{ id: 'fixture-module', path: 'extensions/example' }],
  }))
  f.services.build = async (...args) => {
    const artifacts = await build(...args)
    writeFileSync(source, 'export const value = 2')
    return artifacts
  }
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.deepEqual(f.events, ['build'])
})

test('工作区显式扩展入口从所属目录构建并纳入并行变化检查', async t => {
  const f = fixture(t), modulePath = 'extensions/example', entry = modulePath + '/build.mjs'
  const source = join(f.options.dataRoot, modulePath, 'implementation.mjs')
  mkdirSync(join(f.options.dataRoot, modulePath), { recursive: true })
  writeFileSync(join(f.options.dataRoot, entry), 'export {}')
  writeFileSync(source, 'export const value = 1')
  writeFileSync(join(f.options.dataRoot, 'workspace.json'), JSON.stringify({
    schemaVersion: 1, id: 'workspace-update-test', extensions: [{ id: 'fixture-module', path: modulePath, entry }],
  }))
  const build = f.services.build
  f.services.build = async (...args) => {
    const artifacts = await build(...args)
    writeFileSync(source, 'export const value = 2')
    return artifacts
  }
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  f.services.build = build
  assert.equal((await updatePlatform(f.options, f.services)).status, 'applied')
})

test('源码或stage在准备期间变化时拒绝应用，不停止平台', async t => {
  const f = fixture(t), build = f.services.build
  f.services.build = async (...args) => { const entries = await build(...args); writeFileSync(join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/src/index.ts'), 'parallel-source'); return entries }
  await assert.rejects(updatePlatform(f.options, f.services), /构建期间变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build'])
  const stageCase = fixture(t), stageBuild = stageCase.services.build, inspect = stageCase.services.inspect
  let stageSource
  stageCase.services.build = async (...args) => { const entries = await stageBuild(...args); stageSource = entries[0].source; return entries }
  stageCase.services.inspect = async (...args) => { if (stageSource) writeFileSync(stageSource, 'parallel-stage'); return inspect(...args) }
  await assert.rejects(updatePlatform(stageCase.options, stageCase.services), /应用前来源或制品摘要变化/)
  assert.equal(readFileSync(stageCase.live, 'utf8'), 'old-code'); assert.deepEqual(stageCase.events, ['build'])
})

test('仅客户端变化原子应用并核验，保持原PID且不启停', async t => {
  const f = fixture(t, { target: nativeClient })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.status, 'applied'); assert.equal(report.activation, 'native-hmr')
  assert.deepEqual(f.events, ['build', 'verify']); assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
  assert.equal(readFileSync(join(report.stage, 'backup/0'), 'utf8'), 'old-code')
})

test('指定客户端制品时核对原摘要并在有会话时只热更新客户端', async t => {
  const busy = [{ kind: 'session', id: 'active', state: 'running' }]
  const f = fixture(t, { target: nativeClient, initialBusy: busy, afterBuildBusy: busy })
  const prepared = join(f.programRoot, 'prepared.js')
  writeFileSync(prepared, 'new-code')
  const preparedArtifact = { scope: 'client', path: prepared, baseSha256: '0'.repeat(64) }
  const options = { ...f.options, preparedArtifact }
  await assert.rejects(updatePlatform(options, f.services), /运行中的客户端摘要与预期不符/)
  assert.deepEqual(f.events, [])
  preparedArtifact.baseSha256 = createHash('sha256').update('old-code').digest('hex')
  const build = f.services.build
  f.services.build = async (options, ...args) => {
    assert.equal(options.clientOnly, true)
    assert.equal(options.preparedArtifact.path, prepared)
    return build(options, ...args)
  }
  const report = await updatePlatform(options, f.services)
  assert.equal(report.activation, 'native-hmr')
  assert.equal(report.pid, 123)
  assert.deepEqual(report.busy, busy)
  assert.deepEqual(report.changed, [nativeClient])
  assert.deepEqual(f.events, ['build', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
})

test('MCP 管理插件定向热更新校验原制品摘要，失败时重新装载原制品', async t => {
  const f = fixture(t, { target: nativeMcp, failVerify: true })
  const preparedArtifact = { scope: 'mcp-manager', path: f.live, baseSha256: '0'.repeat(64) }
  const options = { ...f.options, preparedArtifact }
  await assert.rejects(updatePlatform(options, f.services), /运行中的 MCP 管理插件摘要与预期不符/)
  assert.deepEqual(f.events, [])
  preparedArtifact.baseSha256 = createHash('sha256').update('old-code').digest('hex')
  const prepared = join(f.programRoot, 'prepared.js')
  writeFileSync(prepared, 'new-code')
  preparedArtifact.path = prepared
  const version = '8.11.2'
  const h03 = join(f.programRoot, mcpNode.directory)
  const packageName = '@harness-engineering-platform/hep-mcp'
  const sdkPackage = '@modelcontextprotocol/client', serverPackage = '@modelcontextprotocol/server', sdkVersion = '2.0.0'
  const platformManifest = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')
  const catalogPath = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
  const coldContracts = ['native-client-loader', 'mcp-configuration-scope']
  const legacySupports = ['runtime-mcp-client', 'mcp-workspace']
  const platform = JSON.parse(readFileSync(platformManifest, 'utf8'))
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'))
  catalog.packages[platform.name] = 'packages/tooling/hep-deploy/platform-support/plugin'
  writeFileSync(catalogPath, JSON.stringify(catalog))
  const transport = ['http', 'openapi-http', 'client-http']
  const bundle = [...transport, 'client-core', 'group-server', 'platform-gateway', 'discovery']
  writeFileSync(platformManifest, JSON.stringify({ ...platform, version: '0.1.0',
    exports: Object.fromEntries(legacySupports.map(name => ['./' + name, './lib/support-' + name + '.js'])) }))
  writeFileSync(join(h03, 'package.json'), JSON.stringify({ name: packageName, version: '0.1.0',
    dependencies: { undici: version, [sdkPackage]: sdkVersion, [serverPackage]: sdkVersion },
    peerDependencies: { [platform.name]: '0.1.0' },
    exports: { '.': './lib/index.js', ...Object.fromEntries(bundle.map(name => ['./' + name, './lib/' + name + '.js'])),
      ...Object.fromEntries(coldContracts.map(name => ['./' + name, './contracts/' + name + '.ts'])) } }))
  await assert.rejects(updatePlatform(options, f.services), /--management-only/)
  assert.deepEqual(f.events, [])
  assert.equal(f.inspections, 0)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  for (const name of bundle) writeFileSync(join(h03, 'lib', name + '.js'), 'export {}')
  writeFileSync(join(f.programRoot, 'package.json'), JSON.stringify({ dependencies: { [packageName]: '0.1.0' } }))
  writeFileSync(join(f.programRoot, clientNode.directory, 'package.json'), '{}')
  for (const [dependency, expectedVersion] of [['undici', version], [sdkPackage, sdkVersion], [serverPackage, sdkVersion]]) {
    const directory = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules', dependency)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: dependency, version: expectedVersion, exports: './index.js' }))
    writeFileSync(join(directory, 'index.js'), '')
  }
  linkProfile(f.programRoot, join(f.home, 'profiles/harness-platform'), { includeAggregate: false })
  const rejectMissing = name => assert.rejects(updatePlatform(options, f.services), error =>
    error.message.includes('--management-only') && error.cause?.message.includes(name))
  const clientCore = join(h03, 'lib/client-core.js')
  rmSync(clientCore)
  await rejectMissing('client-core')
  writeFileSync(clientCore, 'export {}')
  mkdirSync(join(h03, 'contracts'), { recursive: true })
  for (const name of coldContracts) {
    await rejectMissing(name)
    writeFileSync(join(h03, 'contracts', name + '.ts'), 'export {}')
  }
  writeFileSync(clientCore, legacySupports.map(name => `import '${platform.name}/${name}'`).join('\n'))
  for (const name of legacySupports) {
    await rejectMissing(name)
    writeFileSync(join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib', 'support-' + name + '.js'), 'export {}')
  }
  writeFileSync(clientCore, 'export {}')
  for (const name of legacySupports) rmSync(join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib', 'support-' + name + '.js'))
  const discovery = join(h03, 'lib/discovery.js')
  rmSync(discovery)
  await rejectMissing('discovery')
  writeFileSync(discovery, 'export {}')
  const serverManifest = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules', serverPackage, 'package.json')
  const installedServer = readFileSync(serverManifest, 'utf8')
  writeFileSync(serverManifest, JSON.stringify({ ...JSON.parse(installedServer), version: '1.0.0' }))
  await rejectMissing(serverPackage)
  assert.equal(f.inspections, 0)
  assert.deepEqual(f.events, [])
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  writeFileSync(serverManifest, installedServer)
  const build = f.services.build
  const nativeLoader = join(h03, 'contracts/native-client-loader.ts')
  f.services.build = async (...args) => {
    const entries = await build(...args)
    writeFileSync(nativeLoader, 'export const changed = true')
    return entries
  }
  await assert.rejects(updatePlatform(options, f.services), /构建期间变化/)
  assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  f.events.length = 0
  f.services.build = build
  writeFileSync(nativeLoader, 'export {}')
  f.services.prepareMcpManagerReload = async () => async () => { f.events.push(`reload:${readFileSync(f.live, 'utf8')}`) }
  await assert.rejects(updatePlatform(options, f.services), /旧制品已恢复并核验/)
  assert.deepEqual(f.events, ['build', 'reload:new-code', 'verify', 'reload:old-code', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  const report = await updatePlatform(options, f.services)
  assert.equal(report.activation, 'native-hmr')
  assert.equal(report.pid, 123)
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
})

function businessRuntimeFixture(t, overrides) {
  const f = fixture(t, { target: nativeBusiness, ...overrides })
  const prepared = join(f.programRoot, 'prepared-business-runtime.js')
  writeFileSync(prepared, 'new-code')
  const sha = value => createHash('sha256').update(value).digest('hex')
  const artifact = { scope: 'business-runtime', path: prepared, baseSha256: sha('old-code') }
  const projection = join(f.programRoot, runtimeProjectionFile), evidence = join(f.programRoot, 'business-runtime-dependencies.json')
  const manager = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/mcp-manager.js')
  writeFileSync(manager, 'preserve-shared-mcp')
  function writeProjection(path, runtime) {
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, artifacts: [
      { artifact: 'mcp-manager.js', sha256: sha256File(manager), imports: [] },
      { artifact: '../' + nativeBusiness.slice('packages/tooling/hep-deploy/platform-support/plugin/'.length), sha256: sha256File(runtime), imports: ['node:fs'] },
    ] }))
  }
  writeProjection(projection, f.live); writeProjection(evidence, prepared)
  return { ...f, artifact, options: { ...f.options, preparedArtifact: artifact }, sha, projection, evidence, writeProjection }
}

test('业务 Runtime 制品和依赖投影同时写入回读，现有进程继续运行', async t => {
  const busy = [{ kind: 'session', id: 'current-management', state: 'running' }]
  const f = businessRuntimeFixture(t, { initialBusy: busy, afterBuildBusy: busy }), inspect = f.services.inspect
  f.services.inspect = async (...args) => ({ ...await inspect(...args), pendingActivation: true })
  const report = await updatePlatform({ ...f.options, dryRun: true }, f.services)
  assert.equal(report.status, 'planned'); assert.equal(report.activityChecked, false); assert.equal(report.pid, 123)
  assert.deepEqual(report.artifact, { target: nativeBusiness, baseSha256: f.artifact.baseSha256, candidateSha256: f.sha('new-code') })
  assert.equal(existsSync(join(f.programRoot, '.hep/state/platform-updates')), false)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, [])
  const otherPaths = ['index.js', 'mcp.js', 'mcp-manager.js', 'composition-source-index.json'].map(name => join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib', name))
  for (const path of otherPaths) writeFileSync(path, 'preserve-shared-mcp')
  const applied = await updatePlatform(f.options, f.services)
  assert.equal(applied.status, 'applied'); assert.equal(applied.activation, 'next-instance-reload'); assert.equal(applied.activityChecked, false)
  assert.equal(applied.pid, 123); assert.deepEqual(applied.changed, [report.artifact.target, runtimeProjectionFile])
  assert.equal(applied.artifact.appliedSha256, f.sha('new-code'))
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
  assert.deepEqual(JSON.parse(readFileSync(f.projection, 'utf8')), JSON.parse(readFileSync(f.evidence, 'utf8')))
  assert.equal(readFileSync(join(applied.stage, 'backup/0'), 'utf8'), 'old-code')
  assert.deepEqual(JSON.parse(readFileSync(applied.receipt, 'utf8')), applied)
  assert.deepEqual(f.events, ['build', 'verify'])
  for (const path of otherPaths) assert.equal(readFileSync(path, 'utf8'), 'preserve-shared-mcp')
})

test('业务 Runtime 拒绝不符摘要、非单一范围、离线安装和重启选项', async t => {
  const f = businessRuntimeFixture(t)
  await assert.rejects(updatePlatform({ ...f.options, preparedArtifact: { ...f.artifact, baseSha256: 'a'.repeat(64) } }, f.services), /宿主现有业务 Runtime摘要与预期不符/)
  for (const option of ['clientOnly', 'interruptSessions']) await assert.rejects(updatePlatform({ ...f.options, [option]: true }, f.services), /不可与/)
  const link = join(f.programRoot, 'runtime-link.js'); symlinkSync(f.artifact.path, link)
  await assert.rejects(updatePlatform({ ...f.options, preparedArtifact: { ...f.artifact, path: link } }, f.services), /需要本机常规文件/)
  const install = join(f.programRoot, '.hep/state/installation.json'); mkdirSync(join(install, '..'), { recursive: true }); writeFileSync(install, '{}')
  await assert.rejects(updatePlatform(f.options, f.services), /仅适用于当前本机源码平台/)
  assert.deepEqual(f.events, [])
  const other = businessRuntimeFixture(t), build = other.services.build
  other.services.build = async (...args) => (await build(...args)).map(item => ({ ...item, target: join(item.target, '..', 'other.js') }))
  await assert.rejects(updatePlatform(other.options, other.services), /仅业务 Runtime更新包含其他目标/)
  assert.equal(readFileSync(other.live, 'utf8'), 'old-code'); assert.deepEqual(other.events, ['build'])
})

test('业务 Runtime 应用失败恢复旧字节与原权限，不启停或覆盖并行更新', async t => {
  const f = businessRuntimeFixture(t, { failVerify: true })
  chmodSync(f.live, 0o640)
  const originalProjection = readFileSync(f.projection, 'utf8')
  await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.equal(statSync(f.live).mode & 0o777, 0o640)
  assert.equal(readFileSync(f.projection, 'utf8'), originalProjection)
  assert.deepEqual(f.events, ['build', 'verify', 'verify'])
  const concurrent = businessRuntimeFixture(t), verify = concurrent.services.verify
  concurrent.services.verify = async (...args) => { writeFileSync(concurrent.live, 'parallel-code'); return verify(...args) }
  await assert.rejects(updatePlatform(concurrent.options, concurrent.services), /回读摘要不符；旧制品恢复未确认/)
  assert.equal(readFileSync(concurrent.live, 'utf8'), 'parallel-code'); assert.deepEqual(concurrent.events, ['build', 'verify'])
})

test('业务 Runtime 定向更新拒绝缺少依赖证据或篡改共享 MCP 投影', async t => {
  const f = businessRuntimeFixture(t)
  const candidate = JSON.parse(readFileSync(f.evidence, 'utf8'))
  rmSync(f.evidence)
  await assert.rejects(updatePlatform(f.options, f.services), /候选缺少业务 Runtime 构建依赖投影/)
  candidate.artifacts.find(row => row.artifact === 'mcp-manager.js').imports = ['unexpected']
  writeFileSync(f.evidence, JSON.stringify(candidate))
  await assert.rejects(updatePlatform(f.options, f.services), /共享 MCP 投影已变化/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.deepEqual(f.events, [])
})

test('业务 Runtime CLI 仅在受管源码平台上使用本地文件，不发认证或业务请求', async t => {
  const f = businessRuntimeFixture(t), cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
  writeFileSync(f.live, 'export const revision = 1\n')
  writeFileSync(f.artifact.path, 'export const revision = 2\n')
  f.writeProjection(f.projection, f.live); f.writeProjection(f.evidence, f.artifact.path)
  f.artifact.baseSha256 = f.sha(readFileSync(f.live))
  const home = join(f.programRoot, 'home'), dshHome = join(f.programRoot, 'manager-home')
  mkdirSync(home); mkdirSync(dshHome)
  const stateDir = join(f.options.dataRoot, '.hep/state/platform-service'); mkdirSync(stateDir, { recursive: true })
  const worker = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from 'node:http'
    const server = createServer((_request, response) => { console.error('unexpected live request'); response.writeHead(500).end() })
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))`,
  ], { env: { HOME: home, DSH_HOME: dshHome, HARNESS_MANAGER_DSH_HOME: dshHome, HARNESS_PROGRAM_ROOT: f.programRoot, HARNESS_ASSET_ROOT: f.options.dataRoot }, stdio: ['ignore', 'pipe', 'pipe'] })
  const received = []; worker.stderr.on('data', chunk => received.push(chunk.toString()))
  const exited = once(worker, 'exit')
  t.after(async () => { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); await exited })
  const port = Number((await once(worker.stdout, 'data'))[0].toString().trim())
  const state = { pid: worker.pid, birth: processBirth(worker.pid), host: '127.0.0.1', port,
    programRoot: f.programRoot, dataRoot: f.options.dataRoot, url: `http://127.0.0.1:${port}/hep/`, phase: 'running', detached: true }
  const record = join(stateDir, 'state.json'); writeFileSync(record, JSON.stringify(state))
  const invoke = (...args) => spawnSync(process.execPath, [cli, 'update', '--program-root', f.programRoot, '--data-root', f.options.dataRoot, '--json', ...args], { encoding: 'utf8', timeout: 10_000 })
  const artifact = ['--business-runtime-artifact', f.artifact.path, '--business-runtime-base-sha256', f.artifact.baseSha256]
  for (const [args, message] of [
    [artifact.slice(0, 2), /须同时指定/],
    [[...artifact, '--remote-data-root', f.options.dataRoot], /不支持的选项：--remote-data-root/],
    [[...artifact, '--mcp-manager-artifact', f.artifact.path, '--mcp-manager-base-sha256', f.artifact.baseSha256], /每次只能更新一个指定制品/],
  ]) {
    const rejected = invoke(...args); assert.equal(rejected.status, 1, rejected.stderr); assert.match(rejected.stderr, message)
  }
  writeFileSync(record, JSON.stringify({ ...state, birth: 'different-generation' }))
  const stale = invoke(...artifact, '--dry-run'); assert.equal(stale.status, 1, stale.stderr)
  assert.match(stale.stderr, /只支持当前已启动并受管的本机平台/)
  writeFileSync(record, JSON.stringify(state))
  const preview = invoke(...artifact, '--dry-run'); assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).artifact.candidateSha256, f.sha(readFileSync(f.artifact.path)))
  const stageRoot = join(f.programRoot, '.hep/state/platform-updates')
  assert.equal(existsSync(stageRoot), false)
  assert.equal(readFileSync(f.live, 'utf8'), 'export const revision = 1\n')
  writeFileSync(f.artifact.path, 'invalid (')
  f.writeProjection(f.evidence, f.artifact.path)
  const invalid = invoke(...artifact); assert.equal(invalid.status, 1, invalid.stderr); assert.match(invalid.stderr, /更新步骤未完成/)
  assert.equal(readFileSync(f.live, 'utf8'), 'export const revision = 1\n')
  writeFileSync(f.artifact.path, 'export const revision = 2\n')
  f.writeProjection(f.evidence, f.artifact.path)
  const apply = invoke(...artifact); assert.equal(apply.status, 0, apply.stderr)
  const report = JSON.parse(apply.stdout)
  assert.equal(report.pid, worker.pid); assert.equal(processBirth(worker.pid), state.birth)
  assert.equal(report.activation, 'next-instance-reload'); assert.equal(report.activityChecked, false)
  assert.equal(report.artifact.appliedSha256, f.sha(readFileSync(f.live)))
  assert.equal(readFileSync(record, 'utf8'), JSON.stringify(state)); assert.deepEqual(received, [])
  assert.equal(existsSync(join(f.options.dataRoot, '.hep/state/credentials')), false)
  const lock = openConfigLock(join(stageRoot, 'update.lock'), false)
  t.after(() => closeSync(lock))
  assert.equal(tryConfigLock(lock), true)
  const blocked = invoke(...artifact.slice(0, -1), report.artifact.appliedSha256)
  assert.equal(blocked.status, 1, blocked.stderr); assert.match(blocked.stderr, /另一个平台更新仍在执行/)
  assert.equal(readFileSync(f.live, 'utf8'), 'export const revision = 2\n')
})

test('显式客户端更新保留并行数据扩展与服务端制品，不激活待重载服务端', async t => {
  const busy = [{ kind: 'session', id: 'active', state: 'running' }]
  const f = fixture(t, { target: nativeClient, initialBusy: busy, afterBuildBusy: busy }), build = f.services.build, inspect = f.services.inspect
  const preview = await updatePlatform({ ...f.options, clientOnly: true, dryRun: true }, f.services)
  assert.equal(preview.status, 'planned'); assert.deepEqual(preview.busy, busy); assert.deepEqual(f.events, [])
  const source = join(f.options.dataRoot, 'mcp/src/index.ts'), server = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/index.js')
  mkdirSync(join(source, '..'), { recursive: true }); writeFileSync(source, 'old-extension'); writeFileSync(server, 'old-server')
  writeFileSync(join(f.options.dataRoot, 'workspace.json'), JSON.stringify({ extensions: [{ path: 'mcp' }] }))
  f.services.inspect = async (...args) => ({ ...await inspect(...args), pendingActivation: true })
  f.services.build = async (...args) => {
    const entries = await build(...args)
    writeFileSync(source, 'parallel-extension'); writeFileSync(server, 'parallel-server')
    return entries
  }
  const report = await updatePlatform({ ...f.options, clientOnly: true }, f.services)
  assert.equal(report.activation, 'native-hmr'); assert.equal(report.pid, 123)
  assert.deepEqual(report.changed, [nativeClient]); assert.deepEqual(f.events, ['build', 'verify'])
  assert.equal(readFileSync(source, 'utf8'), 'parallel-extension'); assert.equal(readFileSync(server, 'utf8'), 'parallel-server')
})

test('显式客户端更新拒绝其他目标，客户端并行冲突仍拒绝应用', async t => {
  const server = fixture(t)
  await assert.rejects(updatePlatform({ ...server.options, clientOnly: true }, server.services), /仅客户端更新包含其他目标/)
  assert.equal(readFileSync(server.live, 'utf8'), 'old-code'); assert.deepEqual(server.events, ['build'])
  const client = fixture(t, { target: nativeClient, conflict: true })
  await assert.rejects(updatePlatform({ ...client.options, clientOnly: true }, client.services), /构建期间变化/)
  assert.equal(readFileSync(client.live, 'utf8'), 'parallel-code'); assert.deepEqual(client.events, ['build'])
})

test('客户端构建期间分享地址或站点基址改变时保留当前制品', async t => {
  for (const path of ['.hep/state/config/hep-platform.env', 'config/sites.json']) {
    const f = fixture(t, { target: nativeClient }), build = f.services.build
    const file = join(path.startsWith('.hep/') ? f.programRoot : f.options.dataRoot, path)
    mkdirSync(dirname(file), { recursive: true })
    f.services.build = async (...args) => {
      const entries = await build(...args)
      writeFileSync(file, '更新后的配置\n')
      return entries
    }
    await assert.rejects(updatePlatform({ ...f.options, clientOnly: true }, f.services), /构建期间变化/, path)
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  }
})

test('客户端构建后拒绝装配、资源或启动诊断源码已变化的制品', async t => {
  const sourceInputs = ['packages/client/hep-platform-client/build.mjs',
    'packages/client/hep-platform-client/assets/logo.svg', 'packages/host/hep-web/assets/logo.svg',
    'packages/host/hep-mcp/src/manager-ui/shape.ts', 'packages/host/hep-mcp/resources/native-manager/manifest.json',
    'packages/host/hep-evaluation/src/review-state.ts',
    platformBuilder, 'packages/tooling/hep-deploy/business-readiness.mts', 'apps/cli/manager-initialize.mts',
    deployManifest, 'packages/tooling/hep-deploy/bootstrap-preflight.mts', 'packages/tooling/hep-deploy/bootstrap/server.mts',
    'packages/tooling/hep-deploy/bootstrap/workspace.ts', 'packages/tooling/hep-deploy/bootstrap/client.ts', 'packages/tooling/hep-deploy/bootstrap/business-repository.ts',
    'packages/host/hep-web/assets/harness-logo.svg']
  for (const sourceInput of sourceInputs) {
    const f = fixture(t, { target: nativeClient }), build = f.services.build
    const write = (file, value) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, value) }
    const name = value => `@harness-engineering-platform/${value}`
    const catalogFile = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), catalog = JSON.parse(readFileSync(catalogFile, 'utf8'))
    for (const [id, nodeName] of [['H06', 'hep-evaluation'], ['H12', 'hep-web']]) {
      const directory = `packages/host/${nodeName}`, pkg = name(nodeName)
      catalog.nodes.push({ id, name: nodeName, package: pkg, source: `${directory}/src/index.ts`, output: `${directory}/lib/index.js` })
      catalog.packages[pkg] = directory
    }
    write(catalogFile, JSON.stringify(catalog))
    const manifest = (directory, ...peers) => write(join(f.programRoot, directory, 'package.json'), JSON.stringify({
      peerDependencies: Object.fromEntries(peers.map(peer => [name(peer), '0.1.0'])),
    }))
    manifest(clientNode.directory, 'hep-web', 'hep-evaluation')
    manifest('packages/host/hep-web', 'hep-mcp')
    manifest('packages/host/hep-evaluation')
    manifest(mcpNode.directory, 'hep-web')
    const source = join(f.programRoot, sourceInput)
    if (!existsSync(source)) write(source, 'initial input')
    const initial = readFileSync(source, 'utf8')
    f.services.build = async (...args) => {
      const entries = await build(...args)
      write(source, initial + '\n')
      return entries
    }
    await assert.rejects(updatePlatform({ ...f.options, clientOnly: true }, f.services), /构建期间变化/, sourceInput)
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
    assert.deepEqual(f.events, ['build'])
  }
})

test('显式客户端更新验证失败时原子回滚，不启停平台', async t => {
  const f = fixture(t, { target: nativeClient, failVerify: true })
  await assert.rejects(updatePlatform({ ...f.options, clientOnly: true }, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build', 'verify', 'verify'])
})

test('在途会话和任务不阻止无需启停的客户端与SDK worker更新', async t => {
  const busy = [{ kind: 'session', id: 'session-running', state: 'running' }, { kind: 'sdk', id: 'sdk-running', state: 'running' }]
  for (const target of [nativeClient, nativeSdkWorker]) {
    const f = fixture(t, { target, initialBusy: busy, afterBuildBusy: busy })
    const report = await updatePlatform(f.options, f.services)
    assert.equal(report.status, 'applied'); assert.equal(report.pid, 123)
    assert.equal(report.activation, target === nativeClient ? 'native-hmr' : 'next-sdk-operation')
    assert.deepEqual(report.busy, busy); assert.deepEqual(f.events, ['build', 'verify'])
    assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
  }
})

test('H09 独立SDK worker变化作用于下一次操作，不停止平台', async t => {
  const f = fixture(t, { target: nativeSdkWorker })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.activation, 'next-sdk-operation'); assert.deepEqual(f.events, ['build', 'verify'])
})

test('H08 同名独立 Worker 变化需要受管重启', async t => {
  const f = fixture(t, { target: nativeDeliveryWorker })
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.activation, 'managed-restart')
  assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
})

test('H09 有在途 SDK 操作时，单独更新独立 Worker 也不能一并退役旧聚合 Worker', async t => {
  const busy = [{ kind: 'sdk', id: 'sdk-running', state: 'running' }]
  const f = fixture(t, { target: nativeSdkWorker, initialBusy: busy, afterBuildBusy: busy })
  const declared = readProgramPluginCatalog(sourceProgram)
  const catalogPath = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json')
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'))
  catalog.nodes.find(node => node.id === 'H09').ownership = declared.nodes.find(node => node.id === 'H09').ownership
  writeFileSync(catalogPath, JSON.stringify(catalog))
  const retired = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib/sdk-worker.js')
  writeFileSync(retired, 'old aggregate worker', { mode: 0o640 })
  chmodSync(retired, 0o640)
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.status, 'busy')
  assert.equal(report.activation, 'none')
  assert.deepEqual(report.changed, [nativeSdkWorker, 'packages/tooling/hep-deploy/platform-support/plugin/lib/sdk-worker.js'])
  assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.equal(readFileSync(retired, 'utf8'), 'old aggregate worker')
  assert.equal(statSync(retired).mode & 0o777, 0o640)
})

test('服务端变化使用原管理器定向停止启动，再核对在线身份', async t => {
  const f = fixture(t)
  const report = await updatePlatform(f.options, f.services)
  assert.equal(report.activation, 'managed-restart'); assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
})

test('更新成功或回滚已经核验后只回收本批派生目录，保留回执和恢复材料', async t => {
  const directories = ['artifacts', 'profile', 'extension-home', 'extension-workspace']
  for (const outcome of ['applied', 'unchanged', 'cleanup-warning', 'busy', 'recovered', 'recovery-unknown']) {
    const afterBuildBusy = outcome === 'busy' ? [{ kind: 'session', id: 'active', state: 'running' }] : []
    const f = fixture(t, { afterBuildBusy, failVerify: outcome === 'recovered' })
    if (outcome === 'recovery-unknown') f.services.verify = async () => { throw new Error('fixture verification unavailable') }
    const keep = join(f.programRoot, 'retained-workspace-data.json')
    writeFileSync(keep, '{"keep":true}')
    const build = f.services.build
    let stage, record
    f.services.build = async (...args) => {
      const entries = await build(...args)
      stage = args[1]
      record = args[3]
      writeFileSync(join(record, 'build.log'), 'build diagnostics')
      for (const name of directories) {
        if (outcome === 'cleanup-warning' && name === 'extension-home') {
          symlinkSync(f.programRoot, join(stage, name), 'dir')
        } else {
          mkdirSync(join(stage, name)); writeFileSync(join(stage, name, 'derived'), name)
        }
      }
      if (outcome === 'unchanged') writeFileSync(entries[0].source, 'old-code')
      return entries
    }
    const result = updatePlatform(f.options, f.services)
    if (outcome === 'recovered') await assert.rejects(result, /旧制品已恢复并核验/)
    else if (outcome === 'recovery-unknown') await assert.rejects(result, /旧制品恢复未确认/)
    else assert.equal((await result).status, outcome === 'cleanup-warning' ? 'applied' : outcome)
    assert.ok(stage.startsWith(join(f.programRoot, '.tmp/work/operation-platform-update-')))
    assert.ok(record.startsWith(join(f.programRoot, '.hep/state/platform-updates/')))
    const receipt = JSON.parse(readFileSync(join(record, 'receipt.json'), 'utf8'))
    assert.equal(readFileSync(join(record, 'build.log'), 'utf8'), 'build diagnostics')
    const expected = outcome === 'busy' || outcome === 'recovery-unknown' ? directories : outcome === 'cleanup-warning' ? ['extension-home'] : []
    assert.deepEqual(directories.filter(name => existsSync(join(stage, name))), expected, outcome)
    assert.deepEqual(directories.filter(name => existsSync(join(record, name))), [])
    assert.equal(receipt.scratch, expected.length ? stage : undefined)
    assert.equal(existsSync(stage), Boolean(expected.length))
    assert.deepEqual(receipt.cleanupWarnings?.map(({ directory }) => directory), outcome === 'cleanup-warning' ? ['extension-home'] : undefined)
    if (['applied', 'cleanup-warning', 'recovered', 'recovery-unknown'].includes(outcome)) {
      assert.equal(readFileSync(join(record, 'backup/0'), 'utf8'), 'old-code')
    }
    assert.deepEqual(JSON.parse(readFileSync(keep, 'utf8')), { keep: true })
    acquireUpdateLock(f.programRoot).release()
  }
})


test('更新制品父目录是失效的链接时在构建和启停前拒绝', async t => {
  const f = fixture(t)
  const parent = dirname(f.live), saved = join(dirname(parent), 'fixture-live')
  renameSync(parent, saved)
  symlinkSync(join(dirname(parent), 'missing-output'), parent, 'dir')
  await assert.rejects(updatePlatform(f.options, f.services), /更新来源不能是符号链接/)
  assert.deepEqual(f.events, [])
  assert.ok(existsSync(join(saved, basename(f.live))))
})

test('完整更新以隔离构建的扩展生成同批 Profile，并在启动核验失败时恢复原字节', async t => {
  for (const failure of ['none', 'verification', 'stale-extension', 'occupied-cache', 'redirected-cache']) {
    const f = fixture(t, { failVerify: failure === 'verification' }), { programRoot, dataRoot } = f.options
    const home = f.home, profile = join(home, 'profiles/harness-platform')
    const overlay = join(profile, 'harness-platform.patch.yml'), sources = join(profile, 'harness-platform.sources.json')
    const patch = join(profile, 'cordis.patch.yml')
    const id = 'security-operations-compositions', entry = 'mcp/extensions/fixture/build.mjs'
    const previous = '.hep/state/build-cache/' + '1'.repeat(64), candidate = '.hep/state/build-cache/' + '2'.repeat(64)
    const priorPlugin = join(dataRoot, previous, 'plugin.js'), nextPlugin = join(dataRoot, candidate, 'plugin.js')
    const oldOverlay = `- insert:\n    - id: ${JSON.stringify(id)}\n      name: ${JSON.stringify(priorPlugin)}\n`
    const oldSources = JSON.stringify({ schemaVersion: 1, overlaySha256: 'stale', extensions: [{ id, output: previous }] })
    const write = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, value) }
    write(overlay, oldOverlay); write(sources, oldSources); write(patch, '[]\n')
    write(priorPlugin, 'export const revision = 1\n')
    write(join(dataRoot, previous, 'package.json'), '{"name":"fixture-extension","type":"module"}\n')
    if (failure === 'occupied-cache') write(nextPlugin, 'parallel extension')
    if (failure === 'redirected-cache') symlinkSync(programRoot, join(dataRoot, '.tmp'), 'dir')
    write(join(dataRoot, 'mcp/compositions/README.md'), '# 编排资产\n')
    mkdirSync(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), { recursive: true })
    write(join(programRoot, 'packages/tooling/hep-deploy/platform-support/profile/package.json'), '{}\n')
    write(join(programRoot, 'packages/tooling/hep-deploy/platform-support/profile/pnpm-workspace.yaml'), 'packages: []\n')
    write(join(programRoot, 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml'), '# fixture\n')
    write(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-update-test',
      legacyRoots: [], extensions: [{ id, path: 'mcp', entry }] }))
    write(join(dataRoot, entry), `import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
      if (process.env.HARNESS_ASSET_ROOT === ${JSON.stringify(dataRoot)}) throw new Error('extension build reached live data');
      const output = join(process.env.HARNESS_ASSET_ROOT, ${JSON.stringify(candidate)});
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'plugin.js'), 'export const revision = 2\\n');
      writeFileSync(join(output, 'package.json'), '{"name":"fixture-extension","type":"module"}\\n');
      console.log(output);`)
    const inspect = f.services.inspect
    f.services.inspect = async (...args) => ({ ...await inspect(...args), profileVersion: '0.3.0-rc.1',
      overlay: { path: overlay, text: oldOverlay }, userPatch: { path: patch, text: '[]\n' },
      extensions: [{ id, entry: join(dataRoot, entry), output: join(dataRoot, previous) }],
      loadedExtension: { id, sourceDigest: '1'.repeat(64) } })
    const lifecycle = f.services.lifecycle
    f.services.lifecycle = async action => {
      if (action === 'stop' && !f.events.includes('start')) {
        assert.equal(readFileSync(overlay, 'utf8'), oldOverlay)
        assert.equal(readFileSync(sources, 'utf8'), oldSources)
        assert.equal(existsSync(nextPlugin), false)
      }
      await lifecycle(action)
    }
    const verify = f.services.verify
    f.services.verify = async (...args) => {
      const activated = !f.events.includes('verify')
      if (activated) {
        assert.match(readFileSync(overlay, 'utf8'), new RegExp(candidate))
        const applied = JSON.parse(readFileSync(sources, 'utf8'))
        assert.deepEqual(applied.extensions, [{ id, output: candidate }])
        assert.equal(applied.overlaySha256, sha256File(overlay))
        assert.equal(readFileSync(nextPlugin, 'utf8'), 'export const revision = 2\n')
      }
      const result = await verify(...args)
      return { ...result, state: activated ? { ...result.state, pid: 456, birth: 'started' } : result.state,
        loadedExtension: { id, sourceDigest: activated && failure !== 'stale-extension' ? '2'.repeat(64) : '1'.repeat(64) } }
    }
    if (failure === 'occupied-cache') {
      await assert.rejects(updatePlatform(f.options, f.services), /现有目标制品或依赖与本批不符/)
      assert.deepEqual(f.events, ['build'])
      assert.equal(readFileSync(nextPlugin, 'utf8'), 'parallel extension')
      assert.equal(readFileSync(sources, 'utf8'), oldSources)
    } else if (failure === 'redirected-cache') {
      await assert.rejects(updatePlatform(f.options, f.services), /存储位置须为实体目录/)
      assert.deepEqual(f.events, ['build'])
      assert.equal(existsSync(nextPlugin), false)
      assert.equal(readFileSync(sources, 'utf8'), oldSources)
    } else if (failure !== 'none') {
      await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
      assert.equal(readFileSync(overlay, 'utf8'), oldOverlay)
      assert.equal(readFileSync(sources, 'utf8'), oldSources)
      assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
    } else {
      const applied = await updatePlatform(f.options, f.services)
      assert.equal(applied.status, 'applied')
      assert.deepEqual(applied.workspaceExtension, { id, previousDigest: '1'.repeat(64), candidateDigest: '2'.repeat(64), loadedDigest: '2'.repeat(64) })
      assert.equal(readFileSync(f.live, 'utf8'), 'new-code')
      assert.deepEqual(readdirSync(join(dataRoot, '.tmp/work')), [])
      assert.deepEqual(readdirSync(join(dataRoot, '.hep/state/build-cache')).sort(), ['1'.repeat(64), '2'.repeat(64)])
    }
    assert.equal(readFileSync(priorPlugin, 'utf8'), 'export const revision = 1\n')
  }
})

test('渲染后的 Profile 模板随程序更新，核验失败一并恢复', async t => {
  for (const failVerify of [false, true]) {
    const f = fixture(t, { failVerify }), build = f.services.build
    const home = f.home
    const target = join(home, 'profiles/harness-platform/harness-platform.patch.yml')
    const patch = join(target, '../cordis.patch.yml'), retained = '- id: retained\n'
    const original = '- id: llm-openai-codex\n' + retained
    mkdirSync(join(target, '..'), { recursive: true }); writeFileSync(target, 'old-profile')
    writeFileSync(patch, original)
    f.services.build = async (...args) => {
      const entries = await build(...args), source = join(args[1], 'profile.yml'), user = join(args[1], 'cordis.patch.yml')
      writeFileSync(source, 'new-profile')
      writeFileSync(user, codexPatchForUpdate(home))
      return [...entries, { source, target }, { source: user, target: patch }]
    }
    if (failVerify) await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
    else assert.equal((await updatePlatform(f.options, f.services)).activation, 'managed-restart')
    assert.equal(readFileSync(target, 'utf8'), failVerify ? 'old-profile' : 'new-profile')
    assert.equal(readFileSync(patch, 'utf8'), failVerify ? original : retained)
  }
})

test('原地构建与stage相同但尚未激活时仍定向重载；在途任务阻止重载', async t => {
  for (const busy of [[], [{ kind: 'session', id: 'inflight', state: 'running' }]]) {
    const f = fixture(t, { initialBusy: busy, afterBuildBusy: busy })
    writeFileSync(f.live, 'new-code')
    const inspect = f.services.inspect
    f.services.inspect = async (...args) => ({ ...await inspect(...args), pendingActivation: true })
    const report = await updatePlatform(f.options, f.services)
    assert.deepEqual(report.changed, [])
    assert.equal(report.status, busy.length ? 'busy' : 'applied')
    assert.equal(report.activation, busy.length ? 'none' : 'managed-restart')
    assert.deepEqual(f.events, busy.length ? ['build'] : ['build', 'stop', 'start', 'verify'])
  }
})

test('应用后核验失败恢复旧制品和原启动参数，不改源码或数据', async t => {
  const f = fixture(t, { failVerify: true })
  const programSource = join(f.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/src/index.ts')
  const sourceDigest = sha256File(programSource)
  const workspace = join(f.options.dataRoot, 'workspace.json')
  const workspaceDigest = sha256File(workspace)
  await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  assert.equal(sha256File(programSource), sourceDigest)
  assert.equal(sha256File(workspace), workspaceDigest)
  assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify', 'stop', 'restore', 'verify'])
})

test('管理更新重启后仍看到原 PID 和启动代次时恢复旧制品', async t => {
  const f = fixture(t)
  stageManagementFixture(f)
  const original = await f.services.inspect()
  const verify = f.services.verify
  f.services.verify = async (...args) => {
    const verified = await verify(...args)
    return f.events.includes('restore') ? verified : { ...verified, state: original.state }
  }
  await assert.rejects(updatePlatform({ ...f.options, managementOnly: true }, f.services), /仍在原进程代次.*旧制品已恢复并核验/)
  assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify', 'stop', 'restore', 'verify'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

test('管理更新在首页可访问但模块未就绪时回退，旧代模块通过才确认恢复', async t => {
  for (const recoveryReady of [true, false]) await t.test(recoveryReady ? '旧代恢复后就绪' : '旧代恢复后仍未就绪', async t => {
    const f = fixture(t)
    let ready = true
    const server = createServer((request, response) => {
      if (request.url !== '/hep/readyz') return response.writeHead(303, { location: '/hep/login' }).end()
      response.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ready }))
    })
    server.listen(0, '127.0.0.1')
    t.after(() => {
      server.closeAllConnections()
      return new Promise(done => server.close(done))
    })
    await once(server, 'listening')
    const port = server.address().port, url = `http://127.0.0.1:${port}/hep/`
    const inspect = f.services.inspect, verify = f.services.verify, lifecycle = f.services.lifecycle
    const select = observation => ({ ...observation, state: { ...observation.state, pid: process.pid,
      birth: processBirth(process.pid), port, url } })
    f.services.inspect = async options => select(await inspect(options))
    f.services.verify = async (options, activation) => {
      assert.equal(activation, 'managed-restart')
      const verified = select(await verify(options))
      await waitForPlatformModuleReadiness(verified.state, 1_000)
      return verified
    }
    f.services.lifecycle = async (...args) => {
      await lifecycle(...args)
      if (args[0] === 'start') ready = false
      if (args[0] === 'restore') ready = recoveryReady
    }
    const state = select(await inspect(f.options)).state
    const record = join(f.options.dataRoot, '.hep/state/platform-service/state.json')
    mkdirSync(join(record, '..'), { recursive: true })
    writeFileSync(record, JSON.stringify(state))
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 303)
    await assert.rejects(updatePlatform(f.options, f.services), error => {
      assert.match(error.message, /平台模块未就绪（HTTP 503）/)
      assert.match(error.message, recoveryReady ? /旧制品已恢复并核验/ : /旧制品恢复未确认/)
      return true
    })
    assert.deepEqual(f.events, ['build', 'stop', 'start', 'verify', 'stop', 'restore', 'verify'])
    assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
  })
})

test('停止命令失败但原进程仍可核验时保持旧制品，不重复启动', async t => {
  const f = fixture(t)
  f.services.lifecycle = async action => { f.events.push(action); throw Error('fixture stop failed') }
  await assert.rejects(updatePlatform(f.options, f.services), /旧制品已恢复并核验/)
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code'); assert.deepEqual(f.events, ['build', 'stop', 'verify'])
})

test('源码更新需要重启时，私有挂载失败会保留原平台和已装载制品', async t => {
  const f = fixture(t)
  const manager = join(f.programRoot, 'manager-workspace')
  const bin = join(f.programRoot, 'mount-test-bin')
  mkdirSync(manager)
  mkdirSync(join(f.programRoot, '.git'))
  mkdirSync(bin)
  writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\necho "fixture: 私有挂载不可用" >&2\nexit 1\n', { mode: 0o700 })
  const inspect = f.services.inspect
  f.services.inspect = async options => {
    const state = await inspect(options)
    return { ...state, environment: { ...state.environment, PATH: bin, HARNESS_MANAGER_WORKSPACE_ROOT: manager } }
  }
  await assert.rejects(updatePlatform(f.options, f.services), /bubblewrap 无法建立管理工作区私有挂载：fixture: 私有挂载不可用/)
  assert.deepEqual(f.events, ['build'])
  assert.equal(readFileSync(f.live, 'utf8'), 'old-code')
})

async function activityFixture(t, responses) {
  const f = fixture(t)
  mkdirSync(join(f.options.dataRoot, '.hep/state/credentials'), { recursive: true })
  writeFileSync(join(f.options.dataRoot, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'fixture', password: 'fixture' }))
  const requested = []
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.connection, 'close', '启停前后的核验必须使用新连接')
    if (request.url === '/hep/login') {
      const pending = responses.login?.()
      if (pending) { response.writeHead(pending); response.end(); return }
      const name = `dsh-auth-${createHash('sha256').update(request.headers.host).digest('base64url')}`
      response.writeHead(303, { 'set-cookie': [`${name}=fixture; Path=/hep/`, 'harness_platform_session=; Max-Age=0; Path=/'] }); response.end(); return
    }
    assert.match(request.headers.cookie, /^dsh-auth-[A-Za-z0-9_-]+=fixture$/)
    const endpoint = request.url.replace(/^\/hep\/(api|harness-platform)\//, '')
    requested.push(endpoint)
    let value = endpoint === 'inventory' ? { root: f.options.dataRoot, workspace: { id: 'workspace-update-test', root: f.options.dataRoot } } : responses[endpoint]
    if (typeof value === 'function') {
      let body = ''; for await (const chunk of request) body += chunk
      value = await value(JSON.parse(body).payload)
    }
    response.writeHead(value === undefined ? 503 : 200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value === undefined ? {} : { result: { ok: true, value } }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const state = { url: `http://127.0.0.1:${server.address().port}/hep/` }
  return { ...f, state, requested }
}

test('启动 bootstrap 尚未装载登录路由时等待装载，错误凭据立即失败', async t => {
  let attempts = 0
  const f = await activityFixture(t, { login: () => ++attempts < 2 ? 404 : undefined,
    'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(attempts, 2)
  const denied = await activityFixture(t, { login: () => 401 })
  await assert.rejects(readUpdateActivity(denied.options, denied.state, 'workspace-update-test'), /HTTP 401/)
})

test('在线只读核对覆盖原生会话、管理提案和评测、SDK任务，不从摘要推断空闲', async t => {
  const f = await activityFixture(t, {
    'session/list': { items: [{ sessionId: 'session-active', running: true }, { sessionId: 'assistant-active', running: false, projections: { values: { harnessPlatformAssistant: { workspace_id: 'workspace-update-test', running_proposals: 1, pending_submissions: 0 } } } }] },
    'agents/eval/list': { jobs: [{ job_id: 'eval-active', status: 'cancelling' }] },
    'agents/sdk/list': [{ id: 'sdk-active', status: 'starting' }],
  })
  const busy = await readUpdateActivity(f.options, f.state, 'workspace-update-test')
  assert.deepEqual(busy.map(item => [item.kind, item.id]), [['session', 'session-active'], ['assistant', 'assistant-active'], ['evaluation', 'eval-active'], ['sdk', 'sdk-active']])
  assert.equal(f.requested.includes('assistant/status'), false)
  assert.ok(f.requested.every(endpoint => ['inventory', 'session/list', 'assistant/status', 'agents/eval/list', 'agents/sdk/list'].includes(endpoint)))
})

test('读取失败或状态缺失不被当作空闲', async t => {
  const f = await activityFixture(t, { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] } })
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /只读核对失败/)
  const malformed = await activityFixture(t, { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [{ job_id: 'broken' }] }, 'agents/sdk/list': [] })
  await assert.rejects(readUpdateActivity(malformed.options, malformed.state, 'workspace-update-test'), /评测运行状态不完整/)
})

test('新版助手在途计数直接取自原生投影，不装载历史管理会话', async t => {
  const sessions = [
    { sessionId: 'idle', running: false, proposals: 0, submissions: 0 },
    { sessionId: 'proposal', running: false, proposals: 1, submissions: 0 },
    { sessionId: 'submission', running: false, proposals: 0, submissions: 1 },
    { sessionId: 'native', running: true, proposals: 0, submissions: 0 },
  ].map(({ proposals, submissions, ...session }) => ({ ...session, projections: { values: { harnessPlatformAssistant: {
    workspace_id: 'workspace-update-test', running_proposals: proposals, pending_submissions: submissions,
  } } } }))
  const f = await activityFixture(t, { 'session/list': { items: sessions }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] })
  assert.deepEqual((await readUpdateActivity(f.options, f.state, 'workspace-update-test')).map(item => [item.kind, item.id]), [
    ['assistant', 'proposal'], ['assistant', 'submission'], ['session', 'native'],
  ])
  assert.equal(f.requested.includes('assistant/status'), false)
  sessions[0].projections.values.harnessPlatformAssistant.running_proposals = -1
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /缺少在途计数/)
  assert.equal(f.requested.includes('assistant/status'), false)
})

test('明确允许中断会话时不枚举历史，仍核对评测和 SDK 任务并标明未枚举', async t => {
  const f = await activityFixture(t, {
    'agents/eval/list': { jobs: [{ job_id: 'eval-active', status: 'running' }] },
    'agents/sdk/list': [{ id: 'sdk-active', status: 'starting' }],
  })
  assert.deepEqual(await readUpdateActivity({ ...f.options, interruptSessions: true }, f.state, 'workspace-update-test'), [
    { kind: 'session', id: '*', state: 'interruption-authorized-not-enumerated' },
    { kind: 'evaluation', id: 'eval-active', state: 'running' },
    { kind: 'sdk', id: 'sdk-active', state: 'starting' },
  ])
  assert.ok(!f.requested.includes('session/list'))
  assert.ok(!f.requested.includes('assistant/status'))
  const failed = await activityFixture(t, { 'agents/eval/list': { jobs: [] } })
  await assert.rejects(readUpdateActivity({ ...failed.options, interruptSessions: true }, failed.state, 'workspace-update-test'), /只读核对失败/)
})

test('仅客户端更新保留会话且不枚举历史，仍核对工作区和业务任务', async t => {
  const f = await activityFixture(t, {
    'agents/eval/list': { jobs: [{ job_id: 'eval-active', status: 'running' }] },
    'agents/sdk/list': [],
  })
  const busy = await readUpdateActivity({ ...f.options, clientOnly: true }, f.state, 'workspace-update-test')
  assert.deepEqual(busy, [
    { kind: 'session', id: '*', state: 'client-update-preserved-not-enumerated' },
    { kind: 'evaluation', id: 'eval-active', state: 'running' },
  ])
  assert.deepEqual(f.requested, ['inventory', 'agents/eval/list', 'agents/sdk/list'])
  await assert.rejects(readUpdateActivity({ ...f.options, clientOnly: true }, f.state, 'wrong-workspace'), /在线工作区身份不符/)
  const failed = await activityFixture(t, { 'agents/eval/list': { jobs: [] } })
  await assert.rejects(readUpdateActivity({ ...failed.options, clientOnly: true }, failed.state, 'workspace-update-test'), /只读核对失败/)
  const update = fixture(t, { target: nativeClient, afterBuildBusy: busy })
  const report = await updatePlatform({ ...update.options, clientOnly: true }, update.services)
  assert.equal(report.status, 'applied')
  assert.equal(report.activation, 'native-hmr')
  assert.deepEqual(update.events, ['build', 'verify'])
})

test('继承助手投影的子会话只核对原生运行状态，不走普通管理会话路由', async t => {
  const sessions = { items: [{ sessionId: 'child', origin: 'subagent', running: false,
    projections: { values: { harnessPlatformAssistant: { workspace_id: 'workspace-update-test' } } } }] }
  const f = await activityFixture(t, { 'session/list': sessions, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(f.requested.includes('assistant/status'), false)
  sessions.items[0].running = true
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [{ kind: 'session', id: 'child', state: 'running' }])
})

test('Run准备中与未知观察均阻止更新，兼容旧评测响应', async t => {
  const f = await activityFixture(t, {
    'session/list': { items: [] },
    'agents/eval/list': { runs: [{ run_id: 'run-created', status: 'completed' }], pending: [{ run_id: 'run-preparing', status: 'preparing' }, { legacy_id: 'old-unknown', status: 'unknown' }], errors: [] },
    'agents/sdk/list': [],
  })
  const busy = await readUpdateActivity(f.options, f.state, 'workspace-update-test')
  assert.deepEqual(busy.map(item => [item.id, item.state]), [['run-preparing', 'preparing'], ['old-unknown', 'unknown']])
})

test('局部损坏的评测控制记录不能被更新器当作空闲', async t => {
  const f = await activityFixture(t, {
    'session/list': { items: [] }, 'agents/sdk/list': [],
    'agents/eval/list': { runs: [], pending: [], errors: [{ path: 'evaluation-jobs/broken.json', message: '无法核对' }] },
  })
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /评测状态存在未核对项/)
  const malformed = await activityFixture(t, {
    'session/list': { items: [] }, 'agents/sdk/list': [],
    'agents/eval/list': { runs: [], pending: [], errors: {} },
  })
  await assert.rejects(readUpdateActivity(malformed.options, malformed.state, 'workspace-update-test'), /在途状态响应不完整/)
})

test('历史证据读取错误只在原任务终态且进程已消失时允许更新，不改写记录', async t => {
  const id = 'f10d4400-ab8b-4cf1-8f27-93660869caf3'
  const f = await activityFixture(t, {
    'session/list': { items: [] }, 'agents/sdk/list': [],
    'agents/eval/list': { runs: [], pending: [], errors: [{ path: `evaluation-jobs/${id}.json`, code: 'run_read_failed' }] },
  })
  const folder = join(f.options.dataRoot, '.hep/state/evaluation-jobs'); mkdirSync(folder, { recursive: true })
  const path = join(folder, `${id}.json`), job = { job_id: id, workspace_id: 'workspace-update-test', asset_root: f.options.dataRoot,
    status: 'failed', pid: 2147483647, process_start: '123' }
  const before = JSON.stringify(job); writeFileSync(path, before)
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(readFileSync(path, 'utf8'), before)
  for (const change of [{ status: 'running' }, { workspace_id: 'other' }, { pid: undefined }, { pid: process.pid, process_start: processBirth(process.pid) }]) {
    writeFileSync(path, JSON.stringify({ ...job, ...change }))
    await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /评测状态存在未核对项/)
  }
})

test('已受理组合阻止更新，完成后可继续；只读核对不重新执行上游', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses)
  mkdirSync(join(f.options.dataRoot, 'mcp'))
  writeFileSync(join(f.options.dataRoot, 'mcp/manager.json'), JSON.stringify({ schemaVersion: 2, servers: [], groups: [] }))
  const store = createCompositionExecutionStore({ workspaceId: workspaceIdentity(f.options.dataRoot).id,
    directory: mcpLocalPath(f.options.dataRoot, 'executions'), scratchRoot: f.options.dataRoot })
  let release, calls = 0, queries = 0
  const pending = store.execute('composition-pending', { composition_id: 'fixture', version: 'published', revision: 'fixture', input_sha256: 'fixture', config_sha256: 'fixture', implementation_sha256: 'fixture' }, async () => {
    calls++; await new Promise(resolve => { release = resolve }); return { completed: true }
  })
  t.after(() => release())
  responses['mcp/compositionExecution'] = payload => { queries++; return store.read(payload.execution_id) }
  const inspect = f.services.inspect
  f.services.inspect = async options => ({ ...await inspect(options), busy: await readUpdateActivity(options, f.state, 'workspace-update-test') })
  const busy = await updatePlatform(f.options, f.services)
  assert.equal(busy.status, 'busy'); assert.deepEqual(busy.busy, [{ kind: 'composition', id: 'composition-pending', state: 'running' }]); assert.deepEqual(f.events, ['build'])
  assert.ok(existsSync(join(f.options.dataRoot, '.hep/state/mcp/executions/composition-pending.json')))
  assert.equal(calls, 1); assert.equal(queries, 2)
  release(); await pending
  const applied = await updatePlatform(f.options, f.services)
  assert.equal(applied.status, 'applied'); assert.equal(calls, 1); assert.ok(queries >= 3)
  assert.ok(!f.requested.includes('mcp/executeComposition'))
})

test('旧磁盘running以服务器unknown为准，无回执时兼容没有新端点的版本', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses)
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  const directory = join(f.options.dataRoot, '.hep/state/mcp-composition-executions'); mkdirSync(directory, { recursive: true })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.ok(!f.requested.includes('mcp/compositionExecution'))
  const receipt = { execution_id: 'old-composition', workspace_id: 'workspace-update-test', state: 'running' }
  writeFileSync(join(directory, 'old-composition.json'), JSON.stringify(receipt))
  responses['mcp/compositionExecution'] = payload => ({ ...receipt, execution_id: payload.execution_id, state: 'unknown' })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'), [])
  assert.equal(JSON.parse(readFileSync(join(directory, 'old-composition.json'), 'utf8')).state, 'running')
})

test('组合回执或只读查询失败时拒绝空闲判断', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses), directory = join(f.options.dataRoot, '.hep/state/mcp-composition-executions')
  mkdirSync(directory, { recursive: true }); const file = join(directory, 'composition-broken.json')
  writeFileSync(file, '{')
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /回执无法读取/)
  writeFileSync(file, JSON.stringify({ execution_id: 'composition-broken', workspace_id: 'workspace-update-test', state: 'running' }))
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /只读核对失败：mcp\/compositionExecution/)
  responses['mcp/compositionExecution'] = { execution_id: 'different', workspace_id: 'workspace-update-test', state: 'responded' }
  await assert.rejects(readUpdateActivity(f.options, f.state, 'workspace-update-test'), /组合执行状态不完整/)
})

test('SDK未知状态只核对当前操作目录中的Worker', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] }, 'agents/sdk/list': [] }
  const f = await activityFixture(t, responses)
  for (const [relative, expected] of [
    ['.hep/state/instance-operations/sdk/sdk-unknown', [{ kind: 'sdk', id: 'sdk-unknown', state: 'unknown-live' }]],
    ['.hep/state/sdk-operations/sdk-unknown', []],
  ]) {
    const directory = join(f.options.dataRoot, relative)
    const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', directory], { stdio: 'ignore' })
    await once(worker, 'spawn'); t.after(() => worker.kill())
    responses['agents/sdk/list'] = [{ id: 'sdk-unknown', instance_id: 'sdk-fixture', status: 'unknown', worker_pid: worker.pid }]
    const busy = await readUpdateActivity(f.options, f.state, 'workspace-update-test')
    assert.deepEqual(busy, expected)
  }
})

test('SDK 未知状态通过登记的物理容器名核对存活状态', async t => {
  const responses = { 'session/list': { items: [] }, 'agents/eval/list': { jobs: [] },
    'agents/sdk/list': [{ id: 'sdk-unknown', instance_id: 'sdk-fixture', status: 'unknown' }] }
  const f = await activityFixture(t, responses)
  const data = f.options.dataRoot, directory = join(data, '.hep/state/instances/sdk-fixture')
  const physicalName = 'hep-workspace-update-test-sdk-fixture-dsh'
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'instance.json'), JSON.stringify({
    name: 'sdk-fixture', source_id: 'business:sdk-fixture', asset_root: data,
    workspace_id: 'workspace-update-test', container_name: physicalName, sdk_operation_id: 'sdk-unknown',
  }))
  const bin = join(data, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
test "$1" = container && test "$2" = inspect && test "$5" = ${physicalName} || exit 9
echo true
`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = bin + ':' + path
  t.after(() => { process.env.PATH = path })
  assert.deepEqual(await readUpdateActivity(f.options, f.state, 'workspace-update-test'),
    [{ kind: 'sdk', id: 'sdk-unknown', state: 'unknown-live' }])
})

test('受管恢复直接复用原命令、HOME与地址，不依赖当前源码重新渲染Profile', async t => {
  const f = fixture(t), probe = createServer()
  probe.listen(0, '127.0.0.1'); await once(probe, 'listening')
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve))
  const script = join(f.programRoot, 'previous-runtime.mjs'), service = join(f.options.dataRoot, '.hep/state/platform-service')
  mkdirSync(service, { recursive: true })
  writeFileSync(script, `
    import { createServer } from 'node:http'
    createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      const body = request.url === '/hep/healthz'
        ? { alive: true }
        : { cwd: process.cwd(), home: process.env.HOME, dshHome: process.env.DSH_HOME, args: process.argv.slice(2) }
      response.end(JSON.stringify(body))
    }).listen(Number(process.env.UPDATE_TEST_PORT), '127.0.0.1')
  `)
  const patch = join(f.home, 'profiles/harness-platform/harness-platform.patch.yml')
  const environment = { ...process.env, HARNESS_PROGRAM_ROOT: f.programRoot, HARNESS_ASSET_ROOT: f.options.dataRoot, HARNESS_MANAGER_DSH_HOME: f.home, HOME: join(f.programRoot, 'original-home'), DSH_HOME: f.home, UPDATE_TEST_PORT: String(port) }
  const state = { pid: 123, birth: 'previous-process', programRoot: f.programRoot, dataRoot: f.options.dataRoot, host: '127.0.0.1', port, url: `http://127.0.0.1:${port}/hep/`, log: join(service, 'platform.log'), phase: 'running', detached: true }
  const command = [process.execPath, script, '--profile', 'harness-platform', '--patch', patch]
  try {
    const restored = await restoreManagedProcess(state, command, environment, 5000)
    const response = await fetch(restored.url), runtime = await response.json()
    assert.equal(runtime.cwd, f.options.dataRoot); assert.equal(runtime.home, environment.HOME); assert.equal(runtime.dshHome, environment.DSH_HOME)
    assert.deepEqual(runtime.args, command.slice(2)); assert.equal(managedState(f.options.dataRoot, f.programRoot).pid, restored.pid)
    const lock = openSync(service, constants.O_RDONLY | constants.O_DIRECTORY)
    try { assert.equal(tryConfigLock(lock), true) }
    finally { closeSync(lock) }
    await assert.rejects(restoreManagedProcess(state, command, environment, 5000), /已有受管进程/)
  } finally {
    const child = managedState(f.options.dataRoot, f.programRoot)
    if (child && processBirth(child.pid) === child.birth) {
      try { process.kill(-child.pid, 'SIGTERM') } catch {}
      for (let i = 0; i < 100 && processBirth(child.pid) === child.birth; i++) await delay(20)
    }
  }
})
