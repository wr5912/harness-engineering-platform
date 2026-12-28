import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, appendFileSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { resolveWorkspaceExtensionEntry, workspaceExtensionPaths, type WorkspaceExtension } from '../extensions/entries.mts'
import { createWorkspaceOperation, defaultUserDataRoot, expandUserPath, sameDirectoryMount, userHome, workspaceLocalPath, workspaceLocalRelativePath, workspaceLocator, workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'
import { requireLayout, requirePlatformLayout, withPhysicalDirectory } from '../../../host/hep-context/contracts/directory-layout.ts'
import { writePlatformServiceRecord } from '../../../host/hep-context/contracts/platform-entry.ts'
import { allocatePublicationScratch, ensurePublicationParent, writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { newPlatformAccountFile, readPlatformAccountFile } from '../../../host/hep-context/contracts/platform-account-store.ts'
import { defaultBusinessAccess } from '../../../host/hep-business-control/contracts/configuration.ts'
import { businessRepositoryReceipt, prepareBusinessCheckout, previewBusinessRepository, publishBusinessCheckouts,
  type BusinessRepositoryPlan, type BusinessRepositoryRequest, type PreparedBusinessCheckout } from '../../../host/hep-assets/contracts/business-repository.ts'
import { businessPluginRepositoryId } from '../../../host/hep-context/contracts/business-plugin-source.ts'
import { verifyBusinessCheckout } from './business-repository.ts'
import { prepareSourceBootstrapServicePath, sourceBootstrapSeed } from './source-layout.mts'
import type { PlatformServiceState } from '../platform-service-state.mts'

const execute = promisify(execFile)
export type Check = { id: string; label: string; status: 'ok' | 'missing' | 'invalid'; detail: string }
export type SetupRequest = { action: 'existing' | 'clone' | 'new'; root: string; repositoryUrl?: string; previewRevision?: string;
  account?: { username: string; password: string }; businessRepository?: BusinessRepositoryRequest | null;
  businessPluginRepository?: BusinessRepositoryRequest | null }

export function bootstrapRepositoryDefaults(): Pick<SetupRequest, 'repositoryUrl' | 'businessRepository' | 'businessPluginRepository'> {
  const directory = dirname(workspaceLocator())
  const path = join(directory, 'bootstrap.repositories.json')
  if (!lstatSync(path, { throwIfNoEntry: false })) return {}
  readable(path, directory)
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['repositoryUrl', 'businessRepository', 'businessPluginRepository'].includes(key))
    || value.repositoryUrl !== undefined && typeof value.repositoryUrl !== 'string') {
    throw new Error('首次初始化的 Git 仓库配置无效')
  }
  function checkout(input: unknown) {
    if (input === undefined || input === null) return
    if (typeof input !== 'object') throw new Error('首次初始化的业务 Git 仓库配置无效')
    const { url, baseBranch, credentialRef } = input as Partial<BusinessRepositoryRequest>
    if (typeof url !== 'string' || baseBranch !== undefined && typeof baseBranch !== 'string'
      || credentialRef !== undefined && typeof credentialRef !== 'string') throw new Error('请核对首次初始化的仓库地址和凭据引用')
    return { url, baseBranch: baseBranch ?? 'main', credentialRef }
  }
  return { repositoryUrl: value.repositoryUrl, businessRepository: checkout(value.businessRepository),
    businessPluginRepository: checkout(value.businessPluginRepository) }
}
function configurations(root: string): Record<string, { label: string; value: () => unknown; valid: (value: any) => boolean }> { return {
  'workspace.json': { label: '工作区身份', value: () => ({ schemaVersion: 1, id: `workspace-${randomUUID()}`, legacyRoots: [], extensions: [] }), valid: v => v?.schemaVersion === 1 && typeof v.id === 'string' && /^workspace-[a-zA-Z0-9-]+$/.test(v.id) && Array.isArray(v.legacyRoots ?? []) && (v.legacyRoots ?? []).every((p: unknown) => typeof p === 'string' && isAbsolute(p)) },
  'config/sites.json': { label: '站点配置', value: () => ({ assistant: '/assistant/', platform: '/hep/' }), valid: v => ['assistant', 'platform'].every(k => typeof v?.[k] === 'string' && /^\/[a-z][a-z0-9-]*\/$/.test(v[k])) },
  [existsSync(join(root, 'config/mcp-compositions.json')) && !existsSync(join(root, 'mcp/compositions.json')) ? 'config/mcp-compositions.json' : 'mcp/compositions.json']: { label: '组合目录', value: () => ({ schema_version: '2.0', compositions: [] }), valid: v => ['1.0', '2.0'].includes(v?.schema_version) && Array.isArray(v.compositions) },
} }
const accountFile = workspaceLocalRelativePath('credentials', 'admin.json')
const mcpManagerFile = 'mcp/manager.json'

