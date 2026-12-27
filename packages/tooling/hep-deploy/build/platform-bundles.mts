import { chmod, readFile, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import type { build as compile, BuildOptions } from '../platform-support/plugin/node_modules/esbuild/lib/main.js'
import { platformClientBuildOptions } from '../../../client/hep-platform-client/build.mjs'
import { assertBusinessMcpBoundary } from './business-boundary.mts'
import { mcpImplementationFiles } from '../../../host/hep-mcp/contracts/implementation-files.ts'
import { businessMcpManagerArtifact, businessMcpManagerModule, nativeMcpArtifactDirectory, nativeMcpArtifactFiles,
  nativeMcpClientSource, nativeMcpManifestSource } from '../../../host/hep-mcp/contracts/native-manager-artifact.ts'
import { nativeManagementPackages, platformSupportSources } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { loadEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { defaultAssetRoot } from '../../../host/hep-context/contracts/paths.ts'
import { validatePlatformRemoteAccessUrl } from '../../../host/hep-context/contracts/platform-entry.ts'
import { linkNativeManagementPackagePeers } from '../profile/native-package-links.mts'

import { buildRuntimeBundles, buildRuntimeWeb, managementSources, managedModelRuntimeOptions, modelBindingRuntimeOptions, nativeMcpOptions,
  nativeNodeBuildOptions, writeStandaloneBundles } from './runtime-bundles.mts'

const programRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const pluginDirectory = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
const { build: esbuild } = createRequire(join(pluginDirectory, 'package.json'))('esbuild') as { build: typeof compile }

async function main() {
  const { values: { 'out-dir': requestedStage, 'client-only': clientOnly, 'management-only': managementOnly,
    'evaluation-only': evaluationOnly } } = parseArgs({
    options: { 'out-dir': { type: 'string' }, 'client-only': { type: 'boolean' }, 'management-only': { type: 'boolean' }, 'evaluation-only': { type: 'boolean' } },
  })
  if (requestedStage === '' || managementOnly && (!requestedStage || clientOnly) || evaluationOnly && (clientOnly || managementOnly)) {
    throw new Error('运行 node platform-bundles.mts [--out-dir DIRECTORY] [--client-only | --management-only | --evaluation-only]，其中 --management-only 需要独立输出目录')
  }
  const stageDirectory = requestedStage === undefined ? undefined : resolve(requestedStage)
  if (managementOnly && stageDirectory) {
    const realDirectory = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path)
    if (realDirectory(stageDirectory) === realDirectory(join(pluginDirectory, 'lib'))) {
      throw new Error('--management-only 的输出目录不能是当前平台的 lib')
    }
  }
  const outputDirectory = stageDirectory ?? join(pluginDirectory, 'lib')
  const outputPath = (path: string) => {
    if (path === 'lib') return outputDirectory
    if (path.startsWith('lib/')) return join(outputDirectory, path.slice(4))
    if (stageDirectory && (path === 'business' || path.startsWith('business/'))) return join(outputDirectory, path)
    return resolve(pluginDirectory, path)
  }
  const bundleOptions = (options: BuildOptions) => ({
    absWorkingDir: pluginDirectory, nodePaths: [join(pluginDirectory, 'node_modules')], ...options,
    ...(options.outfile ? { outfile: outputPath(options.outfile) } : {}),
    ...(options.outdir ? { outdir: outputPath(options.outdir) } : {}),
  })
  const build = (options: BuildOptions) => esbuild(bundleOptions(options))
  const support = platformSupportSources(programRoot)
  const supportFiles = support.filter(entry => entry.source !== undefined)
  const supportAliases = Object.fromEntries(supportFiles.map(entry => [entry.specifier, entry.source]))
  const nativeManagement = nativeManagementPackages(programRoot)
  const hostContractAliases = Object.fromEntries(nativeManagement.filter(plugin => plugin.id === 'H01' || plugin.id === 'H02')
    .flatMap(plugin => plugin.sourceContracts.filter(entry => entry.key !== './asset-error' && entry.key !== './asset-rpc')
      .map(entry => [plugin.package + entry.key.slice(1), join(programRoot, entry.source)])))
  const nativeClient = nativeManagement.find(plugin => plugin.id === 'C01')
  if (!nativeClient) throw new Error('缺少当前 C01 独立客户端入口')
  const evaluation = nativeManagement.find(plugin => plugin.id === 'H06')
  type Artifact = { output: string; stagedOutput: string }
  const nativeOutput = (artifact: Artifact) => stageDirectory ? join(outputDirectory, artifact.stagedOutput) : join(programRoot, artifact.output)
  const buildNativeNode = (entry: Artifact & { source: string }, define?: Record<string, string>) =>
    build(nativeNodeBuildOptions(programRoot, entry.source, nativeOutput(entry), define))
  const buildClient = () => build({ outfile: nativeOutput(nativeClient),
    ...(platformClientBuildOptions(programRoot, nativeClient, nativeManagement, remoteAccessDefinition(clientOnly)) as BuildOptions),
  })
  const buildEvaluationDriver = () => build({ entryPoints: {
    'evaluation-wait': join(programRoot, 'packages/runtime/hep-business-runtime/adapter/evaluation-wait.mts'),
    'dsh-eval-common': join(programRoot, 'packages/runtime/hep-business-runtime/adapter/dsh-eval-common.mjs'),
  }, outdir: 'lib', outExtension: { '.js': '.mjs' }, bundle: true,
    platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
  const buildManagedModelRuntime = () => build({ ...managedModelRuntimeOptions, outfile: 'lib/model-runtime.js' })
  if (clientOnly) { await buildClient(); return }
  if (evaluationOnly) {
    const runtimeEntries = new Set(['./contract', './comparison', './decision-source-group', './frozen-input', './run-report', './runs', './scenario-analysis'])
    const runtimeContracts = evaluation?.entries.filter(entry => runtimeEntries.has(entry.key))
    if (runtimeContracts?.length !== runtimeEntries.size) throw new Error('缺少 H06 评测运行所需的公开入口')
    const assetEntries = new Set(['./asset-build', './asset-compiler', './asset-dependencies'])
    const assetBuild = nativeManagement.find(plugin => plugin.id === 'H05')?.entries.filter(entry => assetEntries.has(entry.key))
    if (assetBuild?.length !== assetEntries.size) throw new Error('缺少 H05 构建证据所需的公开入口')
    const assetSource = nativeManagement.find(plugin => plugin.id === 'H02')?.entries.find(entry => entry.key === './source')
    if (!assetSource) throw new Error('缺少 H02 资产来源公开入口')
    if (!stageDirectory) linkNativeManagementPackagePeers(programRoot)
    await Promise.all([buildEvaluationDriver(), buildManagedModelRuntime(),
      build({ ...modelBindingRuntimeOptions, outfile: 'lib/model-binding-runtime.js' }),
      ...[...runtimeContracts, ...assetBuild, assetSource].map(entry => buildNativeNode(entry))])
    return
  }
  if (!managementOnly) buildRuntimeWeb(stageDirectory)
  const implementationFiles = mcpImplementationFiles(programRoot)
  const implementationHash = createHash('sha256')
  const implementationSources = []
  for (const file of implementationFiles) {
    const bytes = await readFile(join(programRoot, file))
    implementationHash.update(file).update('\0').update(bytes)
    implementationSources.push({ path: file, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  const implementationDigest = implementationHash.digest('hex')
  const implementationDefine = { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify(implementationDigest) }
  const platformBuild = await esbuild({ ...bundleOptions({
    entryPoints: {
      ...Object.fromEntries(supportFiles.map(entry => [entry.entry, entry.source])),
    },
    outdir: 'lib',
    bundle: true,
    splitting: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    packages: 'external',
    loader: { '.svg': 'dataurl' },
    legalComments: 'none',
    define: implementationDefine,
    alias: { ...supportAliases, ...hostContractAliases },
    plugins: [managementSources],
  }), metafile: true })
  const supportArtifacts = Object.keys(platformBuild.metafile.outputs).map(path => resolve(pluginDirectory, path))
  for (const { entry, forward } of support) {
    if (!forward) continue
    const file = outputPath(`lib/${entry}.js`)
    const exports = forward.map(group => `export { ${group.exports.join(', ')} } from ${JSON.stringify(group.from)}\n`)
    await writeFile(file, exports.join(''))
    supportArtifacts.push(file)
  }
  await writeFile(outputPath('lib/composition-source-index.json'), JSON.stringify({ schema_version: 1, source_digest: implementationDigest, files: implementationSources,
    artifacts: await Promise.all(supportArtifacts.sort().map(async file => {
      return { path: relative(programRoot, file), sha256: createHash('sha256').update(await readFile(file)).digest('hex') }
    })) }, null, 2) + '\n')
  if (!stageDirectory) linkNativeManagementPackagePeers(programRoot)
  for (const plugin of nativeManagement) {
    const entries = new Map([[plugin.nodeOutput, { source: plugin.nodeSource, ...plugin.artifacts[0] }]])
    for (const entry of [...plugin.entries, ...plugin.privateEntries]) entries.set(entry.output, entry)
    for (const entry of entries.values()) await buildNativeNode(entry, implementationDefine)
  }
  if (managementOnly) { await Promise.all([buildClient(), buildEvaluationDriver()]); return }
  await buildRuntimeBundles(outputDirectory, 'standalone', outputPath('business'),
    stageDirectory ? join(outputDirectory, 'native-packages') : undefined)
  await build({ entryPoints: [join(programRoot, 'apps/cli/agent-access-connector.mts')], outfile: outputPath('lib/agent-access-connector.js'), bundle: true,
    platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
  await buildManagedModelRuntime()
  await buildEvaluationDriver()
  const nativeMcp = assertBusinessMcpBoundary(await esbuild({ ...bundleOptions(nativeMcpOptions), write: false, metafile: true }), {
    role: 'native-mcp', cwd: nativeMcpOptions.absWorkingDir,
  })
  await build({ entryPoints: [join(programRoot, nativeMcpClientSource)], outfile: `${nativeMcpArtifactDirectory}/client.js`, bundle: true,
    platform: 'browser', target: 'es2022', format: 'iife', legalComments: 'none' })
  await writeStandaloneBundles(nativeMcp)
  await writeFile(outputPath(`${nativeMcpArtifactDirectory}/package.json`), await readFile(join(programRoot, nativeMcpManifestSource)))
  await chmod(outputPath(nativeMcpArtifactDirectory), 0o755)
  await Promise.all(nativeMcpArtifactFiles.map(file => chmod(outputPath(`${nativeMcpArtifactDirectory}/${file}`), 0o644)))
  await writeFile(outputPath(businessMcpManagerArtifact), businessMcpManagerModule(Boolean(stageDirectory)))
  await buildClient()
}

function remoteAccessDefinition(clientOnly?: boolean): string | undefined {
  if (!clientOnly) return
  const { value } = loadEnvironment({ root: programRoot }).HEP_PLATFORM_REMOTE_ACCESS_URL
  return typeof value === 'string' ? JSON.stringify(validatePlatformRemoteAccessUrl(defaultAssetRoot(), value)) : 'null'
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
