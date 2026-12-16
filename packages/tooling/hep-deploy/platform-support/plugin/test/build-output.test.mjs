import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, relative, resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createRequire } from 'node:module'
import { linkPlatformFixtureModules } from '../../../../../../tests/support/testkit.mts'
import { compiledModuleReferences } from '../../../profile/artifact-references.mts'
import { nativeManagementPackages, nativePlugins, platformSupportSources } from '../../../../../host/hep-context/contracts/plugin-catalog.ts'

const plugin = resolve(import.meta.dirname, '..'), root = resolve(plugin, '../..')
const buildPath = 'packages/tooling/hep-deploy/build/platform-bundles.mts'
const runBuild = (args, cwd = plugin, entry = join(root, buildPath)) =>
  execFileSync(process.execPath, [entry, ...args], { cwd, stdio: 'pipe' })
const native = nativePlugins(root), management = nativeManagementPackages(root)
const nativeClient = management.find(node => node.id === 'C01')
const deliveryWorker = management.find(node => node.id === 'H08').privateEntries[0]
const clientOutput = nativeClient.stagedOutput
const evaluationDriverOutputs = ['dsh-eval-common.mjs', 'evaluation-wait.mjs']
const nativeMcpManifest = 'packages/host/hep-mcp/resources/native-manager/manifest.json'
const supportCompatibility = {
  'runtime-mcp-client': [['hep-mcp/native-client-loader', ['loadMcpClientRuntime']]],
  'mcp-workspace': [['hep-mcp/mcp-configuration-scope', ['platformMcpConfigurationScope', 'readPlatformMcpSharedToken']]],
  'business-mcp-access': [['hep-business-control/mcp-access', ['createMcpAccess']]],
  'managed-rpc': [
    ['hep-context/model-credential', ['withoutPlatformInjectedModelCredential']],
    ['hep-context/business-default', ['instanceModelSelection']],
    ['hep-instances/model-projection', ['platformModelProjection']],
    ['hep-instances/model-settings', ['registerModelSettings']],
    ['hep-business-control/managed-rpc', ['managedRpc', 'managementService']],
  ],
  'business-control-services': [
    ['hep-instances/instance-access', ['createAgentAccessHandler', 'createAgentAccessManagement',
      'createExternalAccessHandler', 'createExternalInstancesHandler']],
    ['hep-instances/gateway-registration', ['businessAccess', 'businessAccessPath', 'preflightGatewayRegistration']],
    ['hep-instances/business-instance', ['pendingInstanceDelete']],
    ['hep-business-control/configuration', ['businessProviderBindingDigest']],
    ['hep-business-control/contract', ['builtinProviderIds']],
    ['hep-business-control/postgres-authority', ['nativeScheduleAuthorityStore']],
    ['hep-business-control/managed-rpc', ['managedRpc']],
    ['hep-context/rpc-result', ['failure']],
  ],
  'host-context': [
    ['hep-context/source-lock', ['readDshSourceLock']],
    ['hep-context/manager-home', ['managerHome']],
    ['hep-context/workspace', ['appliedPlatform', 'businessAgentsRoot', 'programRoot', 'workspaceConfigPath', 'workspaceIdentity']],
    ['hep-context/paths', ['instanceStateRoot', 'workspaceLocalPath']],
    ['hep-context/repository-remotes', ['sameRepositorySource', 'transportCandidates']],
    ['hep-context/dsh-runtime', ['runtimeModule']],
    ['hep-persistence-postgres/evaluation-registration', ['evaluationEnabled', 'evaluationStaging']],
  ],
  'asset-foundation': [
    ['hep-context/config-lock', ['openConfigLock', 'tryConfigLock']],
    ['hep-context/paths', ['workspaceLocalRelativePath']],
    ['hep-context/workspace', ['businessAgentsRoot']],
    ['hep-assets/asset-files', ['dataPath', 'atomicWrite', 'sha256']],
    ['hep-assets/candidate-files', ['assertAssetPath', 'BOOTSTRAP_ENV', 'candidateDigest', 'candidateFiles',
      'candidateSnapshotAsync', 'containsLiteralLlmKey']],
    ['hep-assets/harness-runtime', ['parseHarnessRuntime']],
    ['hep-assets/version-id', ['VERSION_ID']],
    ['hep-context/redaction', ['redactInstanceText', 'redactText']],
    ['hep-context/rpc-result', ['failure as rpcFailure']],
    ['hep-context/manager-home', ['managerHome']],
    ['hep-assets/asset-rpc', ['RpcError', 'agentIdField', 'failure', 'ok', 'optionalString', 'redact', 'repoRelative', 'stringField']],
    ['hep-assets/business-identity', ['businessAssetRootExclusions', 'businessGitPathspec', 'businessIdentity',
      'businessIdentityPath', 'businessSelector', 'BUSINESS_AGENT_ID', 'BUSINESS_VARIANT_ID']],
  ],
  'evaluation-foundation': [
    ['hep-context/platform-rpc', ['isEvaluationAction']],
    ['hep-context/rpc-result', ['failure as rpcFailure']],
    ['hep-assets/asset-rpc', ['RpcError', 'agentIdField', 'failure', 'ok', 'optionalString', 'redact',
      'repoRelative', 'requireObject', 'rootOf', 'stringField']],
    ['hep-assets/asset-files', ['dataPath']],
    ['hep-assets/business-identity', ['BUSINESS_AGENT_ID', 'businessIdentityPath', 'readBusinessIdentity']],
    ['hep-assets/version-id', ['VERSION_ID']],
    ['hep-context/workspace', ['businessAgentsRoot', 'programRoot', 'workspaceIdentity']],
    ['hep-context/paths', ['workspaceLocalPath']],
    ['hep-context/manager-home', ['managerHome']],
    ['hep-context/redaction', ['redactText']],
    ['hep-business-control/managed-rpc', ['managedRpc']],
    ['hep-instances/model-projection', ['platformModelProjection']],
    ['hep-evaluation/model-attempts', ['isLocalModelRoute', 'MODEL_DELIVERY_RECEIPT', 'modelInvocationEvidence', 'normalizeTokenUsage']],
    ['hep-assets/local-capabilities', ['parseLocalCapabilities']],
    ['hep-persistence-postgres/evaluation-registration', ['evaluationEnabled', 'evaluationStaging']],
    ['hep-persistence-postgres/evaluation-format', ['firstEvaluationLine', 'runIdPattern']],
    ['hep-persistence-postgres/feedback-store', ['createFeedbackStore']],
    ['hep-context/model-credential', ['withoutPlatformInjectedModelCredential']],
    ['hep-evaluation/mcp-fixture', ['validateMcpFixture']],
  ],
  'composition-assets': [
    ['hep-mcp/implementation-files', ['mcpImplementationFiles']],
    ['hep-mcp/workflow-sequence', ['compileSequence']],
  ],
}
const watched = ['packages/tooling/hep-deploy/platform-support/plugin/lib/index.js', 'packages/tooling/hep-deploy/platform-support/plugin/lib/client.js', 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-browser.js',
  'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js', 'packages/tooling/hep-deploy/platform-support/plugin/business/runtime.js',
  'packages/tooling/hep-deploy/platform-support/plugin/business/mcp-manager.js', 'packages/tooling/hep-deploy/platform-support/plugin/lib/mcp-manager.js',
  ...Object.keys(supportCompatibility).map(entry => `packages/tooling/hep-deploy/platform-support/plugin/lib/support-${entry}.js`),
  ...['index.mjs', 'client.js', 'package.json'].map(file => 'packages/tooling/hep-deploy/platform-support/plugin/lib/native-mcp/' + file),
  'apps/web/dsh-adapter/lib/index.mjs', ...native.flatMap(node => node.artifacts.map(artifact => artifact.output))].map(file => resolve(root, file))