function checkAccount(path: string, root: string) {
  readable(path, root)
  return readPlatformAccountFile(root)
}

function inspectAccountStatus(root: string): Check['status'] {
  const path = join(root, accountFile)
  if (!existsSync(path)) return 'missing'
  try { checkAccount(path, root); return 'ok' } catch { return 'invalid' }
}

function inspectConfigurations(root: string): Check[] {
  return Object.entries(configurations(root)).map(([relative, spec]) => {
    const path = join(root, relative)
    let status: Check['status'] = 'missing'
    if (existsSync(path)) {
      try {
        readable(path, root)
        status = spec.valid(JSON.parse(readFileSync(path, 'utf8'))) ? 'ok' : 'invalid'
      } catch { status = 'invalid' }
    }
    return { id: relative, label: spec.label, status, detail: status === 'invalid' ? `${relative} 无效；保留原文件，请先修复` : relative }
  })
}

export function selectedRoot(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请填写数据工作区目录')
  const path = expandUserPath(value)
  if (!isAbsolute(path)) throw new Error('数据工作区必须是绝对路径或 ~/ 路径')
  return resolve(path)
}

function readable(path: string, root: string) {
  for (let current = path; current !== dirname(root); current = dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error('初始化文件路径不能通过符号链接指向其他位置')
    if (current === root) break
  }
}

async function git(args: string[], cwd?: string) {
  return execute('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }, timeout: 120_000, maxBuffer: 1024 * 1024 })
}

function inspectExtensions(root: string): { check: Check; extensions: WorkspaceExtension[] } {
  const identity = { id: 'extensions', label: '声明的工作区扩展' }
  try {
    const declared: WorkspaceExtension[] = JSON.parse(readFileSync(join(root, 'workspace.json'), 'utf8')).extensions ?? []
    workspaceExtensionPaths(process.env.HARNESS_PROGRAM_ROOT, root, declared)
    const extensions = declared.map(({ id, path, entry }) => ({ id, path, ...(entry === undefined ? {} : { entry }) }))
    return { check: { ...identity, status: 'ok', detail: '仅在明确执行初始化后构建装载已声明扩展' }, extensions }
  } catch {
    return { check: { ...identity, status: 'invalid', detail: '扩展声明或构建入口无效；请先修复' }, extensions: [] }
  }
}

async function inspectCommands(): Promise<Check[]> {
  const checks = ['dsh', 'pnpm'].map((command): Check => {
    const available = (process.env.PATH || '').split(':').some(directory => { try { accessSync(join(directory, command), constants.X_OK); return true } catch { return false } })
    return { id: command, label: `${command} 命令`, status: available ? 'ok' : 'missing', detail: available ? '可从 PATH 读取' : `请安装 ${command} 并加入启动器 PATH` }
  })
  let gitAvailable = true
  try { await git(['--version']) } catch { gitAvailable = false }
  checks.push({ id: 'git', label: 'Git 命令', status: gitAvailable ? 'ok' : 'missing', detail: gitAvailable ? '已安装' : '请先安装 Git 并加入 PATH' })
  return checks
}

export async function inspectWorkspace(rootValue: string) {
  const root = selectedRoot(rootValue)
  const checks = await inspectCommands()
  let repository = false
  if (existsSync(root) && checks.some(check => check.id === 'git' && check.status === 'ok')) {
    try { repository = resolve((await git(['rev-parse', '--show-toplevel'], root)).stdout.trim()) === root } catch { /* 非 Git 目录可在明确初始化操作中创建。 */ }
  }
  checks.push({ id: 'repository', label: '独立 Git 工作区', status: repository ? 'ok' : 'missing', detail: repository ? root : '目录尚未建立独立 Git 仓库' })
  checks.push(...inspectConfigurations(root))
  const accountStatus = inspectAccountStatus(root)
  checks.push({ id: 'account', label: '本地平台账号', status: accountStatus, detail: accountStatus === 'ok' ? '已配置，将复用现有账号' : accountStatus === 'invalid' ? '账号文件无效，请先修复；不会覆盖' : '首次初始化后由部署者在本机设置管理员密码' })
  const observed = checks.find(c => c.id === 'workspace.json')?.status === 'ok' ? inspectExtensions(root) : undefined
  if (observed) checks.push(observed.check)
  const normalUrl = checks.find(c => c.id === 'config/sites.json')?.status === 'ok'
    ? JSON.parse(readFileSync(join(root, 'config/sites.json'), 'utf8')).platform : '/hep/'
  return { root, checks, extensions: observed?.extensions ?? [], normalUrl, needsAccount: accountStatus === 'missing', ready: checks.every(c => c.status === 'ok') }
}

export function extensionDigest(root: string, extensions: WorkspaceExtension[]) {
  const digest = createHash('sha256').update(JSON.stringify(extensions))
  function visit(path: string, base: string, label: string) {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw new Error('扩展源码包含符号链接，请先核对并使用实体源码')
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) if (!['node_modules', '.git', '.local', '.hep', '.tmp', '__pycache__'].includes(name)) visit(join(path, name), base, label)
    } else if (stat.isFile()) digest.update(label).update(path.slice(base.length)).update('\0').update(readFileSync(path))
  }
  for (const extension of extensions) {
    const source = dirname(resolveWorkspaceExtensionEntry(process.env.HARNESS_PROGRAM_ROOT, root, extension))
    visit(source, source, `program/${extension.id}`)
    if (extension.path) {
      const input = join(root, extension.path)
      if (existsSync(input)) visit(input, root, 'data')
    }
  }
  return digest.digest('hex')
}

