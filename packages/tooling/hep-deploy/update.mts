import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire, findPackageJSON } from 'node:module'
import { platformModuleEntries } from '../../host/hep-context/contracts/module-state.ts'
import { managedState, ownsPort, platformNodeOptions, processBirth, restoreManagedProcess, serviceOwner, waitForPlatformModuleReadiness } from './platform-lifecycle.mts'
import { businessAgentsRoot, workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { createWorkspaceOperation, workspaceLocalPath, workspaceStateDirectory } from '../../host/hep-context/contracts/paths.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { compiledModuleReferences, unresolvedManagementArtifactReferences, type JavaScriptParser } from './profile/artifact-references.mts'
import { codexPatchForUpdate } from './profile/codex-retirement.mts'
import { managementSupportIndex, validateManagementSupportIndex } from './profile/management-support-index.mts'
import { legacyManagementHostPatch, managementHostBundleInputs, managementHostPatch } from './profile/management-host-bundle.mts'
import { renderPreparedProfile } from './profile/prepare.mts'
import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'
import { redactText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { lfxHistoricalRuntimePath, lfxPythonModuleValidator, lfxRuntimeDirectory, lfxRuntimeResourcePath } from '../../host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { resolveWorkspaceExtensionEntry } from './extensions/entries.mts'
import { historicalPluginCatalogPath, nativeManagementPackages, nativePlugins, platformSupportSources, pluginCatalogSourcePath,
  programPluginCatalogFile, programToolPackages } from '../../host/hep-context/contracts/plugin-catalog.ts'
import { retiredPluginOutputs, findRetiredPluginArtifacts } from '../../../packages/host/hep-context/contracts/plugin-retirement.ts'
import { nativeBusinessRuntimeEntry } from '../../runtime/hep-business-runtime/contracts/boot.ts'
import { activeSecurityOperationsExtension, securityOperationsExtension } from './security-operations-extension.mts'
import { activeWorkspaceExtension, extensionReadyTimeout, installWorkspaceExtension, planWorkspaceExtension, stageWorkspaceExtension,
  verifyExtensionOnDisk, type ExtensionArtifact, type ExtensionPlan } from './workspace-extension-artifact.mts'
import { publishUpdateExtensions, stageUpdateProfile, verifyUpdateExtensionCandidates } from './update-profile.mts'
import { evaluationImplementationFiles } from '../../runtime/hep-business-runtime/adapter/evaluation-implementation.mts'
import { platformBuildEntry } from './build/platform-build-entry.mts'
import { businessMcpManagerArtifact, nativeMcpManifestSource } from '../../host/hep-mcp/contracts/native-manager-artifact.ts'

import { connectUpdateRpc, readUpdateActivity, type BusyItem } from './update-activity.mts'
import { collectManagementArtifacts } from './update-build-artifacts.mts'
import { finishUpdate, restoreBusinessRuntimeBackups, restoreUpdateArtifacts, verifyUpdateScratch, writeUpdateArtifact, type UpdateBackup } from './update-recovery.mts'
import { businessRuntimeSha, planBusinessRuntimeProjection, runtimeProjectionMatches } from './business-runtime-projection.mts'

export { readUpdateActivity, type BusyItem }

export type UpdateOptions = {
  programRoot: string; dataRoot: string; dryRun?: boolean; interruptSessions?: boolean; clientOnly?: boolean; interruptSessionId?: string; managementOnly?: boolean
  preparedArtifact?: { scope: 'client' | 'mcp-manager' | 'business-runtime'; path: string; baseSha256: string } | ExtensionArtifact
}
type ServiceState = NonNullable<ReturnType<typeof managedState>>
export type UpdateInspection = {
  state: ServiceState; workspaceId: string; environment: NodeJS.ProcessEnv; busy: BusyItem[]
  command?: string[]
  pendingActivation?: boolean
  loadedExtension?: { id: string; sourceDigest: string }
  profileVersion?: string | null
  overlay?: { path: string; text: string }; userPatch?: { path: string; text: string }; extensions?: Array<{ id?: string; entry: string; output: string }>
}
export type UpdateEntry = { source: string; target: string }
export interface UpdateServices {
  inspect(options: UpdateOptions): Promise<UpdateInspection>
  build(options: UpdateOptions, stage: string, inspection: UpdateInspection, record: string): Promise<UpdateEntry[]>
  prepareMcpManagerReload?(options: UpdateOptions, inspection: UpdateInspection): Promise<() => Promise<void>>
  lifecycle(action: 'stop' | 'start' | 'restore', options: UpdateOptions, inspection: UpdateInspection): Promise<void>
  verify(options: UpdateOptions, activation: UpdateReport['activation']): Promise<UpdateInspection>
}
export type UpdateReport = {
  status: 'planned' | 'busy' | 'unchanged' | 'applied' | 'failed'; programRoot: string; dataRoot: string; workspaceId: string
  pid: number; activation: 'none' | 'native-hmr' | 'next-sdk-operation' | 'next-instance-reload' | 'managed-restart'; busy: BusyItem[]
  artifact?: { target: string; baseSha256: string; candidateSha256: string; appliedSha256?: string }
  activityChecked?: false
  extensionArtifact?: ExtensionPlan['identity'] & { loadedDigest?: string; readyTimeoutMs: number }
  workspaceExtension?: { id: string; previousDigest: string; candidateDigest: string; loadedDigest?: string }
  cleanupWarnings?: { directory: string; reason: string }[]
  changed: string[]; stage?: string; scratch?: string; receipt?: string; error?: string; recovery?: 'verified' | 'unknown'
}
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const sha = (path: string) => existsSync(path) ? hash(readFileSync(path)) : null
function currentPluginOutput(programRoot: string, id: 'C01' | 'H03') {
  const plugin = nativeManagementPackages(programRoot).find(node => node.id === id)
  return plugin && join(programRoot, plugin.output)
}
function sdkWorkerOutput(programRoot: string) {
  const sdk = nativeManagementPackages(programRoot).find(node => node.id === 'H09')
  const worker = sdk?.privateEntries.find(entry => basename(entry.output) === 'worker.js')
  return worker && join(programRoot, worker.output)
}
function scopedTarget(options: UpdateOptions) {
  const scope = options.clientOnly ? 'client' : options.preparedArtifact?.scope
  if (!scope || scope === 'extension') return undefined
  const target = scope === 'business-runtime' ? join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin', nativeBusinessRuntimeEntry)
    : currentPluginOutput(options.programRoot, scope === 'client' ? 'C01' : 'H03')
  const label = scope === 'business-runtime' ? '业务 Runtime' : scope === 'client' ? 'C01 客户端' : 'H03 MCP 管理插件'
  if (!target || !lstatSync(target, { throwIfNoEntry: false })?.isFile()) throw new Error(`缺少当前独立 ${label} 制品，请执行完整平台更新`)
  return target
}
function installedMcpOutput(require: NodeRequire, specifier: string, output: string) {
  if (!lstatSync(output, { throwIfNoEntry: false })?.isFile() || require.resolve(specifier) !== output) {
    throw new Error(`H03 制品入口不可用：${specifier}`)
  }
  return output
}
function mcpManagerUpdateFiles(programRoot: string) {
  try {
    const mcp = nativeManagementPackages(programRoot).find(node => node.id === 'H03')
    if (!mcp?.entries.some(entry => entry.key === './client-core')) throw new Error('H03 清单缺少独立客户端出口：./client-core')
    const platformManifest = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')
    const manifest = join(programRoot, mcp.directory, 'package.json')
    const fromPlatform = createRequire(platformManifest), fromMcp = createRequire(manifest)
    const outputs = mcp.entries.map(entry => installedMcpOutput(fromPlatform, mcp.package + entry.key.slice(1), join(programRoot, entry.output)))
    const contracts = ['./native-client-loader', './mcp-configuration-scope'].map(key => {
      const contract = mcp.sourceContracts.find(entry => entry.key === key)
      if (!contract) throw new Error(`H03 装配合同未声明：${key}`)
      return installedMcpOutput(fromMcp, mcp.package + key.slice(1), join(programRoot, contract.source))
    })
    const legacyOutputs = mcpCompatibilityOutputs(programRoot, outputs)
    const dependencies = json(manifest).dependencies
    if (!dependencies?.undici || !dependencies['@modelcontextprotocol/client']) throw new Error('H03 清单缺少传输依赖')
    const dependencyFiles = Object.entries(dependencies).flatMap(([name, version]) => {
      const installed = findPackageJSON(name, pathToFileURL(manifest))
      if (!installed || json(installed).version !== version) throw new Error(`H03 依赖 ${name} 与包清单不符`)
      return [installed, fromMcp.resolve(name)]
    })
    return [manifest, platformManifest, ...outputs, ...contracts, ...legacyOutputs, ...dependencyFiles]
  } catch (error) {
    throw new Error('当前安装的 H03 制品或依赖不完整。请执行完整的管理平台更新（--management-only）后再使用定向热更新', { cause: error })
  }
}
type RuntimeProjection = ReturnType<typeof planBusinessRuntimeProjection>

function files(path: string, aliases?: ReadonlyMap<string, string>): string[] {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return []
  if (stat.isSymbolicLink()) {
    if (!aliases?.has(path)) throw new Error(`更新来源不能是符号链接：${path}`)
    return [path]
  }
  return stat.isDirectory() ? readdirSync(path).sort().filter(name => !['node_modules', '.git', '__pycache__'].includes(name))
    .flatMap(name => files(join(path, name), aliases)) : stat.isFile() ? [path] : []
}

function sourceDigest(path: string, aliases: ReadonlyMap<string, string>) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return sha(path)
  const target = aliases.get(path)
  const link = readlinkSync(path)
  if (!target || link !== relative(dirname(path), target)
    || !lstatSync(target, { throwIfNoEntry: false })?.isFile() || realpathSync(target) !== target) {
    throw new Error(`更新来源不能是符号链接：${path}`)
  }
  return 'symlink:' + hash(link)
}
function retiringOutputs(options: UpdateOptions) {
  if (options.clientOnly || options.preparedArtifact || !currentPluginOutput(options.programRoot, 'C01')) return []
  return retiredPluginOutputs(options.programRoot).filter(path => !options.managementOnly || path.startsWith('lib/') && path !== 'lib/business-runtime.js')
    .map(path => join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin', path)).filter(path => Boolean(lstatSync(path, { throwIfNoEntry: false })))
}
function retirementSnapshot(paths: readonly string[]) {
  return Object.fromEntries(paths.flatMap(path => files(path)).map(path => [path, sha(path)]))
}

function mcpCompatibilityOutputs(programRoot: string, outputs: string[]) {
  const prefix = '@harness-engineering-platform/harness-platform/'
  const required = new Set([prefix + 'runtime-mcp-client', prefix + 'mcp-workspace'])
  const supports = platformSupportSources(programRoot)
  const paths = new Set<string>()
  let parser: JavaScriptParser | undefined
  for (const file of outputs) {
    const source = readFileSync(file, 'utf8')
    if (![...required].some(specifier => source.includes(specifier))) continue
    parser ??= createRequire(new URL('./platform-support/plugin/package.json', import.meta.url))('typescript') as JavaScriptParser
    const tree = parser.createSourceFile(file, source, parser.ScriptTarget.Latest, false, parser.ScriptKind.JS)
    for (const specifier of compiledModuleReferences(parser, tree)) {
      if (!required.has(specifier)) continue
      const support = supports.find(entry => entry.specifier === specifier)
      if (!support) throw new Error(`H03 旧制品兼容出口未声明：${specifier}`)
      const output = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib', support.entry + '.js')
      paths.add(installedMcpOutput(createRequire(file), specifier, output))
      required.delete(specifier)
    }
    if (!required.size) break
  }
  return [...paths].sort()
}

function assertRunnableArtifactRollback(programRoot: string) {
  const unresolved = unresolvedManagementArtifactReferences(programRoot)
  if (unresolved.length) throw new Error(`仅恢复旧制品无法重新装载，未开始本机更新。请使用可整体回退的固定版本包。当前退役接口解析失败：${unresolved.join('；')}`)
  const index = join(programRoot, managementSupportIndex)
  if (lstatSync(index, { throwIfNoEntry: false })) validateManagementSupportIndex(programRoot, index)
}

function clientSourcePackages(programRoot: string, native: ReturnType<typeof nativeManagementPackages>) {
  const packages = new Map(native.map(plugin => [plugin.package, plugin]))
  const selected = new Set(native.filter(plugin => plugin.id === 'C01' || plugin.id === 'H06'))
  for (const plugin of selected) {
    const file = join(programRoot, plugin.directory, 'package.json')
    if (!existsSync(file)) continue
    const { dependencies, optionalDependencies, peerDependencies } = json(file)
    for (const name of Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies })) {
      const dependency = packages.get(name)
      if (dependency) selected.add(dependency)
    }
  }
  return selected
}

