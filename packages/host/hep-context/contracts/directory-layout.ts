import { spawnSync } from 'node:child_process'
import {
  chmodSync, closeSync, constants, cpSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, rmSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import manifest from '../resources/directory-layout.json' with { type: 'json' }
import pluginCatalog from '../resources/plugin-catalog.json' with { type: 'json' }
import { readMountEntries, retiredAgentRegistryPath, sameDirectoryMount, type MountEntry } from './paths.ts'
import { businessPluginRepositoryPath, declaredBusinessPluginSource } from './business-plugin-source.ts'
import { installedHistoricalAgentRegistry, readInstallationIdentity, type InstalledWorkspaceIdentity } from './installed-workspace-identity.ts'
import { DirectoryLayoutError, failLayout as fail, type LayoutIssue } from './directory-layout-error.ts'

export { DirectoryLayoutError, type LayoutIssue } from './directory-layout-error.ts'
type Segment = string | RegExp
type Rule = {
  path: string
  pattern: Segment[]
  owner: string | null
  ownerId?: string
  children: Rule[]
  strictFiles?: boolean
  forbiddenChildren?: string[]
  requiredChildren?: string[]
  packageName?: string
}
type FileRule = { pattern: Segment[]; kind: 'file' | 'socket' }
type Layout = { rules: Rule[]; roots: Rule[]; files: FileRule[] }
type LayoutDefinition = {
  directories?: string[]
  owned?: Record<string, string>
  checks?: Record<string, string>
  strictFiles?: string[]
  files?: string[]
  sockets?: string[]
  forbiddenChildren?: Record<string, string[]>
  requiredChildren?: Record<string, string[]>
  include?: Record<string, string | string[]>
}
type GcRuleDefinition = { layout: string; kind: string; directory: string; retentionDays: number }
export type TemporaryGcRule = GcRuleDefinition & { parent: string; matches(path: string): boolean }
type LayoutContract = {
  schemaVersion: number
  repositories: typeof manifest.repositories
  splitWorkspace: typeof manifest.splitWorkspace
  segments: Record<string, string>
  layouts: Record<string, LayoutDefinition>
  standaloneRequired: string[]
  gc: {
    temporary: GcRuleDefinition[]
    stagingDirectories: Record<string, string>
    receiptDirectories: Record<string, string>
    runtimeBundleLink: { directory: string; name: string; target: string }
  }
}
type WorkspaceSeed = { seed?: string }

export const contract: LayoutContract = manifest
if (contract.schemaVersion !== 2) throw new Error('目录合同版本不受支持')

function segments(path: string) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || /[\\:\u0000-\u001f\u007f]/u.test(path)) {
    fail('invalid_path', String(path), '须使用相对于登记根的路径')
  }
  const parts = path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) fail('invalid_path', path, '路径分段不合法')
  return parts
}

function segmentPattern(name: string) {
  if (!Object.hasOwn(contract.segments, name)) throw new Error(`目录合同使用了未登记的参数 ${name}`)
  return new RegExp(`^(?:${contract.segments[name]})$`, 'u')
}

function pattern(path: string): Segment[] {
  return segments(path).map(part => {
    const name = /^<([^<>]+)>$/u.exec(part)?.[1]
    return name ? segmentPattern(name) : part
  })
}

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const matchesSegment = (rule: Segment, value: string) => typeof rule === 'string' ? rule === value : rule.test(value)
const matches = (rule: Segment[], parts: string[]) => rule.length === parts.length && rule.every((segment, index) => matchesSegment(segment, parts[index]))
const compareRules = (first: Rule, second: Rule) => second.pattern.filter(part => typeof part === 'string').length
  - first.pattern.filter(part => typeof part === 'string').length

const instancePattern = segmentPattern('instance-id')
const agentPattern = segmentPattern('agent-id')

const splitDataRoot = contract.splitWorkspace.data
const splitVersion = contract.splitWorkspace.version
const splitDataPath = (path: string) => path.startsWith(contract.repositories.data + '/')
  ? splitDataRoot + path.slice(contract.repositories.data.length) : path
const splitRepositories = { ...contract.repositories, data: splitDataRoot }
const sourceRepositories = { ...splitRepositories, ...contract.splitWorkspace.pluginRepositories }
const splitGc: LayoutContract['gc'] = {
  ...contract.gc,
  receiptDirectories: { ...contract.gc.receiptDirectories, workspace: splitDataPath(contract.gc.receiptDirectories.workspace) },
  stagingDirectories: { ...contract.gc.stagingDirectories, workspace: splitDataPath(contract.gc.stagingDirectories.workspace) },
  temporary: contract.gc.temporary.map(rule => ({ ...rule, directory: splitDataPath(rule.directory) })),
}

function developmentPluginSources(sources: any, version: number, installation?: { path: string; identity: InstalledWorkspaceIdentity }) {
  const platform = sources?.repositories?.platform_plugins, business = sources?.repositories?.business_plugins
  if (platform === undefined && business === undefined) return false
  if (version !== splitVersion || typeof platform?.url !== 'string' || !platform.url || typeof business?.url !== 'string' || !business.url) {
    fail('invalid_plugin_sources', '.hep/sources.json', '分离布局需要同时登记平台和业务插件仓来源')
  }
  if (!installation) return true
  verifyWorkspaceInstallation(installation.path, installation.identity)
  if (installation.identity.directoryLayoutVersion !== splitVersion) {
    fail('invalid_layout_version', installation.path, '七仓安装清单须声明分离目录合同版本')
  }
  return false
}