function repositoryUrl(value?: string) {
  const url = value?.trim() ?? ''
  if (!url) throw new Error('请选择数据 Git 仓库地址')
  if (isAbsolute(url)) return url
  if (/^[a-z][a-z0-9-]*@[a-zA-Z0-9.-]+:[a-zA-Z0-9_./-]+$/.test(url)) return url
  try {
    const parsed = new URL(url)
    if (['http:', 'https:', 'ssh:'].includes(parsed.protocol) && !parsed.password && !parsed.search && !parsed.hash && (!parsed.username || parsed.protocol === 'ssh:' && parsed.username === 'git')) return url
  } catch { /* 返回统一错误，不回显可能包含凭据的输入。 */ }
  throw new Error('仓库地址须为 SSH、无凭据的 HTTP(S) 地址或本地 Git 绝对目录；请通过已有 Git 认证访问私有仓库')
}

function missingIgnoreRules(root: string) {
  const file = join(root, '.gitignore')
  readable(file, root)
  const content = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const lines = content.split(/\r?\n/).map(line => line.trim())
  // 只补充本地运行状态规则，不按凭据文件名添加忽略规则。
  const lastException = lines.reduce((last, line, index) => line.startsWith('!') ? index : last, -1)
  const missing = ['/.tmp/', '/.hep/state/', '/.hep/cache/', '/.hep/toolchain/', '/.hep/evidence/', '/.hep/operations/',
    '/.hep/releases/', 'node_modules/'].filter(rule => lines.lastIndexOf(rule) < 0 || lines.lastIndexOf(rule) < lastException)
  return { content, missing }
}

function checkDataSelection(input: SetupRequest, root: string) {
  readable(root, root)
  if (existsSync(root) && !lstatSync(root).isDirectory()) throw new Error('目标路径不是目录')
  const populated = existsSync(root) && readdirSync(root).length > 0
  if (input.action !== 'existing') {
    if (populated) throw new Error('克隆或新建只能使用不存在或空的目录，不会覆盖已有内容')
    return input.action === 'clone' ? repositoryUrl(input.repositoryUrl) : undefined
  }
  if (!populated || !['workspace.json', 'config', 'agents'].some(path => existsSync(join(root, path)))) {
    throw new Error('请选择已有数据工作区；空目录请使用新建或克隆')
  }
}

