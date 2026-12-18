import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import type { build, BuildOptions, BuildResult, OutputFile, Plugin } from '../platform-support/plugin/node_modules/esbuild/lib/main.js'
import type TypeScript from '../platform-support/plugin/node_modules/typescript/lib/typescript.js'
import { assertBusinessMcpBoundary, runtimeImports } from './business-boundary.mts'
import { readRuntimeRole, type RuntimeRole } from '../../../runtime/hep-business-runtime/adapter/runtime-role.mts'
import { standaloneKnowledgeFile } from '../../../runtime/hep-business-runtime/adapter/stage-standalone.mts'
import { buildBusinessNode, buildNativeBusinessPackages, nativeBusinessRuntimeSource } from './business-packages.mts'
import { nativeBusinessRuntimeEntry } from '../../../runtime/hep-business-runtime/contracts/boot.ts'
import { nativeManagementPackages, platformPluginTypeSources, platformSupportSources, selectedNativePlugins } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { nativeMcpArtifactDirectory, nativeMcpHostSource } from '../../../host/hep-mcp/contracts/native-manager-artifact.ts'

const program = fileURLToPath(new URL('../../../../', import.meta.url))
const pluginDirectory = join(program, 'packages/tooling/hep-deploy/platform-support/plugin')
const buildDependency = createRequire(join(pluginDirectory, 'package.json'))
const { build: esbuild } = buildDependency('esbuild') as { build: typeof build }
const feedbackPath = '@harness-engineering-platform/hep-business-feedback/path'

export function nativeNodeBuildOptions(root: string, source: string, outfile: string, define?: Record<string, string>): BuildOptions {
  const [feedback] = selectedNativePlugins(root, node => node.id === 'R03')
  const path = feedback?.entries.find(entry => entry.key === './path')?.source
  if (!path) throw new Error('缺少 R03 反馈路径的公开源码')
  return { entryPoints: [join(root, source)], outfile,
    bundle: true, platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none', define,
    loader: { '.svg': 'dataurl' }, alias: { [feedbackPath]: join(root, path) } }
}

function managerSourceResolver(bundleMcp: boolean): Plugin {
  return { name: 'mcp-manager-sources', setup(build) {
    const support = new Map(platformSupportSources(program).flatMap(entry => entry.source ? [[entry.specifier, entry.source]] : []))
    build.onResolve({ filter: /^@harness-engineering-platform\/harness-platform\// }, ({ path }) => {
      const source = support.get(path)
      if (source) return { path: source }
    })
    if (bundleMcp) {
      const mcp = nativeManagementPackages(program).find(node => node.id === 'H03')
      const entries = new Map(mcp && [...mcp.entries, ...mcp.sourceContracts]
        .map(entry => [mcp.package + entry.key.slice(1), entry.source]))
      build.onResolve({ filter: /^@harness-engineering-platform\/hep-mcp\/(?:http|openapi-http|openapi-client|openapi-manager|client-http|client-configuration|client-core|group-server|platform-gateway|platform-links|management-dispatch|discovery|draft-bindings|signed-read|sdk-published-read|composition-results|composition-source|configuration-store|connection-readiness|credential-projection|harness-connections|standalone-connections|mcp-configuration-scope|native-client-loader|limits)$/ }, ({ path }) => {
        const source = entries.get(path)
        if (!source) return { errors: [{ text: `缺少 H03 公开入口：${path}` }] }
        return { path: join(program, source) }
      })
      const publicSources = platformPluginTypeSources(program)
      build.onResolve({ filter: /^@harness-engineering-platform\/hep-business-control\/(authority-projection|configuration|management|mcp-access|mcp-operation|mcp-sessions|postgres-authority|runtime-address|runtime-control|runtime-diagnostics|runtime-error|runtime-providers|runtime-reports|runtime-transport|secret-file)$/ }, ({ path }) => {
        const source = publicSources[path]?.[0]
        return source ? { path: source } : { errors: [{ text: `缺少业务运行的 H04 公开入口：${path}` }] }
      })
      build.onResolve({ filter: /^@harness-engineering-platform\/hep-instances\/business-instance$/ }, ({ path }) => {
        const source = publicSources[path]?.[0]
        return source ? { path: source } : { errors: [{ text: `缺少业务实例公开入口：${path}` }] }
      })
      build.onResolve({ filter: /^@harness-engineering-platform\/hep-context\/(background|config-lock|dsh-runtime|environment|http-response|mcp-group-reference|migration-file|model-credential|paths|program-io|workspace)$/ }, ({ path }) => {
        const source = publicSources[path]?.[0]
        return source ? { path: source } : { errors: [{ text: `缺少平台上下文公开入口：${path}` }] }
      })
      const deployment = publicSources['@harness-engineering-platform/hep-deploy/standalone-projection']?.[0]
      build.onResolve({ filter: /^@harness-engineering-platform\/hep-deploy\/standalone-projection$/ }, ({ path }) =>
        deployment ? { path: deployment } : { errors: [{ text: `缺少独立运行的部署投影：${path}` }] })
    }
    build.onResolve({ filter: /^@harness-engineering-platform\/hep-mcp\/manager-client$/ }, () => ({ path: join(program, 'packages/host/hep-mcp/contracts/manager-client.ts') }))
  } }
}