export function workspaceDirectoryLayout(root: string) {
  const sourcesPath = join(root, '.hep/sources.json')
  const installationPath = join(root, contract.repositories.program, '.hep/state/installation.json')
  const sources = stat(sourcesPath) ? readIdentity(sourcesPath) : undefined
  const installation = stat(installationPath) ? { path: installationPath, identity: readInstalledWorkspaceIdentity(installationPath) } : undefined
  const declared = sources?.directory_layout_version
  const installed = installation?.identity.directoryLayoutVersion
  const version = declared ?? installed ?? contract.schemaVersion
  if (![contract.schemaVersion, splitVersion].includes(version)
    || declared !== undefined && installed !== undefined && declared !== installed) {
    fail('invalid_layout_version', root, '工作区来源与安装清单的目录合同版本无效或不一致')
  }
  if (installation && version === splitVersion && !installation.identity.validSources) {
    verifyWorkspaceInstallation(installation.path, installation.identity)
  }
  const plugins = developmentPluginSources(sources, version, installation)
  const split = version === splitVersion
  const repositories = split ? splitRepositories : contract.repositories
  const optionalBusinessPlugin = !plugins && !!stat(businessPluginRepositoryPath(root)) && !!declaredBusinessPluginSource(join(root, repositories.data), root)
  const checked = optionalBusinessPlugin ? { ...repositories, businessPlugins: contract.splitWorkspace.pluginRepositories.businessPlugins } : repositories
  return { version, repositories: plugins ? sourceRepositories : checked, gc: split ? splitGc : contract.gc, plugins, optionalBusinessPlugin }
}

export function splitWorkspaceForData(dataRoot: string) {
  const data = resolve(dataRoot)
  const root = dirname(data)
  if (basename(data) !== splitDataRoot || workspaceDirectoryLayout(root).version !== splitVersion) return
  return { root, data, manager: join(root, contract.splitWorkspace.manager), business: join(root, splitRepositories.business) }
}

function addPluginDirectories(add: (path: string) => Rule) {
  for (const node of pluginCatalog.nodes) {
    const packageName = node.package
    const packageDirectory = (pluginCatalog.packages as Record<string, string>)[packageName]
    if (!/^packages\/(?:host|provider|client|runtime)\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(packageDirectory)) {
      throw new Error(`正式插件的包目录不合法：${node.id}`)
    }
    const rule = add(`${contract.repositories.program}/${packageDirectory}`)
    if (rule.owner) throw new Error(`正式插件的包目录重复：${packageDirectory}`)
    rule.owner = `插件 ${node.id}`
    rule.packageName = packageName
  }
}

function compile(name: string, includes: [string, string][], gc = contract.gc): Layout {
  const declared = new Map<string, Rule>()
  const files: FileRule[] = []
  function add(path: string) {
    const parts = segments(path)
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join('/')
      if (!declared.has(prefix)) {
        declared.set(prefix, { path: prefix, pattern: pattern(prefix), owner: null, children: [] })
      }
    }
    return declared.get(path)!
  }
  function include(prefix: string, name: string, ancestors: string[] = []) {
    const layout = contract.layouts[name]
    if (!layout || ancestors.includes(name)) throw new Error(`目录合同的布局引用不合法：${name}`)
    if (prefix) add(prefix)
    const pathAt = (path: string) => path === '.' ? prefix : [prefix, path].filter(Boolean).join('/')
    for (const path of layout.directories ?? []) add(pathAt(path))
    for (const [path, owner] of Object.entries(layout.owned ?? {})) {
      const rule = add(pathAt(path))
      rule.owner = owner
      rule.ownerId = layout.checks?.[path] ?? `${name}:${path}`
    }
    for (const path of layout.strictFiles ?? []) add(pathAt(path)).strictFiles = true
    for (const [kind, paths] of [['file', layout.files], ['socket', layout.sockets]] as const) {
      for (const path of paths ?? []) files.push({ pattern: pattern(pathAt(path)), kind })
    }
    for (const [path, names] of Object.entries(layout.forbiddenChildren ?? {})) add(pathAt(path)).forbiddenChildren = names
    for (const [path, names] of Object.entries(layout.requiredChildren ?? {})) add(pathAt(path)).requiredChildren = names
    for (const [path, children] of Object.entries(layout.include ?? {})) {
      for (const child of [children].flat()) include(pathAt(path), child, [...ancestors, name])
    }
  }
  for (const [prefix, layout] of includes) include(prefix === '.' ? '' : prefix, layout)
  if (name === 'workspace') addPluginDirectories(add)
  const staging = gc.stagingDirectories[name]
  add(staging).strictFiles = true
  files.push({ pattern: pattern(`${staging}/<gc-stage-file>`), kind: 'file' })
  const marker = name === 'workspace' ? 'manager-workspace/.manager-workspace' : 'harness/harness.yaml'
  files.push({ pattern: pattern(marker), kind: 'file' })
  const rules = [...declared.values()].sort(compareRules)
  const roots = []
  for (const rule of rules) {
    const index = rule.path.lastIndexOf('/')
    if (index === -1) roots.push(rule)
    else declared.get(rule.path.slice(0, index))!.children.push(rule)
  }
  return { rules, roots, files }
}