function plannedWorkspaceChanges(action: SetupRequest['action'], state: Awaited<ReturnType<typeof inspectWorkspace>>,
  ignore: ReturnType<typeof missingIgnoreRules>, repositories: BusinessRepositoryPlan[]) {
  const { root } = state
  const plannedChanges = action === 'clone' ? ['克隆完整 Git 历史到临时目录，检查结构后移动到目标位置'] : []
  if (state.checks.find(c => c.id === 'repository')?.status !== 'ok' && action !== 'clone') plannedChanges.push('在目标数据目录执行 git init，不添加或提交已有文件')
  for (const c of state.checks) if (c.status === 'missing' && c.id in configurations(root)) plannedChanges.push(`仅在不存在时创建 ${c.id}`)
  if (action === 'new') plannedChanges.push(`创建 ${mcpManagerFile}`)
  if (ignore.missing.length) plannedChanges.push(`保留已有 .gitignore，追加必要忽略规则：${ignore.missing.join('、')}`)
  if (state.needsAccount) plannedChanges.push(`仅在不存在时创建本地账号文件 ${accountFile}（权限 0600）`)
  for (const repository of repositories) plannedChanges.push(repository.occupancy === 'existing'
    ? `核对并登记现有 ${repository.id} 工作树`
    : `暂存 ${repository.id}，核对提交和资产后迁入并登记`)
  plannedChanges.push('运行平台 prepare，构建并装载工作区明确声明的扩展，然后启动平台')
  return plannedChanges
}

type SourceSeed = NonNullable<ReturnType<typeof sourceBootstrapSeed>>

function requirePlannedSources(source: SourceSeed, action: SetupRequest['action'], repositories: BusinessRepositoryPlan[]) {
  const included = new Set<string>(repositories.map(repository => repository.id === businessPluginRepositoryId ? 'businessPlugins' : 'business'))
  if (action !== 'existing') included.add('data')
  const missing = [...source.pending].filter(role => !included.has(role))
  if (missing.length) {
    const paths = source.repositories as Record<string, string>
    throw new Error(`首次引导须选择缺少的仓库：${missing.map(role => paths[role]).join('、')}`)
  }
}

async function workspacePlan(input: SetupRequest, programRoot?: string) {
  if (!input || !['existing', 'clone', 'new'].includes(input.action)) throw new Error('请选择已有工作区、克隆仓库或新建工作区')
  if (input.account !== undefined) throw new Error('请通过本机命令初始化平台账号和密码')
  const selected = { ...bootstrapRepositoryDefaults(), ...input }
  const root = selectedRoot(selected.root)
  const source = programRoot ? sourceBootstrapSeed(programRoot, root) : undefined
  const state = await inspectWorkspace(root)
  const dataRepository = checkDataSelection(selected, root)
  const ignore = missingIgnoreRules(root)
  const business = selected.businessRepository ? await previewBusinessRepository(root, selected.businessRepository) : undefined
  const plugins = selected.businessPluginRepository
    ? await previewBusinessRepository(root, selected.businessPluginRepository, 'bootstrap', undefined, businessPluginRepositoryId) : undefined
  const repositories = [business, plugins].filter(repository => repository !== undefined)
  if (source) requirePlannedSources(source, input.action, repositories)
  const businessRepository = business && businessRepositoryReceipt(business)
  const businessPluginRepository = plugins && businessRepositoryReceipt(plugins)
  const plannedChanges = plannedWorkspaceChanges(input.action, state, ignore, repositories)
  const extensionsDigest = extensionDigest(root, state.extensions)
  const revision = createHash('sha256').update(JSON.stringify({ root, action: input.action, repositoryUrl: dataRepository,
    checks: state.checks, normalUrl: state.normalUrl, extensionsDigest, gitignore: ignore.content, repositories,
    pendingSources: source ? [...source.pending] : undefined,
    workspace: existsSync(join(root, 'workspace.json')) ? readFileSync(join(root, 'workspace.json'), 'utf8') : null })).digest('hex')
  const canApply = state.checks.every(c => c.status !== 'invalid') && state.checks.find(c => c.id === 'git')?.status === 'ok'
  return { repositories, dataRepository, preview: { ...state, action: input.action, plannedChanges, revision, extensionsDigest, canApply,
    businessRepository, businessPluginRepository } }
}