function workspaceExtensionSources(options: UpdateOptions) {
  if (options.clientOnly || options.managementOnly) return []
  const selected: string[] = []
  for (const extension of json(join(options.dataRoot, 'workspace.json')).extensions ?? []) {
    const directory = resolve(options.dataRoot, extension.path)
    if (!directory.startsWith(options.dataRoot + '/') || !(extension.path === 'mcp' || extension.path.startsWith('extensions/'))) throw new Error('扩展路径不属于当前数据根')
    const entry = resolveWorkspaceExtensionEntry(options.programRoot, options.dataRoot, extension)
    const sourceRoot = extension.entry === undefined ? options.programRoot : directory
    if (!entry.startsWith(sourceRoot + '/') || realpathSync(entry) !== entry) throw new Error('扩展入口不属于声明的源码目录')
    selected.push(...files(dirname(entry)))
    selected.push(...['manager.json', 'compositions.json'].map(name => join(directory, name)).filter(existsSync))
    if (extension.path !== 'mcp') continue
    selected.push(...files(join(directory, 'shared')))
    for (const name of readdirSync(join(directory, 'compositions'))) {
      const composition = join(directory, 'compositions', name)
      selected.push(...files(join(composition, 'src')))
      const flow = join(composition, 'flow.json')
      if (existsSync(flow)) selected.push(flow)
    }
  }
  return selected
}

function nativeUpdateSources(options: UpdateOptions) {
  const native = options.managementOnly || options.clientOnly ? nativeManagementPackages(options.programRoot) : nativePlugins(options.programRoot)
  const sources = native.flatMap(plugin => plugin.sourceContracts.flatMap(entry => files(join(options.programRoot, entry.source))))
  const selected = options.clientOnly ? clientSourcePackages(options.programRoot, native) : native
  for (const plugin of selected) {
    const directory = join(options.programRoot, plugin.directory)
    sources.push(...['src', 'contracts', 'assets'].flatMap(name => files(join(directory, name))),
      join(directory, 'package.json'), join(directory, 'tsconfig.json'))
  }
  return sources
}

