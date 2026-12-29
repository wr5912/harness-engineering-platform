import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { contract, controlRootMountedReadOnly, splitWorkspaceForData } from '../../hep-context/contracts/directory-layout.ts'
import { allocatePublicationScratch, ensurePublicationParent, writeMigrationFile } from '../../hep-context/contracts/migration-file.ts'
import { withWorkspaceConfigLockSync } from '../../hep-context/contracts/config-lock.ts'
import { resolveWorkspaceLocation, sameDirectoryMount } from '../../hep-context/contracts/paths.ts'
import { taskFiles } from '../../hep-context/contracts/manager-task-files.ts'
import { sameRepositorySource } from '../../hep-context/contracts/repository-remotes.ts'
import { businessPluginRepositoryId, businessPluginRepositoryPath } from '../../hep-context/contracts/business-plugin-source.ts'
import { verifyBusinessPluginCheckout } from './business-plugin-checkout.ts'
import { repositoryCredentialReference, repositoryGitAuthentication, repositoryGitEnvironment } from './repository-credentials.ts'
export { repositoryGitEnvironment }

export type BusinessRepositoryRequest = { url: string; baseBranch: string; credentialRef?: string }
export type BusinessRepositoryConnection = { url: string; subject: string; credentialRef?: string }
export type BusinessRepositoryId = 'business-agents' | typeof businessPluginRepositoryId
type Checkout = { commit: string; tracking: string }

const execute = promisify(execFile)
const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const registry = 'config/repositories.json'
const sshAccount = /^[a-zA-Z_][a-zA-Z0-9_.-]*$/u

export function businessRepositoryUrl(value: unknown) {
  if (typeof value !== 'string') throw new Error('请填写业务 Git 仓库地址')
  const url = value.trim()
  if (/^[a-zA-Z_][a-zA-Z0-9_.-]*@[a-zA-Z0-9.-]+:[a-zA-Z0-9_./-]+$/u.test(url)) return url
  try {
    const parsed = new URL(url)
    if ((['http:', 'https:'].includes(parsed.protocol) && !parsed.username || parsed.protocol === 'ssh:' && sshAccount.test(parsed.username))
      && parsed.hostname && parsed.pathname.length > 1 && !parsed.password && !parsed.search && !parsed.hash
      && !/[\u0000-\u0020\u007f]/u.test(url)) return url
  } catch { /* 拒绝不受支持的传输和含凭据的输入。 */ }
  throw new Error('业务仓地址须使用不含凭据的 HTTPS、内网 HTTP 或 SSH')
}

async function git(args: string[], cwd?: string, failure = '无法核对业务 Git 仓库', connection?: BusinessRepositoryConnection, signal?: AbortSignal) {
  const { flags, env } = connection ? repositoryGitAuthentication(connection.url, connection.subject, connection.credentialRef)
    : { flags: [], env: { ...repositoryGitEnvironment(), GIT_TERMINAL_PROMPT: '0' } }
  try {
    return (await execute('git', [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'protocol.allow=never',
      ...(connection?.url.startsWith('http://') ? ['-c', 'protocol.http.allow=always'] : []),
      '-c', 'protocol.https.allow=always',
      '-c', 'protocol.ssh.allow=always',
      ...flags, ...args,
    ], {
      cwd: cwd ?? '/', env, signal,
      timeout: 120_000, maxBuffer: 1024 * 1024,
    })).stdout.trim()
  } catch { throw new Error(failure) }
}

async function branchName(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || /^[-@]/u.test(value.trim()) || value.trim() === 'HEAD') {
    throw new Error('请填写有效的业务 Git 分支名')
  }
  const branch = value.trim()
  await git(['check-ref-format', 'refs/heads/' + branch], undefined, '业务 Git 分支名无效')
  return branch
}

export function businessRepositoryLocation(data: string, id: BusinessRepositoryId = 'business-agents') {
  const split = splitWorkspaceForData(data)
  const owner = split?.root ?? resolve(data, '../..')
  if (!split && data !== join(owner, contract.repositories.data)) {
    throw new Error('业务仓接入要求数据目录符合 hep-lab 工作区布局')
  }
  const target = id === businessPluginRepositoryId ? businessPluginRepositoryPath(owner) : split?.business ?? join(owner, contract.repositories.business)
  if (resolveWorkspaceLocation(data) !== data || resolveWorkspaceLocation(target) !== target) {
    throw new Error('数据目录和业务仓目标须为实体目录')
  }
  return { owner, target }
}