export async function previewWorkspace(input: SetupRequest, programRoot?: string) {
  return (await workspacePlan(input, programRoot)).preview
}

function writeMissing(root: string, relative: string, value: unknown) {
  const file = join(root, relative)
  readable(file, root)
  mkdirSync(dirname(file), { recursive: true })
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}

/** 浏览器引导、源码启动和离线安装共用首次账号。 */
export function initializeLocalAccount(root: string) {
  const file = join(root, accountFile)
  readable(file, root)
  if (existsSync(file)) {
    try { checkAccount(file, root) } catch { throw new Error('本地平台账号文件无效，请先修复；不会覆盖') }
    return
  }
  writeMissing(root, accountFile, newPlatformAccountFile())
}

async function publishWorkspace(root: string, working: string, repositories: PreparedBusinessCheckout[]) {
  if (working !== root && existsSync(root) && readdirSync(root).length) {
    throw new Error('目标目录在预览后已有内容，已停止克隆迁入')
  }
  if (!repositories.length) {
    if (working !== root) {
      ensurePublicationParent(root)
      renameSync(working, root)
    }
    return
  }
  ensurePublicationParent(root, repositories[0]!.plan.owner)
  await publishBusinessCheckouts(working, root, repositories, { activate: () => {
    if (working !== root) renameSync(working, root)
  } })
}

async function publishSourceWorkspace(program: string, root: string, working: string, repositories: PreparedBusinessCheckout[]) {
  const source = sourceBootstrapSeed(program, root)!
  const targets = new Set(Object.values(source.repositories).map(path => join(source.root, path)))
  const validate = () => requireLayout(requirePlatformLayout(program, root))
  function targetParent(target: string) {
    if (!targets.has(target)) throw new Error(`初始化目标未在工作区登记：${target}`)
    withPhysicalDirectory(dirname(target), parent => {
      if (!sameDirectoryMount(working, parent)) throw new Error('首次引导暂存与发布目录须位于同一挂载')
    })
  }
  function activate() {
    if (working === root) return
    targetParent(root)
    const previous = lstatSync(root, { throwIfNoEntry: false })
    if (previous && (!previous.isDirectory() || readdirSync(root).length)) throw new Error('目标目录在预览后已有内容，已停止克隆迁入')
    renameSync(working, root)
    try { validate() }
    catch (error) {
      renameSync(root, working)
      if (previous) mkdirSync(root, { mode: previous.mode & 0o777 })
      throw error
    }
  }
  if (repositories.length) {
    await publishBusinessCheckouts(working, root, repositories, {
      activate, targetParent: plan => targetParent(plan.target), validatePublication: working === root ? validate : undefined,
    })
  } else if (working === root) validate()
  else activate()
}

function workspaceScratchOwner(owner: string) {
  let directory = owner
  while (!lstatSync(directory, { throwIfNoEntry: false })) directory = dirname(directory)
  return directory
}

async function cloneDataWorkspace(url: string, target: string) {
  try { await git(['clone', '--', url, target]) }
  catch { throw new Error('克隆失败；请检查仓库地址、网络与本机 Git 认证，原目标未改动') }
  const cloned = await inspectWorkspace(target)
  if (cloned.checks.find(c => c.id === 'repository')?.status !== 'ok' || cloned.checks.some(c => c.status === 'invalid')) {
    throw new Error('克隆内容不符合工作区结构；原目标未改动')
  }
}