const snapshot = () => watched.map(file => existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null)
function filesIn(directory, base = directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) return filesIn(file, base)
    return entry.isFile() ? [relative(base, file)] : []
  }).sort()
}

function assertSupportArtifactGraph(directory, names) {
  const parser = createRequire(import.meta.url)('typescript')
  const outputs = new Set(names.map(name => join(directory, name)))
  assert.equal(outputs.size, names.length, '每份制品只登记一次')
  for (const file of outputs) {
    const tree = parser.createSourceFile(file, readFileSync(file, 'utf8'), parser.ScriptTarget.Latest, true, parser.ScriptKind.JS)
    const resolveImport = createRequire(file).resolve
    for (const specifier of compiledModuleReferences(parser, tree)) {
      if (!specifier.startsWith('.')) continue
      assert.ok(outputs.has(resolveImport(specifier)), `${basename(file)} 引用未登记制品 ${specifier}`)
    }
  }
}

async function assertSupportCompatibility(t, directory) {
  const installed = mkdtempSync(join(tmpdir(), 'hep-support-compatibility-'))
  t.after(() => rmSync(installed, { recursive: true, force: true }))
  const manifest = join(installed, 'package.json')
  copyFileSync(join(plugin, 'package.json'), manifest)
  symlinkSync(directory, join(installed, 'lib'), 'dir')
  const resolveCompatibility = createRequire(manifest).resolve
  const resolveOwner = createRequire(join(directory, 'package.json')).resolve
  const owners = new Map(management.flatMap(node => [
    ...node.entries.map(entry => [node.package + entry.key.slice(1), join(directory, entry.stagedOutput)]),
    ...node.sourceContracts.map(entry => [node.package + entry.key.slice(1), join(root, entry.source)]),
  ]))

  for (const [entry, exports] of Object.entries(supportCompatibility)) {
    const specifier = '@harness-engineering-platform/harness-platform/' + entry
    const path = resolveCompatibility(specifier)
    assert.equal(path, join(directory, `support-${entry}.js`))
    const api = await import(pathToFileURL(path).href)
    const names = []
    for (const [ownerName, bindings] of exports) {
      const ownerSpecifier = '@harness-engineering-platform/' + ownerName
      const ownerPath = resolveOwner(ownerSpecifier)
      assert.equal(ownerPath, owners.get(ownerSpecifier), ownerSpecifier)
      const owner = await import(pathToFileURL(ownerPath).href)
      for (const binding of bindings) {
        const [original, name = original] = binding.split(' as ')
        assert.ok(Object.hasOwn(owner, original), `${ownerSpecifier}#${original}`)
        assert.equal(api[name], owner[original], `${specifier}#${name}`)
        names.push(name)
      }
    }
    assert.deepEqual(Object.keys(api), names.sort(), specifier)
  }
}

