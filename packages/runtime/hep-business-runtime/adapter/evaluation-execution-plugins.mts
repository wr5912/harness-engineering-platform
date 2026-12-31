import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { runDockerProbe } from '../../../host/hep-context/contracts/docker-probe.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { requiredBusinessPlugin } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { execute } from './instance-execution.mts'
import { managedMcpDeclarations } from './managed-mcp-seed.mts'
import { nativePatchSchema, webProfileSeedPath } from './native-mcp-seed.mts'
import { businessRuntimeEntry, businessRuntimeManifest, verifiedRuntimeBundleRoot } from './runtime-bundle.mts'
import { realFileBelow, strictJson } from './source-contract.mts'
import { runtimePackageProbeSource } from './standard-dependencies.mts'

const yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const nativeEntry = 'file:///opt/harness-native-mcp/index.mjs'
const legacyEntry = 'file:///opt/dsh-managed/mcp-manager/index.mjs'
const program = resolve(import.meta.dirname, '../../../..')
type Json = Record<string, any>

export function profileManager(profileManifest?: string | null, sourceProfileSeed?: string | null) {
  if (!profileManifest) return null
  const seed = webProfileSeedPath(profileManifest, sourceProfileSeed)
  if (!existsSync(seed)) return null
  const text = readFileSync(seed, 'utf8')
  if (!text.includes(nativeEntry) && !text.includes(legacyEntry)) return null
  const rows = yaml.load(text, { schema: nativePatchSchema(yaml) })
  if (!Array.isArray(rows)) return null
  const manager = managedMcpDeclarations(rows).find(row => row.name === nativeEntry || row.name === legacyEntry)
  if (manager && manager.id !== 'mcp-session-manager') throw new Error('原生 MCP 入口必须使用 mcp-session-manager 槽位')
  return !manager ? null : manager.name === nativeEntry ? 'native' : 'legacy'
}

const dependencyProbe = `
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const { satisfies } = createRequire('/opt/dsh/apps/cli/package.json')('semver');
const installed = runtimePackages.runtimeInstallationClosure();
const declared = JSON.parse(process.argv[2]);
const problems = Object.entries(declared).map(([plugin, dependencies]) =>
  [plugin, Object.entries(dependencies).flatMap(([name, range]) => {
    const directory = installed.get(name);
    const actual = directory && JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version;
    return actual && satisfies(actual, range, { includePrerelease: true }) ? [] : [name + '（要求 ' + range + '，实际 ' + (actual || '缺失') + '）'];
  })]);
console.log(JSON.stringify(Object.fromEntries(problems)));
`

const legacyProbe = `
import { createRequire } from 'node:module';
const anchor = runtimePackages.installationClosure('/opt/dsh/apps/cli/package.json').get('@deepseek-ai/dsh-mcp-client');
if (!anchor) throw new Error('缺少原生 @deepseek-ai/dsh-mcp-client');
const load = createRequire(anchor + '/package.json');
const symbols = { '@modelcontextprotocol/node': ['toNodeHandler'], '@modelcontextprotocol/server': ['McpServer', 'createMcpHandler'] };
const missing = [];
for (const name of process.argv.slice(2)) {
  try {
    const imported = load(name);
    for (const symbol of symbols[name]) if (typeof imported[symbol] !== 'function') missing.push(name + ':' + symbol);
  } catch (error) { missing.push(name + '（' + (error.code || '加载失败') + '）'); }
}
console.log(JSON.stringify(missing));
`

const fixedBusinessRuntimeProbe = `
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const require = createRequire('/opt/dsh/apps/cli/package.json');
const { evaluatePluginCompatibility } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
console.log(JSON.stringify(evaluatePluginCompatibility(JSON.parse(process.argv[2])) ?? null));
`

function probeImage(dataRoot: string, image: string, script: string, args: string[], stage = '核对 Runtime 插件依赖', timeout = 120_000) {
  const env = composeProcessEnvironment()
  const output = runDockerProbe(dataRoot, ['--pull', 'never', '--interactive', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'node', image, '--input-type=module', '-', ...args],
  command => execute('docker', command, { stage, timeout, input: script, env }).stdout, env)
  return JSON.parse(output)
}

/** 固定的业务宿主制品沿用实例原摘要，按目标镜像的原生 DSH 规则预检。 */
export function verifyFixedBusinessRuntimeImage(dataRoot: string, bundle: string | undefined, image: string) {
  const root = verifiedRuntimeBundleRoot(dataRoot, bundle)
  if (!root) return
  const manifest = strictJson(join(root, businessRuntimeManifest(businessRuntimeEntry(root, 'fixed'))))
  const issue = probeImage(dataRoot, image, fixedBusinessRuntimeProbe, [JSON.stringify(manifest)], '核对固定业务 Runtime 的 DSH 兼容性')
  if (issue === null) return
  if (typeof issue?.runtimeVersion !== 'string') throw new Error('固定业务 Runtime 的 DSH 兼容性回执无效')
  throw new Error(`固定业务 Runtime 与目标 DSH ${issue.runtimeVersion} 不兼容。请预览使用 --business-runtime-bundle current 的实例启动。`)
}

type OptionalPlugin = { id: string; path: string; reason?: string }