function readRegistry(data: string) {
  const file = join(data, registry)
  if (resolveWorkspaceLocation(file) !== file) throw new Error('业务仓登记须保存在数据仓实体路径')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error('业务仓登记须为普通文件')
  const text = stat ? readFileSync(file, 'utf8') : null
  let value
  try { value = text === null ? { schemaVersion: 1, repositories: [] } : JSON.parse(text) }
  catch { throw new Error('仓库登记格式无效') }
  if (value?.schemaVersion !== 1 || !Array.isArray(value.repositories)) throw new Error('仓库登记格式无效')
  return { text, value }
}

function registryEntry(state: ReturnType<typeof readRegistry>, id: BusinessRepositoryId) {
  const entries = state.value.repositories.filter((item: { id?: string } | null) => item?.id === id)
  if (entries.length > 1) throw new Error('业务仓登记重复')
  return entries[0]
}

function currentRegistryEntry(state: ReturnType<typeof readRegistry>, id: BusinessRepositoryId, target: string, url: string, data: string) {
  const entry = registryEntry(state, id)
  if (entry && (typeof entry.url !== 'string' || !sameRepositorySource(businessRepositoryUrl(entry.url), url)
    || typeof entry.path !== 'string' || resolve(data, entry.path) !== target)) {
    throw new Error('已有业务仓登记的来源或目录与本次选择不同')
  }
  return entry
}

export async function readBusinessRemoteRevision(connection: BusinessRepositoryConnection, baseBranch: string, signal?: AbortSignal) {
  const ref = 'refs/heads/' + baseBranch
  const line = await git(['ls-remote', '--exit-code', '--refs', '--', connection.url, ref], undefined,
    '无法读取所选业务远端分支，请核对地址、分支和服务器 Git 凭据', connection, signal)
  const [commit, name, ...rest] = line.split(/\s+/u)
  if (!fullCommit.test(commit ?? '') || name !== ref || rest.length) throw new Error('所选业务远端分支没有唯一提交')
  return commit!
}

function targetState(path: string) {
  if (resolveWorkspaceLocation(path) !== path) throw new Error('业务仓目标须为实体目录')
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return 'missing'
  if (!stat.isDirectory()) throw new Error('业务仓目标已被其他文件占用')
  return readdirSync(path).length ? 'existing' : 'empty'
}

async function inspectCheckout(path: string, url: string, branch: string, baseBranch: string, baseCommit: string): Promise<Checkout> {
  const top = await git(['rev-parse', '--show-toplevel'], path, '业务仓目标已有其他内容，需使用独立 Git 工作树')
  if (realpathSync(top) !== path) throw new Error('业务仓目标须为独立 Git 工作树根')
  const origin = await git(['remote', 'get-url', 'origin'], path, '业务仓缺少可核对的 origin')
  if (!sameRepositorySource(businessRepositoryUrl(origin), url)) throw new Error('现有业务仓的 origin 与所选来源不同')
  const actualBranch = await git(['symbolic-ref', '--short', 'HEAD'], path, '现有业务仓应检出所选本地分支')
  if (branch !== actualBranch) throw new Error('现有业务仓的本地分支与本次选择不同')
  if (await git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], path)) {
    throw new Error('现有业务仓存在未提交的修改，请保留或提交变更后重新预览')
  }
  const commit = await git(['rev-parse', '--verify', 'HEAD^{commit}'], path)
  await git(['merge-base', '--is-ancestor', baseCommit, commit], path, '现有业务仓没有包含选定的远端基线提交')
  const tracking = await git(['for-each-ref', '--format=%(upstream:short)', 'refs/heads/' + branch], path)
  if (tracking !== 'origin/' + baseBranch && (branch === baseBranch || tracking !== 'origin/' + branch)) {
    throw new Error('请显式设置现有业务仓的 origin 上游，再接管此工作树')
  }
  return { commit, tracking }
}

function credentialChoice(value: unknown) {
  if (value === undefined || value === '') return
  if (typeof value !== 'string' || !repositoryCredentialReference.test(value.trim())) throw new Error('Git 凭据引用格式无效')
  return value.trim()
}

export async function previewBusinessRepository(data: string, input: BusinessRepositoryRequest, subject = 'bootstrap', signal?: AbortSignal,
  id: BusinessRepositoryId = 'business-agents') {
  const { owner, target } = businessRepositoryLocation(data, id)
  const url = businessRepositoryUrl(input?.url)
  const baseBranch = await branchName(input?.baseBranch)
  const credentialRef = credentialChoice(input.credentialRef)
  const state = readRegistry(data)
  currentRegistryEntry(state, id, target, url, data)
  const occupancy = targetState(target)
  const connection = { url, subject, credentialRef }
  const baseCommit = await readBusinessRemoteRevision(connection, baseBranch, signal)
  const checkout = occupancy === 'existing' ? await inspectCheckout(target, url, baseBranch, baseBranch, baseCommit)
    : { commit: baseCommit, tracking: 'origin/' + baseBranch }
  return { id, owner, target, url, baseBranch, branch: baseBranch, baseCommit, occupancy, checkout, originalRegistry: state.text, connection }
}