function workspaceRules(repositories: LayoutContract['repositories'], gc = contract.gc, plugins: string[] = []) {
  return compile('workspace', [
    ...Object.entries(repositories).map(([name, path]): [string, string] => [path, name]),
    ['manager-workspace', 'managerWorkspace'],
    ...plugins.map((path): [string, string] => [path, 'pluginSource']),
  ], gc)
}

const layouts = new Map<string, Layout>([
  ['workspace', workspaceRules(contract.repositories)],
  ['standalone', compile('standalone', [['.', 'standalone']])],
])
const splitWorkspaceRules = workspaceRules(splitRepositories, splitGc)
const pluginSourceRules = workspaceRules(splitRepositories, splitGc, Object.values(contract.splitWorkspace.pluginRepositories))
const optionalPluginSources = [contract.splitWorkspace.pluginRepositories.businessPlugins]
const optionalBusinessPluginRules = workspaceRules(contract.repositories, contract.gc, optionalPluginSources)
const splitOptionalBusinessPluginRules = workspaceRules(splitRepositories, splitGc, optionalPluginSources)

function getLayout(name: string, root?: string) {
  if (name === 'workspace' && root) {
    const selected = workspaceDirectoryLayout(root)
    if (selected.plugins) return pluginSourceRules
    if (selected.optionalBusinessPlugin) return selected.version === splitVersion ? splitOptionalBusinessPluginRules : optionalBusinessPluginRules
    if (selected.version === splitVersion) return splitWorkspaceRules
  }
  const layout = layouts.get(name)
  if (!layout) fail('invalid_layout', name, '未登记的目录布局')
  return layout
}

const findRule = (layout: Layout, parts: string[]) => layout.rules.find(rule => matches(rule.pattern, parts))
const findFile = (layout: Layout, parts: string[]) => layout.files.find(rule => matches(rule.pattern, parts))

/** 仅匹配显式登记的目录，用于核对边界和目录树。 */
export function isDeclaredDirectory(relativePath: string, name = 'workspace', root?: string) {
  return Boolean(findRule(getLayout(name, root), segments(relativePath)))
}

/** 所属组件可管理自己的子目录。登记的保留子树遵守各自的规则。 */
export function isCoveredByLayout(relativePath: string, name = 'workspace', root?: string) {
  const layout = getLayout(name, root)
  const parts = segments(relativePath)
  for (let length = parts.length; length > 0; length--) {
    const rule = findRule(layout, parts.slice(0, length))
    if (!rule) continue
    return length === parts.length || Boolean(rule.owner && !rule.forbiddenChildren?.includes(parts[length]))
  }
  return false
}

function realRoot(root: string) {
  const path = resolve(root)
  if (!stat(path)?.isDirectory() || realpathSync(path) !== path) {
    fail('invalid_root', path, '布局根须为已存在的实体目录')
  }
  return path
}

function checkDirectory(path: string) {
  const info = stat(path)
  if (info && (!info.isDirectory() || realpathSync(path) !== path)) {
    fail('invalid_directory', path, '登记目录须为实体目录')
  }
  return info
}

function checkFile(path: string, kind: FileRule['kind'] = 'file') {
  const info = stat(path)
  if (kind === 'socket') {
    if (info && !info.isSocket()) fail('invalid_socket', path, '须为登记的本机套接字')
  } else if (!info?.isFile() || realpathSync(path) !== path) fail('invalid_file', path, '须为已就位的普通文件')
  return path
}

function readIdentity(path: string) {
  try { return JSON.parse(readFileSync(checkFile(path), 'utf8')) }
  catch (error) { fail('invalid_manifest', path, `无法核对安装清单 ${(error as Error).message}`) }
}

export const managerControlGitKey = 'HEP_MANAGER_CONTROL_GIT_DIRECTORY'

function verifyGitRoots(base: string, maskedControl?: string, pending?: ReadonlySet<string>) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const identities = new Set(maskedControl ? [maskedControl] : [])
  let control = maskedControl
  for (const [name, path] of Object.entries(workspaceDirectoryLayout(base).repositories)) {
    if ((name === 'control' && maskedControl) || pending?.has(name)) continue
    const directory = join(base, path)
    const git = stat(join(directory, '.git'))
    if (!git?.isDirectory() && !git?.isFile()) fail('repository_identity', path, '缺少 Git 工作树身份')
    const result = spawnSync('git', [
      '-C', directory, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir',
    ], { env, encoding: 'utf8', timeout: 10_000 })
    const [root, common] = (result.stdout ?? '').trimEnd().split('\n')
    const identity = result.status === 0 && common && realpathSync(common)
    if (root !== directory || !identity || identities.has(identity)) {
      fail('repository_identity', path, '须使用独立的 Git 工作树')
    }
    identities.add(identity)
    if (name === 'control') control = identity
  }
  return control!
}

export function verifyManagerControlGit(root: string) {
  return verifyGitRoots(realRoot(root))
}

function maskedManagerControlGit(base: string, mounts?: MountEntry[]) {
  const control = process.env[managerControlGitKey]
  if (!control || !isAbsolute(control) || process.env.HARNESS_MANAGER_WORKSPACE_ROOT !== join(base, 'manager-workspace')
    || process.env.HARNESS_PROGRAM_ROOT !== join(base, contract.repositories.program)) return
  const masked = (mounts ?? readMountEntries()).some(entry => entry.path === base && entry.type === 'tmpfs' && entry.readOnly)
  if (masked) return control
}