function assertBrowserEntry(directory) {
  assert.equal(existsSync(join(directory, 'support-browser.js')), false)
  const require = createRequire(import.meta.url)
  const registered = []
  runInNewContext(readFileSync(join(directory, clientOutput), 'utf8'), {
    window: { __ModuleLoader__: { load: entry => registered.push(entry) } },
  })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, nativeClient.package)
  const exported = registered[0].factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? {} : require(id))
  assert.equal(exported.name, 'hep-platform-client')
  assert.equal(typeof exported.apply, 'function')
}

async function assertStagedMcpBundle(directory) {
  const bundle = join(directory, 'native-mcp')
  assert.deepEqual(filesIn(bundle), ['client.js', 'index.mjs', 'package.json'])
  const manifestPath = join(bundle, 'package.json')
  const bytes = readFileSync(manifestPath)
  assert.deepEqual(bytes, readFileSync(join(root, nativeMcpManifest)))
  const manifest = JSON.parse(bytes)
  assert.equal(manifest.name, 'dsh-web-mcp-manager')
  assert.equal(manifest.main, './index.mjs')
  assert.equal(manifest.dsh.client.platform, 'web')
  const require = createRequire(manifestPath)
  const nodeEntry = require.resolve(manifest.name)
  const clientEntry = require.resolve(manifest.name + '/client')
  assert.equal(nodeEntry, join(bundle, 'index.mjs'))
  assert.equal(clientEntry, join(bundle, 'client.js'))
  await linkPlatformFixtureModules(directory, new Map(native.map(node =>
    [node.package, dirname(dirname(join(directory, node.stagedOutput)))])))
  const server = await import(pathToFileURL(nodeEntry).href)
  assert.equal(server.name, 'mcp-session-manager')
  assert.deepEqual(server.inject, ['agents', 'tools', 'webServer', 'connection'])
  assert.equal(typeof server.apply, 'function')

  const registered = []
  runInNewContext(readFileSync(clientEntry, 'utf8'), {
    window: { __ModuleLoader__: { load: entry => registered.push(entry) } },
  })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, manifest.name)
  const client = registered[0].factory(require)
  assert.deepEqual(Array.from(client.inject), ['slots', 'configForms', 'remote', 'remote.settings'])
  assert.equal(typeof client.apply, 'function')

  const thin = join(directory, 'business/mcp-manager.js')
  assert.equal(readFileSync(thin, 'utf8'), 'export * from "../mcp-manager.js";\n')
  const manager = await import(pathToFileURL(join(directory, 'mcp-manager.js')).href)
  const compatibility = await import(pathToFileURL(thin).href)
  assert.equal(compatibility.name, server.name)
  assert.equal(compatibility.apply, manager.apply)
}