export const managerSources = managerSourceResolver(true)
export const managementSources = managerSourceResolver(false)

const modelRuntimeOptions = { absWorkingDir: pluginDirectory, bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' } satisfies BuildOptions
export const managedModelRuntimeOptions = { ...modelRuntimeOptions,
  entryPoints: [join(program, 'packages/runtime/hep-business-runtime/adapter/managed-model-runtime.mts')], plugins: [managerSources] }
export const modelBindingRuntimeOptions = { ...modelRuntimeOptions,
  entryPoints: [join(program, 'packages/runtime/hep-business-runtime/adapter/model-binding-runtime.mts')] }
const boundaryOptions = { bundle: true, metafile: true, platform: 'node', target: 'node24', format: 'esm',
  legalComments: 'none', plugins: [managerSources] } satisfies BuildOptions
export const standaloneOptions = { ...boundaryOptions, absWorkingDir: pluginDirectory, entryPoints: {
  'standalone-bootstrap': join(program, 'packages/runtime/hep-business-runtime/adapter/standalone/bootstrap.mts'),
  'standalone-plugin': join(program, 'packages/runtime/hep-business-runtime/adapter/standalone/plugin.mts'),
  'standalone-connection': join(program, 'packages/runtime/hep-business-runtime/adapter/standalone/connection.mts'),
  'standalone-bridge': join(program, 'packages/runtime/hep-business-runtime/adapter/standalone/bridge.mts'),
}, outdir: 'lib', packages: 'bundle',
  external: ['@deepseek-ai/*'],
  banner: { js: "import { createRequire as __standaloneCreateRequire } from 'node:module'; const require = __standaloneCreateRequire(import.meta.url);" } } satisfies BuildOptions
const managedOptions = (directory = 'lib') => ({
  ...boundaryOptions, entryPoints: [join(program, 'packages/host/hep-mcp/src/manager-assembly.ts')], outfile: join(directory, 'mcp-manager.js'), packages: 'external',
} satisfies BuildOptions)
export const nativeMcpOptions = { ...standaloneOptions, entryPoints: [join(program, nativeMcpHostSource)],
  outdir: undefined, outfile: `${nativeMcpArtifactDirectory}/index.mjs` } satisfies BuildOptions

export async function checkBusinessMcpDependencies() {
  const build = (options: BuildOptions & { metafile: true }) => esbuild({ ...bundleDefaults, ...options, write: false, logLevel: 'silent' })
  assertBusinessMcpBoundary(await build(managedOptions()), { role: 'managed', cwd: pluginDirectory })
  const host = await buildBusinessNode(program, options => build({ ...options, metafile: true }), nativeBusinessRuntimeSource(program), nativeBusinessRuntimeEntry)
  assertBusinessMcpBoundary(host, { role: 'managed', cwd: program })
  assertBusinessMcpBoundary(await build(standaloneOptions), { role: 'standalone', cwd: pluginDirectory })
  assertBusinessMcpBoundary(await build(nativeMcpOptions), { role: 'native-mcp', cwd: pluginDirectory })
}

function stableDependencyComments(ts: typeof TypeScript, file: OutputFile, labels: ReadonlyMap<string, string>) {
  const text = file.text
  const source = ts.createSourceFile(file.path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const comments = source.statements.flatMap(statement => ts.getLeadingCommentRanges(text, statement.pos) ?? [])
  const chunks: string[] = []
  let start = 0
  for (const { pos, end } of comments) {
    const label = labels.get(text.slice(pos, end))
    if (label === undefined) continue
    chunks.push(text.slice(start, pos), label)
    start = end
  }
  return chunks.length ? chunks.join('') + text.slice(start) : file.contents
}

export async function writeStandaloneBundles(result: BuildResult<{ write: false, metafile: true }>, cwd = pluginDirectory) {
  const dependencyRoot = relative(cwd, realpathSync(join(cwd, 'node_modules')))
  const prefix = dependencyRoot + '/'
  const labels = new Map(dependencyRoot === 'node_modules' ? [] : Object.keys(result.metafile.inputs)
    .filter(path => path.startsWith(prefix))
    .map(path => [`// ${path}`, `// node_modules/${path.slice(prefix.length)}`]))
  const ts = labels.size ? buildDependency('typescript') as typeof TypeScript : undefined
  await Promise.all(result.outputFiles.map(file => writeFile(file.path, ts ? stableDependencyComments(ts, file, labels) : file.contents)))
}

const bundleDefaults = { absWorkingDir: pluginDirectory, nodePaths: [join(pluginDirectory, 'node_modules')] }

async function buildStandaloneRuntimeFiles(outputDirectory: string, entryPoints: Record<string, string> = standaloneOptions.entryPoints) {
  const options = { ...bundleDefaults, ...standaloneOptions, entryPoints, outdir: outputDirectory, write: false as const }
  const result = assertBusinessMcpBoundary(await esbuild(options), { cwd: pluginDirectory })
  await mkdir(outputDirectory, { recursive: true })
  await writeStandaloneBundles(result)
}

export function buildRuntimeWeb(outputDirectory?: string) {
  execFileSync(process.execPath, [join(program, 'apps/web/dsh-adapter/build.mjs'),
    ...(outputDirectory ? ['--out-dir', resolve(outputDirectory, 'dsh-web')] : [])], { stdio: 'inherit' })
}

async function dependencyReceipt(artifact: string, outfile: string, result: BuildResult<{ metafile: true }>) {
  const bytes = await readFile(outfile)
  return { artifact, sha256: createHash('sha256').update(bytes).digest('hex'), imports: runtimeImports(result) }
}

export async function buildRuntimeBundles(outputDirectory: string, role: RuntimeRole,
  businessOutput = join(pluginDirectory, 'business'), draftPackageRoot?: string | null) {
  const options = managedOptions(outputDirectory)
  const manager = assertBusinessMcpBoundary(await esbuild({ ...bundleDefaults, ...options }), { role: 'managed', cwd: pluginDirectory })
  const artifacts = [await dependencyReceipt('mcp-manager.js', options.outfile, manager)]
  const runtimeOutput = join(businessOutput, relative('business', nativeBusinessRuntimeEntry))
  await buildNativeBusinessPackages({ programRoot: program, outputRoot: businessOutput, draftPackageRoot, compiler: async options => {
    if (options.outfile !== runtimeOutput) return esbuild(options)
    const result = assertBusinessMcpBoundary(await esbuild({ ...options, metafile: true }), { role: 'managed', cwd: program })
    artifacts.push(await dependencyReceipt('../' + nativeBusinessRuntimeEntry, runtimeOutput, result))
    return result
  } })
  if (artifacts.length !== 2) throw new Error('缺少独立业务 Runtime 依赖投影')
  await writeFile(join(outputDirectory, 'business-runtime-dependencies.json'), JSON.stringify({ schemaVersion: 1, artifacts }, null, 2) + '\n')
  await esbuild({ ...bundleDefaults, ...modelBindingRuntimeOptions, outfile: join(outputDirectory, 'model-binding-runtime.js') })
  if (role === 'standalone') await buildStandaloneRuntimeFiles(outputDirectory)
}

async function buildStandaloneKnowledge(output?: string) {
  const knowledge = nativeManagementPackages(program).find(node => node.id === 'H08')?.entries.find(entry => entry.key === './offline-knowledge')
  if (!knowledge) throw new Error('缺少 H08 离线知识制品声明')
  const target = output ? join(output, standaloneKnowledgeFile) : join(program, knowledge.output)
  await esbuild({ ...bundleDefaults, ...nativeNodeBuildOptions(program, knowledge.source, target) })
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'out-dir': { type: 'string' } } })
  const [role] = positionals
  if (!role || positionals.length !== 1 || values['out-dir'] === '') {
    throw new Error('用法：node runtime-bundles.mts managed|standalone [--out-dir DIRECTORY] 或 standalone-bootstrap --out-dir DIRECTORY')
  }
  const output = values['out-dir'] && resolve(values['out-dir'])
  if (role === 'standalone-bootstrap') {
    if (!output) throw new Error('standalone-bootstrap 需要独立输出目录')
    await buildStandaloneRuntimeFiles(output, { 'standalone-bootstrap': standaloneOptions.entryPoints['standalone-bootstrap'] })
  } else {
    const runtimeRole = readRuntimeRole(role)
    buildRuntimeWeb(values['out-dir'])
    await buildRuntimeBundles(output || join(pluginDirectory, 'lib'), runtimeRole, output ? join(output, 'business') : undefined, output ? null : undefined)
    if (runtimeRole === 'standalone') await buildStandaloneKnowledge(output || undefined)
  }
}