export function managerControlGitMasked(root: string) {
  return Boolean(maskedManagerControlGit(resolve(root)))
}

const sha256 = /^[a-f0-9]{64}$/u

function readInstalledWorkspaceIdentity(path: string) {
  try { return readInstallationIdentity(path) }
  catch (error) { fail('invalid_manifest', path, `无法核对安装清单 ${(error as Error).message}`) }
}

function verifyWorkspaceInstallation(path: string, identity = readInstalledWorkspaceIdentity(path)) {
  if (!identity.validSources) {
    fail('invalid_manifest', path, '完整安装清单须声明随包仓库来源和对应的相对路径')
  }
}

function verifyStandaloneIdentity(base: string) {
  checkFile(join(base, 'harness/harness.yaml'))
  const manifestPath = join(base, 'manifest.json')
  const manifest = readIdentity(manifestPath)
  const source = manifest?.source
  if (manifest?.kind !== 'standalone-agent' || manifest.schemaVersion !== 3
      || !agentPattern.test(source?.agentId ?? '') || !['web', 'sdk'].includes(source.profile)
      || !sha256.test(source.harnessSha256 ?? '')) fail('invalid_manifest', manifestPath, '须有匹配的独立 Agent 来源身份')
  if (!checkDirectory(join(base, 'harness/dsh-home'))) fail('required_directory_missing', 'harness/dsh-home', '缺少实例 HOME')
  return base
}

function requireWorkspaceIdentity(base: string, bootstrap = false) {
  const { repositories, version } = workspaceDirectoryLayout(base)
  const otherData = version === splitVersion ? contract.repositories.data : splitDataRoot
  if (stat(join(base, otherData))) fail('unexpected_data_root', otherData, '同一工作区只允许当前合同登记的数据根')
  const pending = new Set<string>()
  for (const [role, path] of Object.entries(repositories)) {
    const directory = join(base, path)
    const present = checkDirectory(directory)
    const acceptsEmpty = bootstrap && ['data', 'business', 'businessPlugins'].includes(role)
    if (acceptsEmpty && (!present || readdirSync(directory).length === 0)) pending.add(role)
    else if (!present) fail('required_directory_missing', path, '缺少仓库根')
  }
  checkFile(join(base, 'manager-workspace/.manager-workspace'))
  // 管理进程挂载前核对控制仓，挂载后继续核对子仓。
  if (bootstrap || stat(join(base, '.git'))) verifyGitRoots(base, undefined, pending)
  else {
    const installation = join(base, contract.repositories.program, '.hep/state/installation.json')
    const masked = stat(installation) ? undefined : maskedManagerControlGit(base)
    if (masked) verifyGitRoots(base, masked)
    else verifyWorkspaceInstallation(installation)
  }
  return { root: base, repositories, pending }
}

/** 检查根和来源身份，供迁移与普通目录操作复用。 */
export function requireLayoutIdentity(root: string, name = 'workspace') {
  const base = realRoot(root)
  getLayout(name)
  return name === 'standalone' ? verifyStandaloneIdentity(base) : requireWorkspaceIdentity(base).root
}

/** 首次引导只允许待导入的仓根为空，其余仓继续核对独立 Git 身份。 */
export const requireWorkspaceBootstrapSeed = (root: string) => requireWorkspaceIdentity(realRoot(root), true)

function requireRule(layout: Layout, parts: string[]) {
  const rule = findRule(layout, parts)
  if (!rule) {
    for (let length = parts.length - 1; length > 0; length--) {
      const parent = findRule(layout, parts.slice(0, length))
      if (!parent) continue
      if (parent.owner && !parent.forbiddenChildren?.includes(parts[length])) {
        fail('owned_subtree', parts.join('/'), `下级目录由${parent.owner}按其自身合同维护`)
      }
      break
    }
    fail('undeclared_directory', parts.join('/'), '目录未在合同登记')
  }
  return rule
}

function assertReady(base: string, layout: string) {
  if (layout === 'standalone') {
    for (const path of contract.standaloneRequired) {
      if (!checkDirectory(join(base, path))) fail('required_directory_missing', path, '缺少独立实例必需目录')
    }
  }
}

function checkRequiredChildren(base: string, rule: Rule, relativePath: string) {
  for (const child of rule.requiredChildren ?? []) {
    const path = `${relativePath}/${child}`
    if (!checkDirectory(join(base, path))) fail('required_directory_missing', path, '缺少实例必需目录')
  }
}

export function withPhysicalDirectory<T>(path: string, operation: (anchor: string) => T): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const anchor = `/proc/self/fd/${fd}`
    if (realpathSync(anchor) !== path) fail('directory_changed', path, '目录在访问前发生变化')
    return operation(anchor)
  } finally { closeSync(fd) }
}