export type BusinessRepositoryPlan = Awaited<ReturnType<typeof previewBusinessRepository>>

export function businessRepositoryReceipt(plan: BusinessRepositoryPlan) {
  return {
    path: plan.target, url: plan.url, baseBranch: plan.baseBranch, baseCommit: plan.baseCommit,
    branch: plan.branch, commit: plan.checkout.commit, upstream: plan.checkout.tracking, credentialRef: plan.connection.credentialRef,
  }
}

export type BusinessRepositoryReceipt = ReturnType<typeof businessRepositoryReceipt>

export async function cloneBusinessRevision(connection: BusinessRepositoryConnection, branch: string, commit: string,
  staging: string, options: { bare?: boolean; signal?: AbortSignal } = {}) {
  await git(['clone', ...(options.bare ? ['--bare', '--no-tags', '--single-branch'] : []), '--branch', branch, '--', connection.url, staging], undefined,
    '无法克隆选定的业务远端分支，原目标目录未改动', connection, options.signal)
  const actual = await git(['rev-parse', '--verify', 'HEAD^{commit}'], staging)
  if (actual !== commit) throw new Error('业务远端分支在预览后变化，请重新预览')
}

export async function prepareBusinessCheckout(plan: BusinessRepositoryPlan, staging: string, signal?: AbortSignal) {
  await assertBusinessDestination(plan)
  signal?.throwIfAborted()
  const checkout = plan.occupancy === 'existing' ? plan.target : await stageBusinessCheckout(plan, staging, signal)
  if (plan.id === businessPluginRepositoryId) await verifyBusinessPluginRevision(checkout)
  return checkout
}

export async function verifyBusinessPluginRevision(checkout: string) {
  const tracked = await git(['ls-files', '-z'], checkout, '无法核对业务插件仓的已提交文件')
  verifyBusinessPluginCheckout(checkout, tracked.split('\0').filter(Boolean))
}

async function stageBusinessCheckout(plan: BusinessRepositoryPlan, staging: string, signal?: AbortSignal) {
  await cloneBusinessRevision(plan.connection, plan.baseBranch, plan.baseCommit, staging, { signal })
  await inspectCheckout(staging, plan.url, plan.branch, plan.baseBranch, plan.baseCommit)
  return staging
}

export function declaredBusinessRepositoryCredential(data: string, id: BusinessRepositoryId = 'business-agents') {
  const entry = registryEntry(readRegistry(data), id)
  if (entry?.credential_ref === undefined) return
  const credentialRef = credentialChoice(entry.credential_ref)
  if (!credentialRef) throw new Error('业务仓登记的 Git 凭据引用无效')
  return { url: businessRepositoryUrl(entry.url), credentialRef }
}

export function requireDeclaredBusinessRepository(data: string, id: BusinessRepositoryId) {
  const location = businessRepositoryLocation(data, id)
  const state = readRegistry(data)
  const url = businessRepositoryUrl(registryEntry(state, id)?.url)
  currentRegistryEntry(state, id, location.target, url, data)
  return { id, url, ...location }
}

function bindBusinessCheckout(state: ReturnType<typeof readRegistry>, destinationData: string, plan: BusinessRepositoryPlan) {
  const existing = currentRegistryEntry(state, plan.id, plan.target, plan.url, destinationData)
  const entry = existing ?? { id: plan.id }
  Object.assign(entry, {
    url: plan.url, path: relative(destinationData, plan.target), ref: plan.branch,
    base_ref: plan.baseBranch, base_commit: plan.baseCommit,
  })
  delete entry.commit
  if (plan.connection.credentialRef) entry.credential_ref = plan.connection.credentialRef
  else delete entry.credential_ref
  if (!existing) state.value.repositories.push(entry)
}

async function assertBusinessDestination(plan: BusinessRepositoryPlan) {
  if (targetState(plan.target) !== plan.occupancy) throw new Error('业务仓目标在准备期间变化，已停止接入')
  if (plan.occupancy !== 'existing') return
  const current = await inspectCheckout(plan.target, plan.url, plan.branch, plan.baseBranch, plan.baseCommit)
  if (current.commit !== plan.checkout.commit || current.tracking !== plan.checkout.tracking) throw new Error('现有业务仓在预览后变化')
}