export function managedPluginDependencies(contract: Json, image: string, { externalModules, excluded = [] }: {
  externalModules?: string | null; excluded?: string[]
} = {}): OptionalPlugin[] {
  if (externalModules) throw new Error('实例必须使用标准 Runtime 镜像内的依赖，不支持宿主 --plugin-node-modules')
  const managed = contract.managed_source ?? contract.managed
  if (!existsSync(managed)) return []
  const mountedPlugins = contract.native_home ? contract.native_home.bundle + '/plugins' : '/opt/dsh-managed'
  const selected = readdirSync(managed, { withFileTypes: true }).filter(item => item.isDirectory())
    .map(item => item.name).filter(id => !excluded.includes(id)).sort().flatMap(id => {
    const file = join(managed, id, 'package.json')
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return []
    const pkg = strictJson(file)
    const required = requiredBusinessPlugin(pkg, file)
    if ([join(managed, id, 'node_modules'), join(managed, 'node_modules')].some(path => lstatSync(path, { throwIfNoEntry: false }))) {
      throw new Error(`插件 ${id} 含宿主 node_modules；请移除该目录，依赖统一由标准 Runtime 镜像提供`)
    }
    const peers = Object.fromEntries(Object.entries(pkg.peerDependencies ?? {}).filter(([name]) =>
      !pkg.peerDependenciesMeta?.[name]?.optional && !name.startsWith('@deepseek-ai/') && (name !== 'react' || pkg.dsh?.client?.platform !== 'web')))
    const dependencies = Object.fromEntries(Object.entries({ ...peers, ...pkg.dependencies })
      .filter(([name]) => !Object.hasOwn(pkg.optionalDependencies ?? {}, name)))
    return [{ id, file, required, dependencies }]
  })
  const requiredProbe = selected.some(plugin => Object.keys(plugin.dependencies).length)
  const problems = requiredProbe
    ? probeImage(contract.asset_root, image, runtimePackageProbeSource(program, dependencyProbe),
      [JSON.stringify(Object.fromEntries(selected.map(plugin => [plugin.id, plugin.dependencies])))]) : undefined
  if (requiredProbe && (!problems || typeof problems !== 'object' || Array.isArray(problems)
    || Object.keys(problems).length !== selected.length)) throw new Error('标准 Runtime 插件依赖回执无效')
  return selected.flatMap(({ id, file, required }) => {
    const missing: unknown = requiredProbe ? (Object.hasOwn(problems, id) ? problems[id] : undefined) : []
    if (!Array.isArray(missing) || !missing.every(item => typeof item === 'string')) throw new Error('标准 Runtime 插件依赖回执无效')
    if (missing.length && required) throw new Error(`插件 ${file} 的运行依赖不满足：${missing.join('、')}；请为该业务选择兼容的标准 Runtime 镜像 ${image}`)
    return required ? [] : [{ id, path: mountedPlugins + '/' + id, ...(missing.length ? { reason: '标准 Runtime 缺少依赖 ' + missing.join('、') } : {}) }]
  })
}

export function verifyLegacyMcpClosure(contract: Json, image: string) {
  if (!/^git:[a-f0-9]{40}$/.test(contract.source_ref ?? '')) return
  const root = contract.managed_source ?? contract.managed, entry = 'mcp-manager/index.mjs'
  if (!realFileBelow(root, entry)) throw new Error('固定业务来源声明的原生 MCP 入口缺失或不是实体文件')
  const names = new Set([...readFileSync(join(root, entry), 'utf8').matchAll(/\bruntimeRequire\(\s*['"](@modelcontextprotocol\/(?:node|server))['"]\s*\)/g)].map(match => match[1]))
  if (!names.size) return
  const missing = probeImage(contract.asset_root, image, runtimePackageProbeSource(program, legacyProbe),
    [...names].sort(), `核对 Runtime ${image} 的旧原生 MCP SDK`, 20_000)
  if (!Array.isArray(missing) || !missing.every(entry => typeof entry === 'string')) throw new Error(`Runtime ${image} 的旧原生 MCP SDK 检查回执无效`)
  if (missing.length) throw new Error(`Runtime ${image} 无法加载固定来源 ${contract.source_ref} 所需的旧原生 MCP SDK：${missing.join('、')}；请选择已验证兼容的标准 Runtime 镜像`)
}

export function verifySelectedLegacyMcp(contract: Json, image: string) {
  if (contract.source_kind === 'business' && /^git:[a-f0-9]{40}$/.test(contract.source_ref ?? '')
    && profileManager(contract.profile_manifest, contract.native_home?.profile_seed) === 'legacy') verifyLegacyMcpClosure(contract, image)
}

if (import.meta.main) {
  try {
    const { action, contract, image, options, profile, sourceProfileSeed } = JSON.parse(readFileSync(0, 'utf8'))
    if (action === 'profile') console.log(JSON.stringify(profileManager(profile, sourceProfileSeed)))
    else if (action === 'legacy-image') verifySelectedLegacyMcp(contract, image)
    else console.log(JSON.stringify(managedPluginDependencies(contract, image, options)))
  } catch (error) {
    console.error('DSH_MANAGED_PLUGINS_ERROR:' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
