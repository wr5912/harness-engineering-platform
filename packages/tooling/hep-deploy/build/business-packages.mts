import { cp, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import type { BuildOptions } from '../platform-support/plugin/node_modules/esbuild/lib/main.js'
import { platformPluginTypeSources, selectedNativePlugins } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { businessRuntimePackages } from '../../../runtime/hep-business-runtime/contracts/boot.ts'
import { businessRuntimeV1PackageFiles } from '../../../runtime/hep-business-runtime/adapter/runtime-package-layout.mts'

const scope = '@harness-engineering-platform/'
const inputs = (name: string, paths: string[]) => paths.map(path => scope + name + path)
const nodeInputs = [
  ...inputs('hep-context', ['/background', '/dsh-runtime', '/environment', '/mcp-group-reference', '/migration-file', '/paths', '/platform-entry',
    '/program-io', '/redaction', '/workspace']),
  ...inputs('hep-business-control', ['/authority-projection', '/contract', '/postgres-authority', '/provider-adapter',
    '/runtime-address', '/runtime-replica', '/runtime-transport', '/runtime-diagnostics', '/runtime-error', '/secret-file',
    '/runtime-providers', '/runtime-reports', '/runtime-control']),
  ...inputs('hep-mcp', ['/connections', '/mcp-configuration-scope', '/platform-links', '/composition-results', '/configuration-store',
    '/credential-projection']),
  ...inputs(businessRuntimePackages.control, ['/binding', '/contracts', '/core', '/dsh-adapter']),
  ...inputs(businessRuntimePackages.feedback, ['/path']),
]
const feedbackInputs = inputs(businessRuntimePackages.feedback, ['', '/evidence'])

function selectedSources(declared: Record<string, string[]>, specifiers: string[]): Record<string, string> {
  return Object.fromEntries(specifiers.map(specifier => {
    const paths = declared[specifier]
    if (!paths || paths.length !== 1) throw new Error(`缺少唯一的业务构建公开源码：${specifier}`)
    return [specifier, paths[0]]
  }))
}

export function businessPackageSources(programRoot: string, declared = platformPluginTypeSources(programRoot)) {
  return selectedSources(declared, [...nodeInputs, ...feedbackInputs])
}

export function nativeBusinessRuntimeSource(programRoot: string) {
  const [host] = selectedNativePlugins(programRoot, node => node.name === businessRuntimePackages.host)
  if (!host) throw new Error('缺少业务 Runtime 的原生目录入口')
  return join(programRoot, host.nodeSource)
}

type Compiler<Result> = (options: BuildOptions) => Result

function businessNodeOptions(programRoot: string, alias: Record<string, string>, entry: string, outfile: string): BuildOptions {
  return { absWorkingDir: programRoot, bundle: true, legalComments: 'none', entryPoints: [entry], outfile,
    platform: 'node', target: 'node24', format: 'esm', packages: 'external', alias }
}

function feedbackClientOptions(programRoot: string, alias: Record<string, string>, entry: string, outfile: string, moduleId: string): BuildOptions {
  return {
    absWorkingDir: programRoot, bundle: true, legalComments: 'none', entryPoints: [entry], outfile,
    platform: 'browser', target: 'es2022', format: 'cjs', jsx: 'automatic',
    tsconfigRaw: { compilerOptions: { alwaysStrict: true } }, alias,
    external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'],
    banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(moduleId)},factory:(require)=>{const module={exports:{}};const exports=module.exports;` },
    footer: { js: 'return module.exports;}});' },
  }
}

export function buildBusinessNode<Result>(programRoot: string, compiler: Compiler<Result>, entry: string, outfile: string): Result {
  return compiler(businessNodeOptions(programRoot, selectedSources(platformPluginTypeSources(programRoot), nodeInputs), entry, outfile))
}

export function buildBusinessFeedbackClient<Result>(programRoot: string, compiler: Compiler<Result>, outfile: string, moduleId: string): Result {
  const [client] = selectedNativePlugins(programRoot, node => node.name === businessRuntimePackages.client)
  if (!client) throw new Error('缺少业务反馈的原生浏览器入口')
  return compiler(feedbackClientOptions(programRoot, businessPackageSources(programRoot), join(programRoot, client.source), outfile, moduleId))
}

type RuntimeNode = ReturnType<typeof selectedNativePlugins>[number]
type RuntimeRole = keyof typeof businessRuntimePackages

function roleBuildEntries(node: RuntimeNode, role: RuntimeRole) {
  const browser = role === 'client' ? [node] : []
  const sources = new Map([...node.entries, ...node.privateEntries, ...browser]
    .map(entry => [relative(node.directory, entry.output), entry.source]))
  const expected = businessRuntimeV1PackageFiles[role]
  if (sources.size !== expected.length || expected.some(file => !sources.has(file))) {
    throw new Error(`业务 Runtime ${node.id} 的目录制品与已登记的 v1 运行布局不一致`)
  }
  return sources
}

export async function buildNativeBusinessPackages({ programRoot, outputRoot, compiler, draftPackageRoot = join(programRoot, 'packages') }: {
  programRoot: string; outputRoot: string; compiler: Compiler<Promise<unknown>>; draftPackageRoot?: string | null
}) {
  const names = new Set<string>(Object.values(businessRuntimePackages))
  const nodes = new Map(selectedNativePlugins(programRoot, node => names.has(node.name)).map(node => [node.name, node]))
  const declared = platformPluginTypeSources(programRoot)
  const aliases = selectedSources(declared, nodeInputs)
  const browserAliases = { ...aliases, ...selectedSources(declared, feedbackInputs) }
  const packages = (Object.keys(businessRuntimePackages) as RuntimeRole[]).map(role => {
    const name = businessRuntimePackages[role]
    const node = nodes.get(name)
    if (!node) throw new Error(`缺少业务 Runtime 原生包：${name}`)
    return { node, role, entries: roleBuildEntries(node, role) }
  })
  await Promise.all(packages.map(async ({ node, role, entries }) => {
    const release = join(outputRoot, 'packages', node.name)
    await mkdir(join(release, 'lib'), { recursive: true })
    await Promise.all([...entries].map(([file, source]) => {
      const entry = join(programRoot, source), output = join(release, file)
      return compiler(role === 'client' && source === node.source
        ? feedbackClientOptions(programRoot, browserAliases, entry, output, node.package)
        : businessNodeOptions(programRoot, aliases, entry, output))
    }))
    await cp(join(programRoot, node.directory, 'package.json'), join(release, 'package.json'))
    for (const { source } of node.sourceContracts) {
      const destination = join(release, relative(node.directory, source))
      await mkdir(dirname(destination), { recursive: true })
      await cp(join(programRoot, source), destination)
    }
    if (draftPackageRoot) await cp(join(release, 'lib'), join(draftPackageRoot, relative('packages', node.directory), 'lib'), { recursive: true })
  }))
  await writeFile(join(outputRoot, 'runtime-layout.json'), JSON.stringify({ schemaVersion: 1, layout: 'independent-packages' }) + '\n')
}
