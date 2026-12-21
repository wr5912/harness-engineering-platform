import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { isHepLabRoot } from '@harness-engineering-platform/hep-context/paths'
import { assistantWorkspaceScope } from '@harness-engineering-platform/hep-context/workspace'
import { sameRepositorySource, transportCandidates } from '@harness-engineering-platform/hep-context/repository-remotes'
import { acquireRepositoryUpdateLock, compareRepositoryRevisions, fastForwardArguments, requireRepositoryTracking,
  requireSafeRepositoryUpdate, requireUnchangedWorktree } from '@harness-engineering-platform/hep-context/repository-fast-forward'
import { allocatePublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { businessPluginRepositoryId } from '@harness-engineering-platform/hep-context/business-plugin-source'
import { cloneBusinessRevision, declaredBusinessRepositoryCredential, readBusinessRemoteRevision,
  repositoryGitEnvironment, verifyBusinessPluginRevision } from '@harness-engineering-platform/hep-assets/business-repository'
import type { RepositorySyncPlan } from '../contracts/repositories.ts'
import { resolveBusinessPluginSyncRepository, resolveRepository } from './repositories.ts'

const gitAsync = promisify(execFile)
const sources = new Map([['data', 'data'], ['business-agents', 'business_agents']])
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
const confirmationLifetime = 5 * 60_000
const confirmationLimit = 128
const fetchObjects = ['fetch', '--no-tags', '--no-prune', '--no-write-fetch-head',
  '--no-recurse-submodules', '--no-auto-maintenance', '--']

function gitOptions(path: string, args: string[]) {
  return ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-C', path, ...args]
}

function localGit(path: string, args: string[]) {
  return execFileSync('git', gitOptions(path, args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: repositoryGitEnvironment() })
}

async function remoteGit(path: string, args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await gitAsync('git', gitOptions(path, args), { encoding: 'utf8', signal, timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024, env: { ...repositoryGitEnvironment(), GIT_TERMINAL_PROMPT: '0' } })
    return stdout.trim()
  } catch {
    signal.throwIfAborted()
    throw new Error('无法从已登记远端取得分支提交')
  }
}

function safeSourceUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.startsWith('-')) return false
  if (!value.includes('://')) return /^[a-z_][a-z0-9_.-]*@[a-z0-9.-]+:[a-z0-9._/-]+$/iu.test(value)
  const url = URL.parse(value)
  return Boolean(url && !url.password && !url.search && !url.hash
    && (url.protocol === 'ssh:' || !url.username && ['https:', 'http:', 'file:'].includes(url.protocol)))
}

function trustedSource(assetRoot: string, id: string) {
  const key = sources.get(id)
  const workspace = assistantWorkspaceScope(assetRoot)
  const control = dirname(workspace.manager_workspace_root)
  if (!key || !isHepLabRoot(control)) throw new Error('目标不在控制仓登记的同步范围')
  const declaration = join(control, '.hep/sources.json')
  let config
  try {
    if (realpathSync(declaration) !== declaration) throw new Error('来源清单路径不一致')
    config = JSON.parse(readFileSync(declaration, 'utf8'))
  } catch { throw new Error('无法读取控制仓来源清单') }
  const entry = config.repositories?.[key]
  if (!safeSourceUrl(entry?.url) || typeof entry.ref !== 'string' || !entry.ref) throw new Error('控制仓缺少有效来源和开发分支')
  return { url: entry.url as string, branch: entry.ref as string }
}

function configuredTarget(assetRoot: string, id: string) {
  const repository = resolveRepository(assetRoot, id)
  const source = trustedSource(assetRoot, id)
  const expectedRoot = id === 'data' ? resolve(assetRoot) : assistantWorkspaceScope(assetRoot).roots.business_agents
  if (repository.workspace !== expectedRoot || !repository.url || !sameRepositorySource(repository.url, source.url)) {
    throw new Error('实际工作树或远端与控制仓登记不一致')
  }
  const credential = id === 'business-agents' ? declaredBusinessRepositoryCredential(assetRoot) : undefined
  if (credential && !sameRepositorySource(credential.url, source.url)) throw new Error('Git 凭据的远端与控制仓登记不一致')
  return { repository, source: { ...source, credential, businessPlugin: false } }
}