test('隔离构建不覆盖平台、业务薄入口或原生 Web 的已装载制品，且输出引用可解析', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-verification-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = snapshot()
  const linkedRoot = join(directory, 'linked-program')
  symlinkSync(root, linkedRoot, 'dir')
  runBuild(['--out-dir', directory], plugin, join(linkedRoot, buildPath))
  assert.deepEqual(snapshot(), before)
  for (const file of ['agent-access-connector.js', 'dsh-web/index.mjs']) assert.ok(existsSync(join(directory, file)), file)
  assert.equal(existsSync(join(directory, 'support-host-web.js')), false)
  for (const node of native) for (const artifact of node.artifacts) assert.ok(existsSync(join(directory, artifact.stagedOutput)), artifact.stagedOutput)
  assert.equal(existsSync(join(directory, 'agent-deployment-worker.js')), false)
  const standalone = await import(pathToFileURL(join(directory, 'standalone-bootstrap.js')).href)
  const config = [{ insert: [{ id: 'hep-business-runtime', name: '/platform/runtime.js' }, { id: 'native-tool', name: 'native-tool' }] }]
  assert.deepEqual(standalone.projectManagedPatch(JSON.stringify(config)), [{ insert: [{ id: 'native-tool', name: 'native-tool' }] }])
  assertBrowserEntry(directory)
  await assertStagedMcpBundle(directory)
})
test('非法输出参数在任何构建副作用前拒绝', () => {
  const before = snapshot()
  const readOnlyBuild = args => execFileSync(process.execPath, ['--permission', '--allow-fs-read=*', join(root, buildPath), ...args], {
    cwd: plugin, stdio: 'pipe',
  })
  assert.throws(() => readOnlyBuild(['--out-dir']), /ERR_PARSE_ARGS_INVALID_OPTION_VALUE/)
  assert.throws(() => readOnlyBuild(['--unsupported']), /ERR_PARSE_ARGS_UNKNOWN_OPTION/)
  assert.throws(() => readOnlyBuild(['--management-only']), /--management-only 需要独立输出目录/)
  assert.throws(() => readOnlyBuild(['--out-dir', plugin, '--management-only', '--client-only']), /--management-only 需要独立输出目录/)
  assert.throws(() => readOnlyBuild(['--out-dir', 'lib', '--management-only']), /不能是当前平台的 lib/)
  assert.deepEqual(snapshot(), before)
})

test('客户端更新从启动目录解析相对输出路径，只暂存管理客户端', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'hep-build-client-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const directory = join(cwd, 'candidate')
  const before = snapshot()
  runBuild(['--out-dir', 'candidate', '--client-only'], cwd)
  assert.deepEqual(filesIn(directory), [clientOutput])
  assertBrowserEntry(directory)
  assert.deepEqual(snapshot(), before)
})