function mkdirChecked(base: string, relativePath: string, layout: Layout) {
  const parts = segments(relativePath)
  requireRule(layout, parts)
  const temp = parts.indexOf('.tmp')
  if (temp !== -1) assertNoTempMount(base, join(base, ...parts.slice(0, temp + 1)), join(base, relativePath))
  let path = base
  for (let i = 0; i < parts.length; i++) {
    const prefix = parts.slice(0, i + 1)
    const rule = requireRule(layout, prefix)
    const parent = path
    path = join(path, parts[i])
    if (rule.requiredChildren) {
      if (!checkDirectory(path)) fail('instance_initialization_required', prefix.join('/'), '由实例初始化入口创建')
      checkRequiredChildren(base, rule, prefix.join('/'))
    }
    if (checkDirectory(path)) continue
    withPhysicalDirectory(parent, anchor => {
      try { mkdirSync(join(anchor, parts[i]), { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    })
    if (!checkDirectory(path)) fail('directory_changed', path, '创建后目录发生变化')
  }
  return path
}

/** 普通创建入口只在已核验的归属边界内创建登记目录。 */
export function ensureDirectory(root: string, relativePath: string, name = 'workspace') {
  return ensureDirectories(root, [relativePath], name)[0]
}

export function ensureDirectories(root: string, relativePaths: string[], name = 'workspace') {
  const base = requireLayoutIdentity(root, name)
  assertReady(base, name)
  const layout = getLayout(name, base)
  return relativePaths.map(relativePath => mkdirChecked(base, relativePath, layout))
}

/** 校验已有受管路径。可选目录不存在时返回 undefined。 */
export function directoryAt(root: string, relativePath: string, name = 'workspace') {
  const base = realRoot(root)
  const layout = getLayout(name, base)
  const parts = segments(relativePath)
  requireRule(layout, parts)
  let path = base
  for (const part of parts) {
    path = join(path, part)
    if (!checkDirectory(path)) return undefined
  }
  return path
}

function inspectDirectoryEntry(base: string, path: string, relativePath: string, layout: string) {
  try {
    if (checkDirectory(path)) return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || stat(path)) throw error
  }
  // 暂存租约可能在列目录之后完成并回收。仅目录合同登记的 GC 目标允许在扫描期间消失。
  if (gcRule(base, relativePath, layout)) return false
  fail('directory_changed', relativePath, '目录在检查时发生变化')
}

function isHistoricalRegistryDirectory(root: string, parent: string, name: string, child: string) {
  if (name !== 'workspace' || child !== dirname(retiredAgentRegistryPath)) return false
  const roots = workspaceDirectoryLayout(root).repositories
  return parent === join(root, roots.data) && installedHistoricalAgentRegistry(join(root, roots.program), parent)
}

export function inspectLayout(root: string, name = 'workspace') {
  const issues: LayoutIssue[] = []
  const delegated: { path: string; owner: string; ownerId: string; status: 'not_checked' }[] = []
  const base = resolve(root)
  let mountPoints: string[] | undefined
  let layout: Layout
  function collect(action: () => void) {
    try { action() }
    catch (error) {
      if (error instanceof DirectoryLayoutError) issues.push(...error.issues)
      else {
        const cause = error as NodeJS.ErrnoException
        issues.push({ code: 'inspection_failed', path: cause.path ?? base, message: cause.message })
      }
    }
  }
  function walk(parts: string[], parent: string, ownerRule?: Rule) {
    if (ownerRule?.owner && ownerRule.owner !== 'Git') {
      delegated.push({ path: parts.join('/'), owner: ownerRule.owner, ownerId: ownerRule.ownerId ?? ownerRule.path, status: 'not_checked' })
      if (!ownerRule.children.length && !ownerRule.forbiddenChildren?.length) return
    }
    if (ownerRule?.owner === 'Git') return
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const child = [...parts, entry.name]
      const relativePath = child.join('/')
      const directoryRule = findRule(layout, child)
      const fileRule = findFile(layout, child)
      if (ownerRule?.forbiddenChildren?.includes(entry.name)) {
        collect(() => fail('forbidden_path', relativePath, '该位置禁止出现此路径'))
        continue
      }
      if (ownerRule?.owner && !directoryRule && !fileRule) continue
      if (entry.isFile() && !directoryRule && !ownerRule?.strictFiles && !fileRule) continue
      if (entry.name === '.git' && entry.isFile() && directoryRule?.owner === 'Git') continue
      collect(() => {
        const path = join(parent, entry.name)
        if (!directoryRule && entry.isDirectory() && isHistoricalRegistryDirectory(base, parent, name, entry.name)) return
        if (fileRule && (entry.isFile() || !directoryRule)) return checkFile(path, fileRule.kind)
        if (!entry.isDirectory()) fail('invalid_directory_entry', relativePath, '登记目录须为实体目录，受管文件须在指定位置')
        if (!directoryRule) fail('undeclared_directory', relativePath, '目录未在合同登记')
        if (!inspectDirectoryEntry(base, path, relativePath, name)) return
        if (entry.name === '.tmp') {
          mountPoints ??= temporaryMountEntries(base).map(({ path }) => path)
          const mounted = mountPoints.find(mount => within(mount, path))
          if (mounted) fail('temporary_mount', mounted, '暂存目录及内部路径禁止额外挂载')
        }
        if (directoryRule.packageName) {
          const manifest = readIdentity(join(path, 'package.json'))
          if (manifest?.name !== directoryRule.packageName) {
            fail('plugin_package_identity', relativePath, 'package.json 的包身份须匹配插件登记')
          }
        }
        collect(() => checkRequiredChildren(base, directoryRule, relativePath))
        walk(child, path, directoryRule)
      })
    }
  }
  collect(() => {
    realRoot(base)
    layout = getLayout(name, base)
    collect(() => requireLayoutIdentity(base, name))
    if (name === 'workspace') {
      for (const path of Object.values(workspaceDirectoryLayout(base).repositories)) {
        collect(() => {
          if (!checkDirectory(join(base, path))) fail('required_directory_missing', path, '缺少仓库根')
        })
      }
    } else collect(() => assertReady(base, name))
    walk([], base)
  })
  const unique = [...new Map(issues.map(issue => [`${issue.code}:${issue.path}`, issue])).values()]
  return { ok: unique.length === 0, layout: name, root: base, issues: unique, delegated }
}

export function requireLayout(root: string, name = 'workspace') {
  const result = inspectLayout(root, name)
  if (!result.ok) throw new DirectoryLayoutError(result.issues)
  return result.root
}

export function requirePlatformLayout(programRoot: string, dataRoot: string, managerHome?: string) {
  const root = dirname(resolve(programRoot))
  const { repositories } = workspaceDirectoryLayout(root)
  if (resolve(programRoot) !== join(root, contract.repositories.program)
    || resolve(dataRoot) !== join(root, repositories.data)
    || managerHome !== undefined && resolve(managerHome) !== join(root, contract.repositories.managerHome)) {
    fail('workspace_root_mismatch', root, '程序、数据及管理 HOME 须归属于同一工作区')
  }
  return requireLayoutIdentity(root)
}

function compileGcRules(gc: LayoutContract['gc'], workspace: Layout) {
  return gc.temporary.map(rule => {
    const parts = pattern(rule.directory)
    const parent = dirname(rule.directory)
    const layout = rule.layout === 'workspace' ? workspace : getLayout(rule.layout)
    const registered = layout.rules.some(entry => entry.owner && entry.path === rule.directory)
    if (!parts.includes('.tmp') || !registered || !Number.isSafeInteger(rule.retentionDays) || rule.retentionDays <= 0) {
      throw new Error(`GC 规则须为已登记的暂存目录且有有效保留期限：${rule.directory}`)
    }
    return { ...rule, parent, matches: (path: string) => matches(parts, segments(path)) }
  })
}

const temporaryGcRules = compileGcRules(contract.gc, getLayout('workspace'))
const splitTemporaryGcRules = compileGcRules(splitGc, splitWorkspaceRules)

export function temporaryGcRulesFor(root: string, name: string) {
  const rules = name === 'workspace' && workspaceDirectoryLayout(root).version === splitVersion ? splitTemporaryGcRules : temporaryGcRules
  return rules.filter(rule => rule.layout === name)
}

/** GC 只展开合同登记的父目录。固定节点无需列举同级内容。 */
export function gcCandidateParents(root: string, rule: TemporaryGcRule) {
  const base = realRoot(root)
  if (!temporaryGcRulesFor(base, rule.layout).includes(rule)) throw new Error('未登记的 GC 规则')
  function walk(directory: string, parts: Segment[]): string[] {
    if (!parts.length) return [directory]
    const [component, ...rest] = parts
    const names = typeof component === 'string' ? [component] : readdirSync(directory).filter(name => component.test(name))
    return names.flatMap(name => {
      const child = join(directory, name)
      return checkDirectory(child) ? walk(child, rest) : []
    })
  }
  return walk(base, pattern(rule.parent))
}

function gcRule(base: string, relativePath: string, name: string) {
  return temporaryGcRulesFor(base, name).find(rule => rule.matches(relativePath))
}

export function gcDirectory(root: string, relativePath: string, name = 'workspace') {
  const rule = gcRule(root, relativePath, name)
  if (!rule) fail('undeclared_gc_target', relativePath, '目录不属于定期 GC 范围')
  return { path: directoryAt(root, relativePath, name), retentionDays: rule.retentionDays, kind: rule.kind }
}

function within(path: string, parent: string) {
  return path === parent || path.startsWith(parent + sep)
}

function temporaryMountEntries(base: string) {
  const mounts = readMountEntries()
  if (!maskedManagerControlGit(base, mounts)) return mounts
  const temporary = mounts.filter(({ path }) => path === join(base, '.tmp'))
  const workspace = mounts.filter(({ path }) => path === join(base, 'manager-workspace'))
  if (temporary.length !== 1 || workspace.length !== 1) return mounts
  const [bound] = temporary
  const [sibling] = workspace
  // 管理进程掩蔽外层 Git 时，控制仓暂存及管理工作区仍绑定同一检出的宿主目录。
  const expected = basename(sibling.root) === 'manager-workspace'
    && bound.device === sibling.device && bound.root === join(dirname(sibling.root), '.tmp')
  return expected ? mounts.filter(entry => entry !== bound) : mounts
}

function assertNoTempMount(base: string, tempRoot: string, target: string) {
  const mount = temporaryMountEntries(base).find(({ path }) => within(path, tempRoot) && within(target, path))
  if (mount) fail('temporary_mount', mount.path, '暂存目录及内部路径禁止额外挂载')
}

/** 由创建者接入，在注册任务或操作保护记录后交给写入工具。 */
export function allocateTemporaryDirectory(root: string, relativePath: string, name = 'workspace') {
  const base = resolve(root)
  if (!gcRule(base, relativePath, name)) fail('undeclared_temp_directory', relativePath, '须在登记的 .tmp 下分配临时目录')
  const parts = segments(relativePath)
  const parent = ensureDirectory(base, dirname(relativePath), name)
  const path = join(base, relativePath)
  assertNoTempMount(base, join(base, ...parts.slice(0, parts.indexOf('.tmp') + 1)), path)
  try {
    withPhysicalDirectory(parent, anchor => mkdirSync(join(anchor, basename(path)), { mode: 0o700 }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('temporary_directory_exists', relativePath, '本次分配须使用新的暂存标识')
    throw error
  }
  if (!checkDirectory(path)) fail('directory_changed', relativePath, '暂存目录在创建后发生变化')
  return path
}

/** 核对临时文件的实际父目录。写入者须在打开文件前调用。 */
export function assertTemporaryFile(root: string, relativePath: string, name = 'workspace') {
  const base = requireLayoutIdentity(root, name)
  assertReady(base, name)
  const parts = segments(relativePath)
  const rootEnd = parts.indexOf('.tmp') + 1
  const rules = temporaryGcRulesFor(base, name)
  const staging = (name === 'workspace' ? workspaceDirectoryLayout(base).gc : contract.gc).stagingDirectories[name]
  const isStageFile = dirname(relativePath) === staging && segmentPattern('gc-stage-file').test(basename(relativePath))
  const hasCandidate = parts.slice(1).some((_, index) => rules.some(rule => rule.matches(parts.slice(0, index + 1).join('/'))))
  const managedTaskFile = name === 'workspace' && parts.length >= 5
    && /^manager-workspace\/\.tmp\/[^/]+\/(tmp|out)\//u.test(relativePath)
    && segmentPattern('UUID').test(parts[2])
  if (!rootEnd || (!isStageFile && !hasCandidate && !managedTaskFile)) {
    fail('undeclared_temp_file', relativePath, '临时文件须位于所属范围登记的 .tmp 目录')
  }
  let parent = base
  for (const segment of parts.slice(0, -1)) {
    parent = join(parent, segment)
    if (!checkDirectory(parent)) fail('required_directory_missing', relativePath, '应先分配临时目录')
  }
  const target = join(base, relativePath)
  assertNoTempMount(base, join(base, ...parts.slice(0, rootEnd)), target)
  const current = stat(target)
  if (current && (!current.isFile() || current.nlink !== 1)) {
    fail('invalid_temp_file', relativePath, '临时文件须为普通文件且不得有额外硬链接')
  }
  return target
}

/** 在分配好的暂存范围内创建新工作区，首次导入可选种子。 */
export function initializeProjectSeed(directory: string, seed?: string) {
  if (stat(directory)) fail('project_workspace_exists', directory, '拒绝用种子覆盖已有工作区')
  realRoot(dirname(directory))
  if (seed === undefined) {
    mkdirSync(directory, { mode: 0o700 })
    return
  }
  const seedRoot = checkSeed(seed)
  if (within(directory, seedRoot)) fail('invalid_project_seed', seed, '种子与目标工作区不得重叠')
  // 暂存父目录由操作独占，原子发布前由启动器按运行身份设置目标卷权限。
  cpSync(seedRoot, directory, {
    recursive: true, force: false, errorOnExist: true,
    filter(source) {
      if (source === join(seedRoot, '.tmp')) fail('invalid_project_seed', source, '种子不得包含工作区保留的 .tmp')
      const info = stat(source)
      if (!info?.isDirectory() && !info?.isFile()) fail('invalid_project_seed', source, '种子只接受普通文件与实体目录')
      return true
    },
  })
  function makeWritable(path: string) {
    const info = stat(path)
    if (!info) fail('directory_changed', path, '种子内容在检查时发生变化')
    if (info.isDirectory()) {
      chmodSync(path, 0o700)
      for (const name of readdirSync(path)) makeWritable(join(path, name))
    } else chmodSync(path, 0o600 | (info.mode & 0o100))
  }
  makeWritable(directory)
}

function checkSeed(seed: string) {
  if (!isAbsolute(seed)) fail('invalid_project_seed', seed, '种子目录须使用绝对路径')
  const root = realRoot(seed)
  if (stat(join(root, '.tmp'))) fail('invalid_project_seed', seed, '种子不得包含工作区保留的 .tmp')
  return root
}

function withInitializationLock<T>(directory: string, build: (anchor: string) => T): T {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const lock = spawnSync('flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] })
    if (lock.status !== 0) fail('instance_init_locked', directory, lock.error?.message ?? '实例初始化目录正在使用')
    const anchor = `/proc/self/fd/${fd}`
    if (realpathSync(anchor) !== directory) fail('directory_changed', directory, '实例初始化目录发生变化')
    return build(anchor)
  } finally { closeSync(fd) }
}

function stageWorkspace(base: string, layout: Layout, stagingPath: string, target: string, targetAnchor: string, build: (source: string) => void) {
  const stagingParent = mkdirChecked(base, stagingPath, layout)
  if (!sameDirectoryMount(stagingParent, dirname(target))) {
    fail('staging_device_mismatch', target, '暂存目录和发布目录须处于同一文件系统')
  }
  const staging = withPhysicalDirectory(stagingParent, anchor => {
    const path = mkdtempSync(join(anchor, 'bootstrap-'))
    return join(stagingParent, basename(path))
  })
  const info = stat(staging)
  try {
    const source = join(staging, 'prepared')
    build(source)
    if (realpathSync(targetAnchor) !== dirname(target) || stat(target)) {
      fail('instance_init_changed', target, '实例目录在初始化期间发生变化')
    }
    renameSync(source, join(targetAnchor, basename(target)))
    rmdirSync(staging)
  } catch (error) {
    const current = stat(staging)
    if (current?.isDirectory() && info?.dev === current.dev && info?.ino === current.ino
        && realpathSync(staging) === staging) rmSync(staging, { recursive: true })
    throw error
  }
}

/** 原子发布新托管实例根。重启沿用已有文件，缺失的持久卷由恢复流程处理。 */
export function initInstanceWorkspace(root: string, instanceId: string, { seed }: WorkspaceSeed = {}) {
  if (!instancePattern.test(instanceId ?? '')) fail('invalid_instance_id', String(instanceId), '实例标识不合法')
  const base = requireLayoutIdentity(root)
  const layout = getLayout('workspace', base)
  const dataRootPath = workspaceDirectoryLayout(base).repositories.data
  const instanceParentPath = `${dataRootPath}/.hep/state/instances`
  const parent = ensureDirectory(base, instanceParentPath)
  const instanceRoot = join(parent, instanceId)
  const projectWorkspace = join(instanceRoot, 'project-workspace')
  const dshHome = join(instanceRoot, 'dsh-home')
  const relativeRoot = `${instanceParentPath}/${instanceId}`
  const rule = requireRule(layout, segments(relativeRoot))
  return withInitializationLock(parent, anchor => {
    if (checkDirectory(instanceRoot)) {
      checkRequiredChildren(base, rule, relativeRoot)
      return { created: false, instanceRoot, projectWorkspace, dshHome }
    }
    if (seed !== undefined) checkSeed(seed)
    stageWorkspace(base, layout, `${dataRootPath}/.tmp/work`, instanceRoot, anchor, source => {
      mkdirSync(source, { mode: 0o700 })
      mkdirSync(join(source, 'dsh-home'), { mode: 0o700 })
      initializeProjectSeed(join(source, 'project-workspace'), seed)
    })
    return { created: true, instanceRoot, projectWorkspace, dshHome }
  })
}

/** 独立安装工作区只在首次安装时从可选种子建立。旧布局由迁移入口处理。 */
export function initStandaloneWorkspace(root: string, { seed }: WorkspaceSeed = {}) {
  const base = requireLayoutIdentity(root, 'standalone')
  const layout = getLayout('standalone')
  const state = join(base, 'state')
  if (!checkDirectory(state)) fail('required_directory_missing', 'state', '缺少独立实例部署状态目录')
  const projectWorkspace = join(base, 'project-workspace')
  return withInitializationLock(state, () => {
    if (stat(join(state, 'project-workspace'))) {
      fail('standalone_workspace_migration_required', 'state/project-workspace', '发现旧工作区，须先核对并迁移')
    }
    if (checkDirectory(projectWorkspace)) return { created: false, projectWorkspace }
    if (seed !== undefined) checkSeed(seed)
    withPhysicalDirectory(base, anchor => {
      stageWorkspace(base, layout, 'state/.tmp/work', projectWorkspace, anchor, source => {
        initializeProjectSeed(source, seed)
      })
    })
    return { created: true, projectWorkspace }
  })
}

function main() {
  const { values } = parseArgs({ options: {
    root: { type: 'string' }, layout: { type: 'string', default: 'workspace' },
    mkdir: { type: 'string' }, 'allocate-tmp': { type: 'string' }, 'check-temp-file': { type: 'string' },
    'init-instance': { type: 'string' }, 'init-project-workspace': { type: 'boolean' }, seed: { type: 'string' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('用法：node packages/host/hep-context/contracts/directory-layout.ts --root <目录> [--layout workspace|standalone] [--mkdir <目录> | --allocate-tmp <目录> | --check-temp-file <文件> | --init-instance <实例 ID> | --init-project-workspace] [--seed <绝对目录>]')
    return
  }
  if (!values.root) throw new Error('须显式指定 --root')
  const commands = ['mkdir', 'allocate-tmp', 'check-temp-file', 'init-instance', 'init-project-workspace'].filter(key => Object.hasOwn(values, key))
  const command = commands[0]
  if (commands.length > 1 || (values.seed !== undefined && !['init-instance', 'init-project-workspace'].includes(command))
      || (command === 'init-instance' && values.layout !== 'workspace')
      || (command === 'init-project-workspace' && values.layout !== 'standalone')) throw new Error('目录操作参数冲突')
  let result
  switch (command) {
    case 'mkdir':
      result = { ok: true, directory: ensureDirectory(values.root, values.mkdir!, values.layout) }
      break
    case 'allocate-tmp':
      result = { ok: true, directory: allocateTemporaryDirectory(values.root, values['allocate-tmp']!, values.layout) }
      break
    case 'check-temp-file':
      result = { ok: true, file: assertTemporaryFile(values.root, values['check-temp-file']!, values.layout) }
      break
    case 'init-instance':
      result = { ok: true, ...initInstanceWorkspace(values.root, values['init-instance']!, { seed: values.seed }) }
      break
    case 'init-project-workspace':
      result = { ok: true, ...initStandaloneWorkspace(values.root, { seed: values.seed }) }
      break
    default:
      result = inspectLayout(values.root, values.layout)
  }
  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) process.exitCode = 1
}

const entryPath = fileURLToPath(import.meta.url)
// 打包后的运行器与被打包模块共享 import.meta.url。仅源文件可作为此命令的入口。
if (import.meta.main && basename(entryPath) === 'directory-layout.ts') {
  try { main() }
  catch (error) {
    console.error(JSON.stringify({ ok: false, issues: error instanceof DirectoryLayoutError ? error.issues : [{ message: (error as Error).message }] }, null, 2))
    process.exitCode = 1
  }
}