function pluginTarget(assetRoot: string) {
  const repository = resolveBusinessPluginSyncRepository(assetRoot)
  const url = repository.url!
  return { repository, source: { url, branch: repository.baseline, businessPlugin: true,
    credential: declaredBusinessRepositoryCredential(assetRoot, businessPluginRepositoryId) } }
}

function readTarget(assetRoot: string, id: string) {
  const { repository, source } = id === businessPluginRepositoryId ? pluginTarget(assetRoot) : configuredTarget(assetRoot, id)
  const git = (args: string[]) => localGit(repository.workspace, args)
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim()
  const commit = git(['rev-parse', 'HEAD']).trim()
  const dirty = Boolean(git(['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all']).trim())
  return { path: repository.workspace, branch: branch === 'HEAD' ? null : branch, commit, dirty, source, git }
}

type Target = ReturnType<typeof readTarget>
type Confirmation = { user: string; id: string; path: string; branch: string; commit: string; source: Target['source'];
  remote: string; target: string; expires: number; plan: RepositorySyncPlan }

function checkTracking(target: Target) {
  if (target.branch !== target.source.branch) throw new Error('请切换到控制仓登记的开发分支')
  const names = target.git(['remote']).trim().split('\n').filter(Boolean)
  const sources = names.filter(name => {
    const url = target.git(['remote', 'get-url', name]).trim()
    return sameRepositorySource(url, target.source.url)
  }).map(remote => ({ remote }))
  requireRepositoryTracking(target.git, target.source.branch, sources)
}

async function readRemote(target: Target, url: string, user: string, signal: AbortSignal) {
  if (target.source.credential || target.source.businessPlugin) {
    const remote = target.source.credential?.url ?? target.source.url
    if (remote !== url) throw new Error('同步远端与 Git 凭据授权不一致')
    return readBusinessRemoteRevision({ url, credentialRef: target.source.credential?.credentialRef, subject: user }, target.source.branch, signal)
  }
  const ref = 'refs/heads/' + target.source.branch
  const configured = target.git(['ls-remote', '--get-url', '--', url]).trim()
  if (!safeSourceUrl(configured) || !sameRepositorySource(configured, target.source.url)) throw new Error('Git 有效远端与控制仓登记不一致')
  const row = await remoteGit(target.path, ['ls-remote', '--exit-code', '--refs', '--', url, ref], signal)
  const [commit, actualRef, extra] = row.split(/\s+/u)
  if (actualRef !== ref || extra || !commitPattern.test(commit)) throw new Error('远端分支没有唯一完整提交')
  return commit
}

async function fetchPreview(assetRoot: string, target: Target, user: string, signal: AbortSignal) {
  const { credential, businessPlugin } = target.source
  if (credential || businessPlugin) {
    const remote = credential?.url ?? target.source.url
    const commit = await readRemote(target, remote, user, signal)
    const scratch = allocatePublicationScratch(assetRoot, { deferCollection: true })
    try {
      // 凭据只提供给独立暂存仓的连接，现有工作树的 Git 配置不会参与。
      const mirror = join(scratch.path, 'verified-remote')
      await cloneBusinessRevision({ url: remote, credentialRef: credential?.credentialRef, subject: user }, target.source.branch, commit, mirror,
        { bare: !businessPlugin, signal })
      if (businessPlugin) await verifyBusinessPluginRevision(mirror)
      await remoteGit(target.path, [...fetchObjects, mirror, commit], signal)
      return { remote, commit }
    } finally { scratch.close() }
  }
  for (const remote of transportCandidates(target.source.url)) {
    try {
      const commit = await readRemote(target, remote, user, signal)
      await remoteGit(target.path, [...fetchObjects, remote, commit], signal)
      return { remote, commit }
    } catch { signal.throwIfAborted() }
  }
  throw new Error('无法从已登记远端预览同步')
}