test('评测运行制品暂存模型 Hook、H06 入口、构建证据入口和资产来源', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-evaluation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = snapshot()
  runBuild(['--out-dir', directory, '--evaluation-only'])
  const evaluation = management.find(node => node.id === 'H06')
  const { entries } = evaluation
  const contract = entries.find(entry => entry.key === './contract')
  const comparison = entries.find(entry => entry.key === './comparison')
  const sourceGroup = entries.find(entry => entry.key === './decision-source-group')
  const frozenInput = entries.find(entry => entry.key === './frozen-input')
  const runReport = entries.find(entry => entry.key === './run-report')
  const runs = entries.find(entry => entry.key === './runs')
  const scenarioAnalysis = entries.find(entry => entry.key === './scenario-analysis')
  const engineering = management.find(node => node.id === 'H05')
  const compiler = engineering.entries.find(entry => entry.key === './asset-compiler')
  const assetBuild = engineering.entries.find(entry => entry.key === './asset-build')
  const dependencies = engineering.entries.find(entry => entry.key === './asset-dependencies')
  const assets = management.find(node => node.id === 'H02')
  const assetSource = assets.entries.find(entry => entry.key === './source')
  assert.ok(contract && comparison && sourceGroup && frozenInput && runReport && runs && scenarioAnalysis && compiler && assetBuild && dependencies && assetSource)
  assert.deepEqual(filesIn(directory), [...evaluationDriverOutputs, 'model-runtime.js', 'model-binding-runtime.js',
    contract.stagedOutput, comparison.stagedOutput, sourceGroup.stagedOutput, frozenInput.stagedOutput, runReport.stagedOutput,
    runs.stagedOutput, scenarioAnalysis.stagedOutput, compiler.stagedOutput, assetBuild.stagedOutput, dependencies.stagedOutput, assetSource.stagedOutput].sort())
  await linkPlatformFixtureModules(directory, new Map([assets, engineering, evaluation].map(node =>
    [node.package, dirname(dirname(join(directory, node.stagedOutput)))])))
  const stage = createRequire(join(directory, 'package.json'))
  const loadEntry = (owner, entry) => {
    const file = stage.resolve(owner.package + entry.key.slice(1))
    assert.equal(file, join(directory, entry.stagedOutput))
    return import(pathToFileURL(file).href)
  }
  const modelBinding = await import(pathToFileURL(join(directory, 'model-binding-runtime.js')).href)
  assert.equal(modelBinding.name, 'harness-model-binding')
  assert.equal(typeof modelBinding.apply, 'function')
  const fromEngineering = createRequire(join(directory, dependencies.stagedOutput))
  assert.equal(fromEngineering.resolve(assets.package + '/source'), join(directory, assetSource.stagedOutput))
  const compilerModule = await loadEntry(engineering, compiler)
  const compilerReceipt = compilerModule.assetCompiler(root).receipt
  assert.equal(compilerReceipt.typescript, '5.9.3')
  assert.equal(compilerReceipt.esbuild, '0.25.12')
  assert.equal(typeof compilerModule.compileManagedAsset, 'function')
  const assetBuildModule = await loadEntry(engineering, assetBuild)
  assert.equal(typeof assetBuildModule.assetBuildReviewEvidence, 'function')
  const sourceModule = await loadEntry(assets, assetSource)
  assert.equal(typeof sourceModule.assetDependencySource, 'function')
  const dependencyModule = await loadEntry(engineering, dependencies)
  const emptySource = dependencyModule.resolvePreparedAssetDependencies(directory, '')
  assert.equal(emptySource.status, 'pending')
  assert.match(emptySource.reasons.join('\n'), /业务来源不能为空/)
  const comparisonModule = await loadEntry(evaluation, comparison)
  assert.equal(typeof comparisonModule.compareFrozenRuns, 'function')
  assert.equal(typeof comparisonModule.compareFrozenRunsWithReport, 'function')
  const frozenInputModule = await loadEntry(evaluation, frozenInput)
  assert.equal(typeof frozenInputModule.casesDigest, 'function')
  const runReportModule = await loadEntry(evaluation, runReport)
  assert.equal(typeof runReportModule.renderRunReport, 'function')
  const scenarioAnalysisModule = await loadEntry(evaluation, scenarioAnalysis)
  assert.equal(typeof scenarioAnalysisModule.validateAnalysis, 'function')
  assert.deepEqual(snapshot(), before)
})