async function initializeDataFiles(root: string, action: SetupRequest['action'], hasRepository: boolean) {
  if (action !== 'clone') {
    mkdirSync(root, { recursive: true })
    if (!hasRepository) await git(['init', '--', root])
  }
  for (const [relative, spec] of Object.entries(configurations(root))) writeMissing(root, relative, spec.value())
  writeMissing(root, 'config/business-access.json', defaultBusinessAccess())
  if (action === 'new') writeMissing(root, mcpManagerFile, {
    schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' },
  })
  const ignore = missingIgnoreRules(root)
  if (ignore.missing.length) appendFileSync(join(root, '.gitignore'), `${ignore.content && !ignore.content.endsWith('\n') ? '\n' : ''}${ignore.missing.join('\n')}\n`)
  initializeLocalAccount(root)
  if (!(await inspectWorkspace(root)).ready) throw new Error('初始化后的工作区仍不完整，请修复后重试')
}

function workspacePublicationScratch(root: string, repositories: BusinessRepositoryPlan[], stageData: boolean,
  programRoot?: string, source?: SourceSeed) {
  if (!stageData && !repositories.length) return
  if (source && programRoot) return sourcePublicationScratch(programRoot, source.root)
  const owner = workspaceScratchOwner(repositories[0]?.owner ?? dirname(root))
  return allocatePublicationScratch(owner, { deferCollection: true })
}

async function prepareWorkspaceCheckouts(working: string, repositories: BusinessRepositoryPlan[], staging?: string, dataRepository?: string) {
  const selected: PreparedBusinessCheckout[] = []
  if (staging) {
    for (const plan of repositories) {
      const checkout = await prepareBusinessCheckout(plan, join(staging, plan.id))
      selected.push({ plan, checkout })
    }
  }
  if (dataRepository) await cloneDataWorkspace(dataRepository, working)
  const business = selected.find(item => item.plan.id === 'business-agents')
  if (business) await verifyBusinessCheckout(working, business.checkout)
  return selected
}

export async function initializeWorkspace(input: SetupRequest, confirmedRevision?: string, programRoot?: string, service?: PlatformServiceState) {
  const { preview: plan, repositories, dataRepository } = await workspacePlan(input, programRoot)
  if (confirmedRevision !== undefined && confirmedRevision !== plan.revision) {
    throw new Error('初始化内容已变化，请重新预览后执行')
  }
  if (!plan.canApply) throw new Error('已有文件无效或 Git 不可用；请修复后重新预览')
  const { root } = plan
  const source = programRoot ? sourceBootstrapSeed(programRoot, root) : undefined
  const stageData = Boolean(dataRepository || (source || repositories.length) && input.action === 'new')
  const scratch = workspacePublicationScratch(root, repositories, stageData, programRoot, source)
  const working = stageData && scratch ? join(scratch.path, 'data') : root
  try {
    const selected = await prepareWorkspaceCheckouts(working, repositories, scratch?.path, dataRepository)
    await initializeDataFiles(working, input.action, plan.checks.some(c => c.id === 'repository' && c.status === 'ok'))
    if (source && service && working !== root) {
      writePlatformServiceRecord(working, workspaceLocalPath(working, 'platform-service', 'state.json'), { ...service, dataRoot: root })
    }
    if (source && programRoot) await publishSourceWorkspace(programRoot, root, working, selected)
    else await publishWorkspace(root, working, selected)
    return root
  } finally {
    scratch?.close()
  }
}

function sourcePublicationScratch(program: string, root: string) {
  const service = prepareSourceBootstrapServicePath(program)
  const directory = workspaceScratchDirectory(service, 'work')
  // 同一引导只执行一项发布。续作时回收上次中止留下的独占暂存。
  withPhysicalDirectory(directory, anchor => {
    for (const previous of readdirSync(anchor, { withFileTypes: true })) {
      if (previous.isDirectory() && /^operation-platform-publish-[A-Za-z0-9]{6}$/u.test(previous.name)) {
        rmSync(join(anchor, previous.name), { recursive: true })
      }
    }
  })
  const path = createWorkspaceOperation(service, 'platform-publish', root)
  return { path, close: () => rmSync(path, { recursive: true, force: true }) }
}

export function rememberWorkspace(root: string) {
  const file = workspaceLocator()
  if (!existsSync(file) && root === defaultUserDataRoot()) return
  mkdirSync(dirname(file), { recursive: true })
  writeMigrationFile(userHome(), file, JSON.stringify({ assetRoot: root }, null, 2) + '\n')
}