export class RepositorySynchronization {
  private readonly pending = new Map<string, Confirmation>()

  constructor(private readonly root: string) {}

  async preview(user: string, id: string, signal: AbortSignal): Promise<RepositorySyncPlan> {
    const plan: RepositorySyncPlan = { repository_id: id, branch: null, commit: null, target_commit: null,
      paths: [], conflicts: [], action: 'blocked' }
    try {
      const current = readTarget(this.root, id)
      plan.branch = current.branch
      plan.commit = current.commit
      checkTracking(current)
      const fetched = await fetchPreview(this.root, current, user, signal)
      const comparison = compareRepositoryRevisions(current.git, current.commit, fetched.commit)
      Object.assign(plan, { target_commit: comparison.target, paths: comparison.paths, conflicts: comparison.ignoredConflicts })
      requireSafeRepositoryUpdate(comparison)
      if (current.dirty) throw new Error('存在未提交改动，已取得远端对象，请先处理工作树')
      requireUnchangedWorktree(current, readTarget(this.root, id))
      if (comparison.relation !== 'behind') return { ...plan, action: 'already-current' }
      const proof = { ...plan, action: 'would-pull' as const }
      const confirmation = this.reserve({ user, id, path: current.path, branch: current.branch!, commit: current.commit,
        source: current.source, remote: fetched.remote, target: fetched.commit, expires: Date.now() + confirmationLifetime, plan: proof })
      return { ...proof, confirmation }
    } catch (error) {
      signal.throwIfAborted()
      return { ...plan, message: error instanceof Error ? error.message : '无法预览同步' }
    }
  }

  latest(user: string, id: string) {
    const entry = [...this.pending].find(([, record]) => record.user === user && record.id === id && record.expires > Date.now())
    if (entry) return { ...entry[1].plan, confirmation: entry[0] }
  }

  async apply(user: string, confirmation: string, signal: AbortSignal): Promise<RepositorySyncPlan> {
    const prior = this.pending.get(confirmation)
    if (!prior || prior.expires <= Date.now() || prior.user !== user) throw new Error('同步预览已失效或不属于当前登录，请重新预览')
    const current = readTarget(this.root, prior.id)
    const unlock = acquireRepositoryUpdateLock(current.git)
    this.pending.delete(confirmation)
    try {
      this.requireSameSource(prior, current)
      if (await readRemote(current, prior.remote, user, signal) !== prior.target) throw new Error('远端分支已变化，请重新预览')
      const final = readTarget(this.root, prior.id)
      this.requireSameSource(prior, final)
      const comparison = compareRepositoryRevisions(final.git, prior.commit, prior.target)
      requireSafeRepositoryUpdate(comparison)
      signal.throwIfAborted()
      final.git(fastForwardArguments(prior.target))
      const after = readTarget(this.root, prior.id)
      if (after.branch !== prior.branch || after.commit !== prior.target || after.dirty) throw new Error('同步后的工作树没有通过回读校验')
      return { repository_id: prior.id, branch: after.branch, commit: after.commit, target_commit: prior.target,
        paths: comparison.paths, conflicts: [], action: 'pulled' }
    } finally { unlock() }
  }

  private reserve(value: Confirmation) {
    for (const [key, previous] of this.pending) {
      if (previous.expires <= Date.now() || previous.user === value.user && previous.id === value.id) this.pending.delete(key)
    }
    if (this.pending.size >= confirmationLimit) throw new Error('待确认预览已达上限，请稍后重试')
    const id = randomUUID()
    this.pending.set(id, value)
    return id
  }

  private requireSameSource(prior: Confirmation, current: Target) {
    if (prior.path !== current.path || JSON.stringify(prior.source) !== JSON.stringify(current.source)) {
      throw new Error('仓库位置或已登记来源变化，请重新预览')
    }
    requireUnchangedWorktree(prior, current)
    checkTracking(current)
  }
}