test('管理平台更新保留完整的服务端共享构建图，仅暂存管理制品', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-management-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const before = snapshot()
  runBuild(['--out-dir', directory, '--management-only'])
  const index = JSON.parse(readFileSync(join(directory, 'composition-source-index.json'), 'utf8'))
  const server = index.artifacts.map(artifact => basename(artifact.path))
  assert.equal(existsSync(join(directory, 'agent-deployment-worker.js')), false)
  assert.equal(deliveryWorker.output, 'packages/host/hep-delivery/lib/worker.js')
  assert.match(readFileSync(join(directory, deliveryWorker.stagedOutput), 'utf8'), /@harness-engineering-platform\/hep-deploy\/agent-pack/)
  for (const output of platformSupportSources(root)) {
    assert.ok(server.includes(output.entry + '.js'), output.entry)
  }
  for (const path of ['packages/host/hep-mcp/contracts/native-client-loader.ts', 'packages/host/hep-mcp/contracts/mcp-configuration-scope.ts',
    'packages/host/hep-business-control/src/mcp-access.ts']) {
    assert.ok(index.files.some(file => file.path === path), path)
  }
  for (const path of ['packages/tooling/hep-deploy/package.json', 'packages/tooling/hep-deploy/mcp-schema-migration.mts',
    'packages/tooling/hep-deploy/mcp-migration-layout.json', nativeMcpManifest]) {
    const hash = createHash('sha256').update(readFileSync(join(root, path))).digest('hex')
    assert.deepEqual(index.files.find(file => file.path === path), { path, sha256: hash })
  }
  const retiredPaths = ['packages/tooling/hep-deploy/platform-support/plugin/native-mcp/package.json', 'packages/tooling/hep-deploy/platform-support/plugin/business/mcp-manager.ts',
    ...Object.keys(supportCompatibility).map(entry => `packages/tooling/hep-deploy/platform-support/plugin/src/support/${entry}.ts`)]
  for (const retired of retiredPaths) {
    assert.equal(existsSync(join(root, retired)), false, retired)
    assert.equal(index.files.some(file => file.path === retired), false, retired)
  }
  const mcp = management.find(node => node.id === 'H03')
  const clientCore = mcp.entries.find(entry => entry.key === './client-core')
  assert.ok(clientCore)
  assert.ok(index.files.some(file => file.path === clientCore.source))
  const contractProbe = mcp.entries.find(entry => entry.key === './contract-probe')
  assert.ok(contractProbe)
  assert.ok(index.files.some(file => file.path === contractProbe.source))
  const mcpHost = readFileSync(join(directory, mcp.stagedOutput), 'utf8')
  assert.ok(mcpHost.includes('from "@harness-engineering-platform/hep-persistence-postgres/mcp-contracts"'))
  for (const key of ['./group-server', './platform-gateway']) {
    const entry = mcp.entries.find(entry => entry.key === key)
    assert.ok(entry, key)
    assert.ok(index.files.some(file => file.path === entry.source), key)
    const content = readFileSync(join(directory, entry.stagedOutput), 'utf8')
    assert.ok(content.includes(`from "${mcp.package}/client-core"`), `${key} 共用已装配的 MCP 客户端核心`)
  }
  assertSupportArtifactGraph(directory, server)
  const nativeOutputs = management.flatMap(node => node.artifacts.map(artifact => artifact.stagedOutput))
  assert.deepEqual(filesIn(directory), [...new Set([
    ...server, clientOutput, ...evaluationDriverOutputs, ...nativeOutputs, 'composition-source-index.json',
  ])].sort())
  await linkPlatformFixtureModules(directory, new Map(management.map(node =>
    [node.package, dirname(dirname(join(directory, node.stagedOutput)))])))
  await assertSupportCompatibility(t, directory)
  assertBrowserEntry(directory)
  const evaluation = management.find(node => node.id === 'H06')
  const evaluationContract = evaluation.entries.find(entry => entry.key === './contract')
  assert.ok(evaluationContract, '管理更新必须包含 H06 的公共用例合同')
  const contract = await import(pathToFileURL(join(directory, evaluationContract.stagedOutput)).href)
  assert.equal(typeof contract.parseEvaluationDocument, 'function')
  if (nativeClient) {
    const entry = await import(pathToFileURL(join(directory, nativeClient.artifacts[0].stagedOutput)).href)
    assert.equal(entry.name, 'hep-platform-client')
    assert.equal(entry.apply(), undefined)
    const readPackage = directory => JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8'))
    assert.equal(readPackage(nativeClient.directory).dsh.client.platform, 'web')
    assert.equal(readPackage('packages/tooling/hep-deploy/platform-support/plugin').dsh?.client, undefined)
  }
  for (const { path, sha256 } of index.artifacts) {
    const digest = createHash('sha256').update(readFileSync(join(directory, basename(path)))).digest('hex')
    assert.equal(digest, sha256, path)
  }
  assert.deepEqual(snapshot(), before)
})