function installBusinessTarget(plan: BusinessRepositoryPlan, checkout: string, finalize: () => void) {
  if (checkout === plan.target) return finalize()
  const before = lstatSync(plan.target, { throwIfNoEntry: false })
  renameSync(checkout, plan.target)
  try { finalize() }
  catch (error) {
    renameSync(plan.target, checkout)
    if (before) mkdirSync(plan.target, { mode: before.mode & 0o777 })
    throw error
  }
}

export type PreparedBusinessCheckout = { plan: BusinessRepositoryPlan; checkout: string }

/** 运行中接入的仓须在管理工作区所属挂载内暂存，核验完成后才原子就位。 */
export async function withBusinessCheckoutScratch<T>(dataRoot: string, target: string, use: (checkout: string) => Promise<T>) {
  const { owner } = businessRepositoryLocation(dataRoot)
  if (!controlRootMountedReadOnly(owner)) {
    const scratch = allocatePublicationScratch(owner, { deferCollection: true })
    try { return await use(join(scratch.path, 'checkout')) } finally { scratch.close() }
  }
  const task = taskFiles('open', { dataRoot })
  const checkout = join(task.tmp, 'checkout')
  let state = 'failed'
  try {
    if (!sameDirectoryMount(task.tmp, dirname(target))) throw new Error('业务仓与管理工作区暂存须使用同一挂载')
    const result = await use(checkout)
    state = 'completed'
    return result
  } finally {
    rmSync(checkout, { recursive: true, force: true })
    taskFiles('close', { dataRoot, taskId: task.task_id, state })
  }
}

type CheckoutPublication = {
  activate?: () => void
  authorize?: () => void
  targetParent?: (plan: BusinessRepositoryPlan) => void
  validatePublication?: () => void
  signal?: AbortSignal
}

function publishCheckouts(items: PreparedBusinessCheckout[], finalize: () => void) {
  const [item, ...rest] = items
  if (item) return installBusinessTarget(item.plan, item.checkout, () => publishCheckouts(rest, finalize))
  finalize()
}

export async function publishBusinessCheckouts(data: string, destinationData: string, items: PreparedBusinessCheckout[], options: CheckoutPublication = {}) {
  for (const { plan } of items) await assertBusinessDestination(plan)
  options.signal?.throwIfAborted()
  options.authorize?.()
  withWorkspaceConfigLockSync(data, 'repositories.json', () => { throw new Error('业务仓登记正在更新，请重新预览') }, () => {
    const state = readRegistry(data)
    for (const { plan } of items) {
      if (data === destinationData && state.text !== plan.originalRegistry) throw new Error('业务仓登记在预览后变化，请重新预览')
      bindBusinessCheckout(state, destinationData, plan)
      if (options.targetParent) options.targetParent(plan)
      else ensurePublicationParent(plan.target, plan.owner)
    }
    publishCheckouts(items, () => {
      options.validatePublication?.()
      writeMigrationFile(data, join(data, registry), JSON.stringify(state.value, null, 2) + '\n')
      options.activate?.()
    })
  })
}

export function publishBusinessCheckout(data: string, destinationData: string, plan: BusinessRepositoryPlan,
  checkout: string, options?: CheckoutPublication) {
  return publishBusinessCheckouts(data, destinationData, [{ plan, checkout }], options)
}

export async function businessRepositoryInfo(data: string, id: BusinessRepositoryId = 'business-agents') {
  const { target: path } = businessRepositoryLocation(data, id)
  const entry = registryEntry(readRegistry(data), id)
  const repo = targetState(path) === 'existing' && await git(['rev-parse', '--show-toplevel'], path).catch(() => '') === path
  const branch = repo ? await git(['branch', '--show-current'], path) : ''
  const commit = repo ? await git(['rev-parse', 'HEAD'], path).catch(() => '') : ''
  const url = [entry?.url, repo ? await git(['remote', 'get-url', 'origin'], path).catch(() => '') : '']
    .map(value => { try { return businessRepositoryUrl(value) } catch { return '' } }).find(Boolean) ?? ''
  const configuredBase = typeof entry?.base_ref === 'string' ? entry.base_ref : entry?.ref
  const baseBranch = typeof configuredBase === 'string' && !fullCommit.test(configuredBase) ? configuredBase : branch
  const credentialRef = typeof entry?.credential_ref === 'string' && repositoryCredentialReference.test(entry.credential_ref)
    ? entry.credential_ref : ''
  return { path, configured: Boolean(entry), url, baseBranch, branch, commit, credentialRef }
}