function sourceSnapshot(options: UpdateOptions) {
  if (options.preparedArtifact?.scope === 'extension') {
    return hash(JSON.stringify(['plugin.js', 'package.json'].map(name => sha(join(options.preparedArtifact!.path, name)))))
  }
  if (options.preparedArtifact) return sha(options.preparedArtifact.path)
  const aliases = new Map<string, string>([
    [historicalPluginCatalogPath, pluginCatalogSourcePath],
    [legacyManagementHostPatch, managementHostPatch],
    [join(lfxHistoricalRuntimePath, 'server.py'), join(lfxRuntimeResourcePath, 'server.py')],
  ].map(([path, target]) => [join(options.programRoot, path), join(options.programRoot, target)]))
  const lfx = relative(options.programRoot, lfxRuntimeDirectory(options.programRoot))
  const roots = ['packages/tooling/hep-deploy/platform-support/plugin/src', 'packages/tooling/hep-deploy/platform-support/plugin/contracts', 'packages/tooling/hep-deploy/platform-support/plugin/assets', 'packages/tooling/hep-deploy/platform-support/plugin/business',
    ...['hep_lfx.py', 'server.py', lfxPythonModuleValidator, 'requirements.txt', 'requirements.in', 'python-runtime.json'].map(file => join(lfx, file)),
    'platform/extensions', 'plugins/mcp-manager', 'apps/web/dsh-adapter/src',
    'packages/tooling/hep-deploy/platform-support/profile', 'packages/tooling/hep-deploy/profile', 'packages/tooling/hep-deploy/extensions']
  const selected = roots.flatMap(path => files(join(options.programRoot, path)))
  for (const path of ['packages/runtime/hep-business-runtime/adapter/dsh-browser-inspect.mjs', 'packages/runtime/hep-business-runtime/adapter/runtime-package-layout.mts',
    'packages/tooling/hep-deploy/build/platform-build-entry.mts', 'packages/tooling/hep-deploy/build/runtime-bundles.mts',
    'packages/tooling/hep-deploy/build/business-boundary.mts', 'packages/tooling/hep-deploy/build/business-packages.mts',
    'packages/client/hep-platform-client/build.mjs', nativeMcpManifestSource]) {
    selected.push(join(options.programRoot, path))
  }
  selected.push(platformBuildEntry(options.programRoot).file)
  if (existsSync(join(options.programRoot, 'package.json'))) selected.push(join(options.programRoot, 'package.json'))
  selected.push(...['packages/tooling/hep-deploy/platform-support/plugin/package.json', 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml', 'apps/web/dsh-adapter/package.json',
    'apps/web/dsh-adapter/pnpm-lock.yaml', 'apps/web/dsh-adapter/build.mjs'].map(path => join(options.programRoot, path)))
  for (const name of ['packages/tooling/hep-deploy/platform-support/dsh-platform', 'apps/cli/platform.mts', 'packages/tooling/hep-deploy/platform-lifecycle.mts', 'packages/tooling/hep-deploy/update.mts',
    'packages/tooling/hep-deploy/platform-readiness.mts',
    'packages/tooling/hep-deploy/update-activity.mts', 'packages/tooling/hep-deploy/update-recovery.mts', 'packages/tooling/hep-deploy/update-build-artifacts.mts',
    'packages/tooling/hep-deploy/business-runtime-projection.mts',
    'packages/tooling/hep-deploy/update-profile.mts', 'packages/tooling/hep-deploy/security-operations-extension.mts',
    'packages/tooling/hep-deploy/workspace-extension-artifact.mts',
    'apps/cli/manager-start.mts', 'apps/cli/manager-process.mts', 'apps/cli/manager-initialize.mts', 'apps/cli/agent-access-connector.mts',
    'packages/tooling/hep-deploy/package.json', 'packages/tooling/hep-deploy/manager-launch.mts', 'packages/tooling/hep-deploy/bootstrap-preflight.mts',
    'packages/tooling/hep-deploy/platform-support/runtime-env.sh', 'platform/paths-cli.mts', 'apps/cli/paths.mts', 'apps/cli/package.json',
    'packages/tooling/hep-deploy/business-readiness.mts',
    'packages/tooling/hep-deploy/native-profile-references.mts', 'packages/tooling/hep-deploy/mcp-store-prepare.mts',
    'packages/tooling/hep-deploy/bootstrap/server.mts', 'packages/tooling/hep-deploy/bootstrap/workspace.ts',
    'packages/tooling/hep-deploy/bootstrap/client.ts', 'packages/host/hep-web/assets/harness-logo.svg',
    'tsconfig.base.json', 'tsconfig.types.json',
    'tsconfig.platform.json', 'scripts/check/types/js-yaml.d.ts']) {
    selected.push(join(options.programRoot, name))
  }
  selected.push(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/cordis.patch.yml'))
  const catalog = programPluginCatalogFile(options.programRoot)
  if (catalog) selected.push(catalog)
  selected.push(...nativeUpdateSources(options))
  if (!options.clientOnly) {
    selected.push(...files(join(options.programRoot, 'packages/runtime/hep-business-runtime/adapter/standalone')))
    for (const { directory } of programToolPackages(options.programRoot)) {
      const packageRoot = join(options.programRoot, directory)
      selected.push(...files(packageRoot, aliases).filter(path => !relative(packageRoot, path).startsWith('test/')))
    }
    selected.push(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/hep'), ...files(join(options.programRoot, 'apps/cli')))
    selected.push(...files(join(options.programRoot, 'scripts/test')))
    selected.push(...evaluationImplementationFiles(options.programRoot).flatMap(([name, path]) => name.includes('/lib/') ? [] : [path]))
  }
  if (options.managementOnly) selected.push(...files(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/store')))
  const workspace = join(options.dataRoot, 'workspace.json')
  if (existsSync(workspace)) selected.push(workspace)
  selected.push(...workspaceExtensionSources(options))
  selected.push(join(options.programRoot, legacyManagementHostPatch))
  const digests = new Map([...new Set(selected)].map(path => [path, sourceDigest(path, aliases)]))
  for (const [path, digest] of Object.entries(managementHostBundleInputs(options.programRoot))) {
    digests.set(join(options.programRoot, path), digest)
  }
  return hash([...digests.keys()].sort().map(path => `${path}\0${digests.get(path)}`).join('\n'))
}
function liveSnapshot(options: UpdateOptions, mcpUpdateFiles: readonly string[] = []) {
  if (options.preparedArtifact?.scope === 'business-runtime') {
    const path = scopedTarget(options)!
    return { [path]: businessRuntimeSha(path) }
  }
  if (options.clientOnly) {
    const path = scopedTarget(options)!
    return { [path]: sha(path) }
  }
  const overlay = join(managerHome(options.dataRoot), 'profiles/harness-platform/harness-platform.patch.yml')
  const activeExtensions = existsSync(overlay) ? readFileSync(overlay, 'utf8').split('\n').flatMap(line => {
    const value = line.match(/^\s+name: (.+)$/)?.[1]
    if (!value?.includes('/.hep/state/build-cache/')) return []
    const path = JSON.parse(value)
    if (typeof path !== 'string' || ![workspaceLocalPath(options.dataRoot, 'build-cache'), join(options.dataRoot, '.hep/state/mcp/build-cache')].some(root => path.startsWith(root + '/'))) throw new Error('已加载扩展缓存不属于当前数据根')
    return files(dirname(path))
  }) : []
  return Object.fromEntries([
    ...files(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib')),
    ...mcpUpdateFiles,
    ...(options.preparedArtifact ? [] : nativePlugins(options.programRoot).flatMap(plugin => plugin.artifacts.flatMap(artifact => files(join(options.programRoot, artifact.output))))),
    ...files(join(options.programRoot, 'apps/web/dsh-adapter/lib')),
    ...[join(options.programRoot, 'packages/runtime/hep-business-runtime/adapter/dsh-browser-inspect.mjs')].filter(existsSync),
    ...files(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/business/mcp-manager.js')),
    ...retiringOutputs(options).flatMap(path => files(path)),
    ...files(join(managerHome(options.dataRoot), 'profiles/harness-platform')).filter(path => !path.includes('/node_modules/') && !path.endsWith('/node_modules')),
    ...activeExtensions,
  ].map(path => [path, sha(path)]))
}
function extensionSnapshot(inspection: UpdateInspection) {
  return Object.fromEntries((inspection.extensions ?? []).flatMap(extension => files(extension.output)).map(path => [path, sha(path)]))
}
function sameSnapshot(before: Record<string, string | null>, after: Record<string, string | null>) { return JSON.stringify(before) === JSON.stringify(after) }
const processIdentityKeys = new Set(['HOME', 'XDG_CONFIG_HOME', 'DSH_HOME', 'HARNESS_ASSET_ROOT', 'HARNESS_MANAGER_DSH_HOME', 'HARNESS_PROGRAM_ROOT'])
function processEnvironment(pid: number, identityOnly = false): NodeJS.ProcessEnv {
  return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').flatMap(line => {
    const index = line.indexOf('='), key = line.slice(0, index)
    return index > 0 && (!identityOnly || processIdentityKeys.has(key)) ? [[key, line.slice(index + 1)]] : []
  }))
}
function command(program: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; log?: string; timeout?: number }) {
  const result = spawnSync(program, args, { cwd: options.cwd, env: options.env, encoding: 'utf8', timeout: options.timeout ?? 120_000, maxBuffer: 16 * 1024 * 1024 })
  if (options.log) writeFileSync(options.log, (result.stdout ?? '') + (result.stderr ?? ''), { mode: 0o600 })
  if (result.error || result.status !== 0) {
    const detail = redactText((result.stderr || result.error?.message || '').trim()).slice(-4000)
    throw new Error(`更新步骤未完成：${program.split('/').at(-1)}（退出码 ${result.status ?? 'unknown'}）${options.log ? `；详见 ${options.log}` : detail ? `\n${detail}` : ''}`)
  }
  return result.stdout
}
function preparedProfile(options: UpdateOptions, environment: NodeJS.ProcessEnv) {
  for (const directory of ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']) {
    const root = join(options.programRoot, directory)
    if (sha(join(root, 'pnpm-lock.yaml')) !== sha(join(root, 'node_modules/.pnpm/lock.yaml')) || !sha(join(root, 'pnpm-lock.yaml'))) {
      console.error(`hep-deploy warning: ${directory} 已装依赖与锁文件不符；继续使用当前已安装依赖并记录 warning`)
    }
  }
  if (options.clientOnly) return {}
  if (options.managementOnly) {
    const names = (path: string) => new Set([...readFileSync(path, 'utf8').matchAll(/^\s+name:\s+['"]?(@harness-engineering-platform\/[a-z0-9-]+)['"]?\s*$/gm)].map(row => row[1]))
    const template = names(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml'))
    const applied = names(join(managerHome(options.dataRoot, environment), 'profiles/harness-platform/harness-platform.patch.yml'))
    const missing = nativeManagementPackages(options.programRoot).find(node => template.has(node.package) && !applied.has(node.package))
    if (missing) throw new Error(`管理 Profile 尚未接入 ${missing.package}；首次装配切换使用完整平台更新。`)
    return {}
  }
  // 渲染当前配置并使用现场已安装依赖，不调用会修改运行目录的 prepare。
  const { home, overlay, extensions, version } = renderPreparedProfile(options.programRoot, options.dataRoot, environment)
  const path = join(home, 'profiles/harness-platform/harness-platform.patch.yml')
  // 渲染后的配置与程序制品一起暂存、应用和恢复。
  return { overlay: { path, text: overlay }, userPatch: { path: join(dirname(path), 'cordis.patch.yml'), text: codexPatchForUpdate(home) }, extensions, profileVersion: version }
}

function prepareWorkspaceProfile(options: UpdateOptions, stage: string, record: string, inspection: UpdateInspection, programEntries: UpdateEntry[]) {
  if (options.preparedArtifact || options.clientOnly || options.managementOnly || inspection.profileVersion === undefined
    || !inspection.overlay || !inspection.userPatch) return
  const { programRoot, dataRoot } = options
  const home = join(stage, 'extension-home')
  const environment = { ...inspection.environment, HEP_OFFLINE: '1', DSH_HOME: home, HARNESS_MANAGER_DSH_HOME: home,
    TMPDIR: stage, TMP: stage, TEMP: stage }
  const businessRoot = inspection.environment.HARNESS_BUSINESS_AGENTS_ROOT ?? businessAgentsRoot(dataRoot)
  mkdirSync(home, { mode: 0o700 })
  const declared = json(join(dataRoot, 'workspace.json')).extensions ?? []
  return stageUpdateProfile({ programRoot, dataRoot, businessRoot, declared, stage, programEntries,
    profile: { path: inspection.overlay.path, userPatch: inspection.userPatch, version: inspection.profileVersion },
    build: (entry, staged) => command(process.execPath, [entry], { cwd: staged.programRoot,
      env: { ...environment, HEP_ROOT: staged.programRoot, HEP_PROGRAM_ROOT: staged.programRoot, HARNESS_PROGRAM_ROOT: staged.programRoot,
        HARNESS_ASSET_ROOT: staged.dataRoot, HEP_DATA_ROOT: staged.dataRoot, HEP_ASSET_ROOT: staged.dataRoot,
        HARNESS_MANAGER_WORKSPACE_ROOT: dirname(staged.dataRoot), HARNESS_BUSINESS_AGENTS_ROOT: staged.businessRoot },
      log: join(record, `extension-${hash(entry).slice(0, 10)}.log`), timeout: 120_000 }).trim(),
  })
}

/** 原生清单返回 Profile 中的模块标识，在该 Profile 中解析并核对实际更新文件。 */
export function activeMcpUpdateEntry(rows: unknown, profile: string, target: string) {
  const entries = Array.isArray(rows) ? rows.filter(row => row?.patchId === platformModuleEntries.mcp &&
    row.enabled === true && row.fiberPhase === 'active' && !row.readOnlyReason) : []
  const entry = entries.length === 1 ? entries[0] : undefined
  if (typeof entry?.entryId === 'string' && typeof entry.moduleName === 'string') {
    const specifier = entry.moduleName
    const path = specifier === '@harness-engineering-platform/hep-mcp'
      ? createRequire(join(profile, 'package.json')).resolve(specifier)
      : specifier.startsWith('file:') ? fileURLToPath(specifier) : undefined
    if (path && realpathSync(path) === realpathSync(target)) return entry.entryId
  }
  throw new Error('未找到与更新目标一致的活动 MCP 管理插件')
}

async function prepareMcpManagerReload(options: UpdateOptions, inspection: UpdateInspection) {
  const rpc = await connectUpdateRpc(options, inspection.state)
  const rows = await rpc('pluginManager/listPlugins', { args: {} }, true)
  const profile = join(managerHome(options.dataRoot, inspection.environment), 'profiles/harness-platform')
  const entryId = activeMcpUpdateEntry(rows, profile, scopedTarget(options)!)
  return async () => {
    const result = await rpc('pluginManager/setPluginEnabled', { args: { id: entryId, enabled: true } }, true)
    if (result?.application !== 'applied') throw new Error('DSH 未确认 MCP 管理插件热加载')
  }
}

async function inspect(options: UpdateOptions): Promise<UpdateInspection> {
  const businessRuntime = options.preparedArtifact?.scope === 'business-runtime'
  const extensionUpdate = options.preparedArtifact?.scope === 'extension' ? options.preparedArtifact : undefined
  const state = managedState(options.dataRoot, options.programRoot)
  if (!state || !state.detached || (businessRuntime && state.phase !== 'running') || !ownsPort(state.pid, state.host, state.port)) throw new Error('更新只支持当前已启动并受管的本机平台')
  const environment = processEnvironment(state.pid, businessRuntime)
  if (environment.HARNESS_PROGRAM_ROOT !== options.programRoot || environment.HARNESS_ASSET_ROOT !== options.dataRoot || environment.DSH_HOME !== managerHome(options.dataRoot, environment) || !environment.HOME || !isAbsolute(environment.HOME)) throw new Error('进程程序根、数据根或HOME身份不符，未应用')
  const workspaceId = workspaceIdentity(options.dataRoot).id
  // 只核对宿主磁盘和受管进程；不登录、不枚举任务、不触发平台或实例装载。
  if (businessRuntime) return { state, workspaceId, environment, busy: [] }
  const prepared = options.preparedArtifact ? {} : preparedProfile(options, environment)
  const command = [readlinkSync(`/proc/${state.pid}/exe`), ...readFileSync(`/proc/${state.pid}/cmdline`, 'utf8').split('\0').filter(Boolean).slice(1)]
  // 原地构建可能先于 update；启动记录之后写入的服务端制品不能视为已装载。
  const started = statSync(workspaceLocalPath(options.dataRoot, 'platform-service/state.json')).mtimeMs
  const checkActivation = !extensionUpdate && !scopedTarget(options)
  const sdkWorker = checkActivation ? sdkWorkerOutput(options.programRoot) : undefined
  const pendingActivation = checkActivation && (environment.NODE_OPTIONS !== platformNodeOptions(environment.NODE_OPTIONS, state.nodeHeapMb)
    || Object.keys(liveSnapshot(options)).some(path => path.endsWith('.js')
      && basename(path) !== 'client.js' && path !== sdkWorker && statSync(path).mtimeMs > started))
  const extensionId = extensionUpdate?.extensionId ?? securityOperationsExtension
  const expectedExtension = prepared.extensions?.find(item => item.id === extensionId)
  if (extensionUpdate || expectedExtension) {
    const rpc = await connectUpdateRpc(options, state)
    const busy = await readUpdateActivity(options, state, workspaceId, rpc)
    const [mcp, loader] = await Promise.all([rpc('mcp/list', {}), rpc('pluginManager/listPlugins', { args: {} }, true)])
    const loadedExtension = extensionId === securityOperationsExtension
      ? activeSecurityOperationsExtension(mcp, loader, workspaceId, options.dataRoot, expectedExtension?.output)
      : activeWorkspaceExtension(mcp, loader, workspaceId, options.dataRoot, extensionId, expectedExtension?.output)
    return { state, workspaceId, environment, command, pendingActivation, ...prepared, busy, loadedExtension }
  }
  return { state, workspaceId, environment, command, pendingActivation, ...prepared, busy: await readUpdateActivity(options, state, workspaceId) }
}
async function build(options: UpdateOptions, stage: string, inspection: UpdateInspection, record: string): Promise<UpdateEntry[]> {
  const output = join(stage, 'artifacts')
  const environment = { ...inspection.environment, HEP_OFFLINE: '1', TMPDIR: stage, TMP: stage, TEMP: stage }
  const selected = scopedTarget(options)
  if (options.preparedArtifact && selected) {
    const source = join(output, basename(selected))
    mkdirSync(output, { recursive: true })
    writeFileSync(source, readFileSync(options.preparedArtifact.path))
    command(process.execPath, ['--check', source], { cwd: options.programRoot, env: environment, log: join(record, 'build.log') })
    return [{ source, target: selected }]
  }
  const requirements = join(lfxRuntimeDirectory(options.programRoot), 'requirements.txt')
  if (!options.clientOnly && !options.managementOnly && existsSync(requirements)) {
    command(process.execPath, [join(options.programRoot, 'packages/tooling/hep-deploy/cli.mts'), 'lfx-prepare', '--offline', '--program-root', options.programRoot],
      { cwd: options.programRoot, env: environment, log: join(record, 'lfx-prepare.log'), timeout: 300_000 })
  }
  const { file, cwd } = platformBuildEntry(options.programRoot)
  const buildOptions = [file, '--out-dir', output]
  if (options.clientOnly) buildOptions.push('--client-only')
  if (options.managementOnly) buildOptions.push('--management-only')
  command(process.execPath, buildOptions, { cwd, env: environment, log: join(record, 'build.log'), timeout: 300_000 })
  if (options.clientOnly) {
    const target = selected!, source = join(output, 'native-' + relative(options.programRoot, target))
    if (!existsSync(source)) throw new Error('平台客户端构建产物缺失，未应用')
    return [{ source, target }]
  }
  const entries = collectManagementArtifacts(options, output, files(output))
  if (options.managementOnly) return entries
  const browserDriver = join(options.programRoot, 'packages/runtime/hep-business-runtime/adapter/dsh-browser-inspect.mjs')
  if (existsSync(browserDriver)) {
    const stagedDriver = join(stage, 'dsh-browser-inspect.mjs')
    writeFileSync(stagedDriver, readFileSync(browserDriver))
    entries.push({ source: stagedDriver, target: browserDriver })
  }
  const node = inspection.environment.HEP_NODE || inspection.command?.[0] || process.execPath
  const prepare = "import { pathToFileURL } from 'node:url'; const { preparePlatformBusinessBuilds } = await import(pathToFileURL(process.argv[1]).href); await preparePlatformBusinessBuilds(process.argv[2], {}, { offline: true });"
  command(node, ['--input-type=module', '--eval', prepare, join(options.programRoot, 'packages/tooling/hep-deploy/business-build.mts'), options.dataRoot],
    { cwd: options.programRoot, env: environment, log: join(record, 'business-build.log'), timeout: 300_000 })
  return entries
}
async function lifecycle(action: 'stop' | 'start' | 'restore', options: UpdateOptions, inspection: UpdateInspection) {
  const extensionUpdate = options.preparedArtifact?.scope === 'extension'
  if (action === 'restore') { await restoreManagedProcess(inspection.state, inspection.command ?? [], inspection.environment, extensionUpdate ? extensionReadyTimeout : undefined); return }
  if (action === 'stop' && !extensionUpdate && serviceOwner(options.dataRoot)) command(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), ['autostart', 'enable'], { cwd: options.programRoot, env: inspection.environment })
  const args = action === 'start' ? ['start', ...platformAddressArgs(inspection.state), ...(extensionUpdate ? ['--ready-timeout-ms', String(extensionReadyTimeout)] : [])] : ['stop']
  command(join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args, { cwd: options.programRoot, env: inspection.environment, timeout: extensionUpdate && action === 'start' ? 840_000 : 120_000 })
}
async function verify(options: UpdateOptions, activation: UpdateReport['activation']): Promise<UpdateInspection> {
  const verified = await inspect(options)
  if (activation === 'managed-restart') await waitForPlatformModuleReadiness(verified.state)
  return verified
}
const defaults: UpdateServices = { inspect, build, lifecycle, verify, prepareMcpManagerReload }

function validateManagementArtifacts(programRoot: string, stage: string, entries: UpdateEntry[]) {
  const lib = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/lib')
  const byTarget = new Map(entries.map(entry => [entry.target, entry.source]))
  const indexTarget = join(programRoot, managementSupportIndex)
  const index = byTarget.get(indexTarget)
  if (!index) throw new Error(`缺少管理平台聚合构建索引：${managementSupportIndex}`)
  const expected = validateManagementSupportIndex(programRoot, index, target => byTarget.get(target))
  expected.add(indexTarget)
  for (const plugin of nativeManagementPackages(programRoot)) for (const artifact of plugin.artifacts) {
    const target = join(programRoot, artifact.output)
    const source = join(stage, 'artifacts', artifact.stagedOutput)
    if (byTarget.get(target) !== source || !existsSync(source) || !lstatSync(source).isFile()) {
      throw new Error(`管理平台独立插件制品缺失或位置不符：${plugin.id}`)
    }
    expected.add(target)
  }
  for (const driver of ['dsh-eval-common.mjs', 'evaluation-wait.mjs']) {
    const target = join(lib, driver), source = join(stage, 'artifacts', driver)
    if (byTarget.get(target) !== source || !lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('管理平台更新缺少 H06 评测驱动制品：' + driver)
    }
    expected.add(target)
  }
  const client = currentPluginOutput(programRoot, 'C01')
  if (!client || !expected.has(client) || entries.length !== expected.size || entries.some(entry => !expected.has(entry.target))) {
    throw new Error('管理平台更新包含其他目标或缺少平台入口，未应用')
  }
}

/** 本机源码制品更新；历史数据和安装清单始终由原工作区维护。 */
export async function updatePlatform(input: UpdateOptions, services: UpdateServices = defaults): Promise<UpdateReport> {
  const artifact = input.preparedArtifact
  const clientOnly = input.clientOnly || artifact?.scope === 'client'
  const mcpManagerUpdate = artifact?.scope === 'mcp-manager', businessRuntime = artifact?.scope === 'business-runtime'
  const extensionArtifact = artifact?.scope === 'extension' ? artifact : undefined
  if (input.interruptSessionId !== undefined && (!extensionArtifact || !/^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.interruptSessionId))) throw new Error('--interrupt-session-id 仅接受定向扩展更新中明确指定的原生会话 ID')
  if (input.managementOnly && (clientOnly || artifact)) throw new Error('--management-only 须独立于客户端和指定制品更新使用')
  if (mcpManagerUpdate && (clientOnly || input.interruptSessions)) throw new Error('--mcp-manager-artifact 需要独立使用并保留在途会话')
  if (businessRuntime && (clientOnly || input.interruptSessions)) throw new Error('--business-runtime-artifact 不可与 --client-only 或 --interrupt-sessions 一起使用')
  if (extensionArtifact && (clientOnly || input.interruptSessions)) throw new Error('--extension-artifact 不可与 --client-only 或 --interrupt-sessions 一起使用')
  const options = { ...input, clientOnly, programRoot: realpathSync(input.programRoot), dataRoot: realpathSync(input.dataRoot) }
  if ((businessRuntime || extensionArtifact) && existsSync(workspaceLocalPath(options.programRoot, 'installation.json'))) throw new Error(`--${artifact!.scope}-artifact 仅适用于当前本机源码平台`)
  const target = scopedTarget(options)
  const expectedBase = artifact?.baseSha256
  const artifactLabel = mcpManagerUpdate ? ' MCP 管理插件' : businessRuntime ? '业务 Runtime' : '客户端'
  const baseError = `${businessRuntime ? '宿主现有' : '运行中的'}${artifactLabel}摘要与预期不符，未应用`
  let artifactIdentity: UpdateReport['artifact']
  let runtimeProjection: RuntimeProjection | undefined
  if (artifact && !extensionArtifact) {
    if (!target || !expectedBase || !/^[a-f0-9]{64}$/.test(expectedBase) || (businessRuntime ? businessRuntimeSha(target) : sha(target)) !== expectedBase) throw new Error(baseError)
    const path = resolve(artifact.path)
    if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`更新${artifactLabel}需要本机常规文件`)
    if (businessRuntime) {
      const candidateSha256 = sha(path)
      if (!candidateSha256) throw new Error('指定业务 Runtime 制品不可读取')
      artifactIdentity = { target: relative(options.programRoot, target), baseSha256: expectedBase, candidateSha256 }
      runtimeProjection = planBusinessRuntimeProjection(options.programRoot, target, path, expectedBase, candidateSha256)
    }
    options.preparedArtifact = { ...artifact, path }
  }
  if (mcpManagerUpdate) mcpManagerUpdateFiles(options.programRoot)
  const localArtifactUpdate = !clientOnly && !artifact
  if (localArtifactUpdate) assertRunnableArtifactRollback(options.programRoot)
  const observed = await services.inspect(options)
  const extensionPlan = extensionArtifact ? planWorkspaceExtension(options.programRoot, options.dataRoot, observed.environment, extensionArtifact) : undefined
  const checkLoadedExtension = (inspection: UpdateInspection, expected: string, id = securityOperationsExtension) => {
    if (inspection.loadedExtension?.id !== id || inspection.loadedExtension.sourceDigest !== expected) throw new Error('在线装载的工作区扩展与预期摘要不符')
  }
  const isBlocking = (item: BusyItem) => extensionPlan
    ? !(item.kind === 'session' && item.state === 'running' && item.id === options.interruptSessionId)
    : !options.interruptSessions || !['session', 'assistant'].includes(item.kind)
  if (extensionPlan) checkLoadedExtension(observed, extensionPlan.identity.previousDigest, extensionPlan.identity.id)
  const report: UpdateReport = { status: options.dryRun ? 'planned' : 'unchanged', programRoot: options.programRoot, dataRoot: options.dataRoot, workspaceId: observed.workspaceId, pid: observed.state.pid, activation: 'none', busy: observed.busy, changed: [],
    ...(artifactIdentity ? { artifact: artifactIdentity, activityChecked: false } : {}),
    ...(extensionPlan ? { extensionArtifact: { ...extensionPlan.identity, readyTimeoutMs: extensionReadyTimeout } } : {}) }
  if (runtimeProjection && (!runtimeProjectionMatches(runtimeProjection.before)
    || businessRuntimeSha(runtimeProjection.evidencePath) !== runtimeProjection.evidenceSha
    || businessRuntimeSha(options.preparedArtifact!.path) !== artifactIdentity?.candidateSha256)) {
    throw new Error('核对进程期间业务 Runtime 制品或依赖投影发生变化，未应用')
  }
  if (options.dryRun) {
    if (extensionPlan) report.changed = extensionPlan.updates.filter(item => item.before !== item.next).map(item => relative(options.programRoot, item.path))
    else if (runtimeProjection) report.changed = Object.keys(runtimeProjection.after)
      .filter(path => runtimeProjection!.before[path] !== runtimeProjection!.after[path]).map(path => relative(options.programRoot, path))
    else report.changed = retiringOutputs(options).map(path => relative(options.programRoot, path))
    if ((extensionPlan ? observed.busy.some(isBlocking) : observed.busy.length) && (!target || mcpManagerUpdate)) report.status = 'busy'
    return report
  }
  const base = workspaceStateDirectory(options.programRoot, 'platform-updates'), lock = join(base, 'update.lock')
  try { mkdirSync(lock); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, birth: processBirth(process.pid) })) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    let stale = false
    try { const owner = json(join(lock, 'owner.json')); stale = !!owner.birth && processBirth(owner.pid) !== owner.birth } catch { /* 不清理来源未知的锁。 */ }
    if (!stale) throw new Error('另一个平台更新仍在执行，请稍后重试')
    rmSync(lock, { recursive: true }); return updatePlatform(input, services)
  }
  const record = join(base, randomUUID())
  let scratch: string | undefined
  let stopped = false, applied = false
  let previousWorkspaceExtension: string | undefined, candidateWorkspaceExtension: string | undefined
  let profileEntries: UpdateEntry[] = []
  let reloadMcpManager: (() => Promise<void>) | undefined
  const backups: UpdateBackup[] = []
  const retiredBackups: Array<{ target: string; backup: string }> = []
  const verifyApplication = async () => {
    const verified = await services.verify(options, report.activation)
    if (verified.workspaceId !== observed.workspaceId) throw new Error('更新后工作区身份不符')
    if (report.activation !== 'managed-restart' && (verified.state.pid !== observed.state.pid || verified.state.birth !== observed.state.birth)) throw new Error('无需启停的更新不应改变平台进程')
    if (verified.state.host !== observed.state.host || verified.state.port !== observed.state.port || verified.state.publicUrl !== observed.state.publicUrl
      || verified.environment.HOME !== observed.environment.HOME || verified.environment.DSH_HOME !== observed.environment.DSH_HOME) throw new Error('更新后监听地址或平台HOME发生变化')
    return verified
  }
  const verifyPreviousExtension = async (checkDisk = false) => {
    const verified = await verifyApplication()
    if (extensionPlan) {
      checkLoadedExtension(verified, extensionPlan.identity.previousDigest, extensionPlan.identity.id)
      if (checkDisk) verifyExtensionOnDisk(extensionPlan, 'before')
    }
    if (previousWorkspaceExtension) checkLoadedExtension(verified, previousWorkspaceExtension)
  }
  const verifyOrRestartPrevious = async () => {
    try { await verifyPreviousExtension(true) }
    catch {
      await services.lifecycle('restore', options, observed)
      await verifyPreviousExtension()
    }
  }
  try {
    mkdirSync(record, { mode: 0o700 })
    report.stage = record
    const stage = createWorkspaceOperation(extensionPlan ? options.dataRoot : options.programRoot, 'platform-update')
    scratch = stage
    const mcpUpdateFiles = mcpManagerUpdate ? mcpManagerUpdateFiles(options.programRoot) : []
    const source = sourceSnapshot(options), live = liveSnapshot(options, mcpUpdateFiles), retiring = retiringOutputs(options)
    const retiringContents = retirementSnapshot(retiring)
    if (localArtifactUpdate) assertRunnableArtifactRollback(options.programRoot)
    if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'before')
    if (target && expectedBase && live[target] !== expectedBase) throw new Error(baseError)
    if (artifactIdentity && source !== artifactIdentity.candidateSha256) throw new Error('指定业务 Runtime 制品在准备期间变化，未应用')
    const programEntries = extensionPlan ? stageWorkspaceExtension(extensionPlan, stage) : await services.build(options, stage, observed, record)
    if (localArtifactUpdate) {
      const unresolved = unresolvedManagementArtifactReferences(options.programRoot, new Map(programEntries.map(entry => [entry.target, entry.source])))
      if (unresolved.length) throw new Error(`候选管理制品仍引用已退役入口，未应用\n${unresolved.join('\n')}`)
    }
    const profile = prepareWorkspaceProfile(options, stage, record, observed, programEntries)
    profileEntries = profile?.entries ?? []
    const entries = [...programEntries, ...profileEntries]
    const candidateSecurityOperations = profile?.extensions.find(entry => entry.id === securityOperationsExtension)
    if (candidateSecurityOperations) {
      const currentSecurityOperations = observed.extensions?.find(entry => entry.id === securityOperationsExtension)
      if (!currentSecurityOperations) throw new Error('缺少现用安全运营扩展装载记录，未应用')
      previousWorkspaceExtension = basename(currentSecurityOperations.output)
      candidateWorkspaceExtension = basename(candidateSecurityOperations.output)
      checkLoadedExtension(observed, previousWorkspaceExtension)
      report.workspaceExtension = { id: candidateSecurityOperations.id, previousDigest: previousWorkspaceExtension, candidateDigest: candidateWorkspaceExtension }
    }
    if (profile) verifyUpdateExtensionCandidates(options.programRoot, options.dataRoot, profile.extensions)
    const pluginRoot = join(options.programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
    const stagedTargets = entries.map(entry => relative(pluginRoot, entry.target))
    const stale = findRetiredPluginArtifacts(path => stagedTargets.some(target => target === path || target.startsWith(path + '/')), options.programRoot)
    if (stale.length) throw new Error(`更新含退役插件制品：${stale.join('、')}`)
    if (options.managementOnly) validateManagementArtifacts(options.programRoot, stage, entries)
    if (target && entries.some(entry => entry.target !== target)) throw new Error(`仅${artifactLabel.trim()}更新包含其他目标，未应用`)
    if (artifact && !extensionPlan && (entries.length !== 1 || !existsSync(entries[0].source))) throw new Error('定向更新需要一个有效构建制品，未应用')
    if (runtimeProjection) {
      const projectionSource = join(stage, 'business-runtime-dependencies.json')
      writeFileSync(projectionSource, runtimeProjection.bytes, { flag: 'wx', mode: 0o600 })
      entries.push({ source: projectionSource, target: runtimeProjection.path })
    }
    const staged = entries.map(entry => sha(entry.source)), extensions = extensionSnapshot(observed)
    if (artifact && !extensionPlan && staged[0] !== source) throw new Error('指定制品在准备期间变化，未应用')
    if (sourceSnapshot(options) !== source || !sameSnapshot(liveSnapshot(options, mcpUpdateFiles), live)) throw new Error('源码、Profile或运行制品在构建期间变化；保留构建结果，未应用')
    const current = await services.inspect(options)
    if (current.state.pid !== observed.state.pid || current.state.birth !== observed.state.birth || current.workspaceId !== observed.workspaceId) throw new Error('受管进程在构建期间变化，未应用')
    report.busy = current.busy
    if (current.profileVersion !== observed.profileVersion || JSON.stringify(current.userPatch) !== JSON.stringify(observed.userPatch)
      || JSON.stringify(current.overlay) !== JSON.stringify(observed.overlay) || JSON.stringify(current.extensions) !== JSON.stringify(observed.extensions)) throw new Error('生成Profile来源在更新准备期间变化；保留构建结果，未应用')
    if (sourceSnapshot(options) !== source || !sameSnapshot(liveSnapshot(options, mcpUpdateFiles), live) || !sameSnapshot(extensionSnapshot(observed), extensions)
      || JSON.stringify(retiringOutputs(options)) !== JSON.stringify(retiring) || entries.some((entry, index) => sha(entry.source) !== staged[index])) throw new Error('应用前来源或制品摘要变化；保留构建结果，未应用')
    const changed = entries.filter(entry => sha(entry.source) !== sha(entry.target))
    report.changed = [...changed.map(entry => entry.target), ...retiring].map(path => relative(options.programRoot, path))
    if (extensionPlan) checkLoadedExtension(current, extensionPlan.identity.previousDigest, extensionPlan.identity.id)
    if (previousWorkspaceExtension) checkLoadedExtension(current, previousWorkspaceExtension)
    const pendingActivation = !extensionPlan && !target && current.pendingActivation
    if (!changed.length && !retiring.length && !pendingActivation) return report
    const hot = !extensionPlan && !pendingActivation && !retiring.length
    const currentClient = hot ? currentPluginOutput(options.programRoot, 'C01') : undefined
    const sdkWorker = hot ? sdkWorkerOutput(options.programRoot) : undefined
    const clientOnly = hot && changed.every(entry => entry.target === currentClient)
    const workerOnly = hot && changed.every(entry => entry.target === sdkWorker)
    const blocking = current.busy.filter(isBlocking)
    if (!clientOnly && !workerOnly && !businessRuntime && blocking.length) { report.status = 'busy'; return report }
    if (mcpManagerUpdate) {
      if (!services.prepareMcpManagerReload) throw new Error('MCP 管理插件原生热加载不可用')
      reloadMcpManager = await services.prepareMcpManagerReload(options, current)
      const currentFiles = mcpManagerUpdateFiles(options.programRoot)
      if (sourceSnapshot(options) !== source || !sameSnapshot(liveSnapshot(options, currentFiles), live) || sha(entries[0].source) !== staged[0]) {
        throw new Error('应用前来源或制品摘要变化；保留构建结果，未应用')
      }
    }
    report.activation = businessRuntime ? 'next-instance-reload' : clientOnly || reloadMcpManager ? 'native-hmr' : workerOnly ? 'next-sdk-operation' : 'managed-restart'
    for (const [index, entry] of changed.entries()) {
      const existed = existsSync(entry.target), path = join(record, 'backup', String(index)), mode = existed ? statSync(entry.target).mode & 0o777 : 0o644
      const workspaceRoot = extensionPlan || profileEntries.includes(entry) ? options.dataRoot : options.programRoot
      verifyUpdateScratch(workspaceRoot, entry.target)
      if (existed) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, readFileSync(entry.target), { mode: 0o600 }) }
      if (profileEntries.includes(entry) && sha(path) !== (live[entry.target] ?? null)) throw new Error('备份期间 Profile 装载记录发生变化，未应用')
      backups.push({ target: entry.target, path, mode, existed, workspaceRoot })
    }
    if (runtimeProjection && (!runtimeProjectionMatches(runtimeProjection.before)
      || businessRuntimeSha(runtimeProjection.evidencePath) !== runtimeProjection.evidenceSha
      || changed.some(entry => businessRuntimeSha(entry.source) !== runtimeProjection!.after[entry.target])
      || backups.some(backup => businessRuntimeSha(backup.path) !== runtimeProjection!.before[backup.target]))) {
      throw new Error('写入前业务 Runtime 制品、依赖投影或备份发生变化，未应用')
    }
    if (extensionPlan) {
      installWorkspaceExtension(extensionPlan)
      verifyExtensionOnDisk(extensionPlan, 'before')
      if (extensionPlan.updates.some(item => sha(backups.find(backup => backup.target === item.path)!.path) !== hash(item.before))) throw new Error('扩展装载记录备份摘要不符，未应用')
    }
    if (report.activation === 'managed-restart') {
      stopped = true
      await services.lifecycle('stop', options, observed)
      const actualRetiring = retiringOutputs(options)
      if (sourceSnapshot(options) !== source || JSON.stringify(actualRetiring) !== JSON.stringify(retiring)
        || !sameSnapshot(retirementSnapshot(actualRetiring), retiringContents)
        || entries.some((entry, index) => sha(entry.source) !== staged[index])
        || backups.some(backup => sha(backup.target) !== sha(backup.path))) {
        throw new Error('平台停止期间源码或制品发生变化，未应用')
      }
    }
    if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'before')
    if (profile) {
      verifyUpdateExtensionCandidates(options.programRoot, options.dataRoot, profile.extensions)
      publishUpdateExtensions(options.programRoot, options.dataRoot, profile.extensions)
    }
    applied = true
    for (const target of retiring) {
      const backup = join(record, 'retired', relative(pluginRoot, target))
      mkdirSync(dirname(backup), { recursive: true, mode: 0o700 })
      renameSync(target, backup)
      retiredBackups.push({ target, backup })
    }
    for (const entry of changed) {
      const bytes = readFileSync(entry.source)
      if (runtimeProjection && (hash(bytes) !== runtimeProjection.after[entry.target]
        || businessRuntimeSha(entry.target) !== runtimeProjection.before[entry.target])) throw new Error('业务 Runtime 写入时制品或依赖投影发生变化')
      writeUpdateArtifact(backups.find(item => item.target === entry.target)!, bytes)
    }
    if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'candidate')
    await reloadMcpManager?.()
    if (stopped) { await services.lifecycle('start', options, observed); stopped = false }
    const verified = await verifyApplication()
    if (report.activation === 'managed-restart' && verified.state.pid === observed.state.pid && verified.state.birth === observed.state.birth) {
      throw new Error('平台仍在原进程代次，未确认重启后的管理制品装载')
    }
    if (retiringOutputs(options).length) throw new Error('已退役插件制品在更新后仍存在')
    if (profile) {
      verifyUpdateExtensionCandidates(options.programRoot, options.dataRoot, profile.extensions, true)
      if (profile.entries.some(entry => sha(entry.target) !== sha(entry.source))) throw new Error('更新后 Profile 装载记录与本批制品不符')
    }
    if (candidateWorkspaceExtension) {
      if (candidateWorkspaceExtension !== previousWorkspaceExtension && verified.state.pid === observed.state.pid
        && verified.state.birth === observed.state.birth) throw new Error('平台仍在原进程代次，未确认装载新扩展')
      checkLoadedExtension(verified, candidateWorkspaceExtension)
      report.workspaceExtension!.loadedDigest = verified.loadedExtension!.sourceDigest
    }
    if (extensionPlan) {
      if (verified.state.pid === observed.state.pid && verified.state.birth === observed.state.birth) throw new Error('平台仍在原进程代次，未确认装载新扩展')
      checkLoadedExtension(verified, extensionPlan.identity.candidateDigest, extensionPlan.identity.id)
      verifyExtensionOnDisk(extensionPlan, 'candidate')
      report.extensionArtifact!.loadedDigest = verified.loadedExtension!.sourceDigest
    }
    if (artifactIdentity && runtimeProjection) {
      const appliedSha256 = businessRuntimeSha(target!)
      if (appliedSha256 !== artifactIdentity.candidateSha256 || !runtimeProjectionMatches(runtimeProjection.after)) {
        throw new Error('业务 Runtime 制品或依赖投影回读摘要不符')
      }
      artifactIdentity.appliedSha256 = appliedSha256
    }
    report.pid = verified.state.pid; report.status = 'applied'
    return report
  } catch (error) {
    report.status = 'failed'; report.error = error instanceof Error ? error.message : '更新失败'
    if (!applied && !stopped) throw error
    let restored = false
    try {
      if (!applied) {
        await verifyOrRestartPrevious()
        restored = true
        stopped = false
      }
      if (runtimeProjection) {
        restoreBusinessRuntimeBackups(runtimeProjection, backups)
        await verifyApplication()
        restored = runtimeProjectionMatches(runtimeProjection.before)
      } else if (!restored) {
        const stop = report.activation === 'managed-restart' ? async () => {
          stopped = true
          await services.lifecycle('stop', options, observed)
        } : undefined
        await restoreUpdateArtifacts({ profileEntries, backups, retiredBackups, extensionPlan, stop })
        await reloadMcpManager?.()
        if (stopped) { await services.lifecycle('restore', options, observed); stopped = false }
        await verifyPreviousExtension()
        restored = true
      }
    } catch { /* 回执明确保留恢复未确认，不覆盖原始失败。 */ }
    report.recovery = restored ? 'verified' : 'unknown'
    throw new Error(`${report.error}；旧制品${restored ? '已恢复并核验' : '恢复未确认，请查看保留目录'}：${record}`)
  } finally {
    finishUpdate(scratch, lock, report)
  }
}
