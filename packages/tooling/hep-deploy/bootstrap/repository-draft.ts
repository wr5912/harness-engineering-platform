import { createHash, randomUUID } from 'node:crypto'
import { closeSync, linkSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { businessRepositoryUrl, type BusinessRepositoryRequest } from '../../../host/hep-assets/contracts/business-repository.ts'
import { repositoryCredentialReference } from '../../../host/hep-assets/contracts/repository-credentials.ts'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { ensurePublicationParent, publishStagedFile, withPublishedFile, withPublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { workspaceLocator } from '../../../host/hep-context/contracts/paths.ts'

export type BootstrapRepositories = { repositoryUrl?: string; businessRepository?: BusinessRepositoryRequest | null;
  businessPluginRepository?: BusinessRepositoryRequest | null }

function draftPath() {
  return join(dirname(workspaceLocator()), 'bootstrap.repositories.json')
}

function record(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new Error('首次初始化的 Git 仓库配置无效')
  }
  return value as Record<string, unknown>
}

export function dataRepositoryUrl(value?: string) {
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

function businessCheckout(input: unknown) {
  if (input === undefined || input === null) return
  const { url, baseBranch = 'main', credentialRef } = record(input, ['url', 'baseBranch', 'credentialRef'])
  if (typeof baseBranch !== 'string' || !baseBranch.trim()) throw new Error('请填写首次初始化的业务 Git 基准分支')
  if (credentialRef !== undefined && typeof credentialRef !== 'string') throw new Error('Git 凭据引用格式无效')
  const reference = credentialRef?.trim()
  if (reference && !repositoryCredentialReference.test(reference)) throw new Error('Git 凭据引用格式无效')
  return { url: businessRepositoryUrl(url), baseBranch: baseBranch.trim(), credentialRef: reference || undefined }
}

function repositories(input: unknown): BootstrapRepositories {
  const { repositoryUrl, businessRepository, businessPluginRepository } = record(input,
    ['repositoryUrl', 'businessRepository', 'businessPluginRepository'])
  if (repositoryUrl !== undefined && typeof repositoryUrl !== 'string') throw new Error('请填写有效的数据 Git 仓库地址')
  return { repositoryUrl: repositoryUrl?.trim() ? dataRepositoryUrl(repositoryUrl) : undefined,
    businessRepository: businessCheckout(businessRepository), businessPluginRepository: businessCheckout(businessPluginRepository) }
}

function readContent(path: string) {
  const status = lstatSync(path, { throwIfNoEntry: false })
  if (!status) return
  if (!status.isFile() || status.size > 16_384) throw new Error('首次初始化的 Git 仓库配置须为普通文件且不超过 16 KiB')
  return readFileSync(path)
}

function revision(content: string | Buffer | undefined) {
  return content === undefined ? null : createHash('sha256').update(content).digest('hex')
}

const updatedDraft = () => new Error('Git 仓库配置已变化，请重新读取状态后保存')
const pendingDraft = (target: string) => target + '.pending'

function recoverDisplacedDraft(target: string) {
  const pending = pendingDraft(target)
  if (!lstatSync(pending, { throwIfNoEntry: false })) return
  try {
    linkSync(pending, target)
    rmSync(pending)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    // 当前文件由另一写入者发布。保留中断操作取出的原件，供核对。
    const suffix = '.recovered-' + randomUUID()
    renameSync(pending, target + suffix)
    console.warn('Git 仓库配置存在并发版本，原件存于同目录的 bootstrap.repositories.json' + suffix)
  }
}

function withRepositoryDraft<T>(path: string, action: (target: string) => T): T {
  return withPublishedFile(path, target => {
    const lock = openConfigLock(target + '.lock')
    try {
      if (!tryConfigLock(lock)) throw new Error('Git 仓库配置正在保存，请稍后重试')
      recoverDisplacedDraft(target)
      return action(target)
    } finally { closeSync(lock) }
  })
}

/** 先取出当时真正的文件，再核对其修订。发布或恢复只创建空出的路径。 */
function consumeDraft(target: string, expected: string, publish?: () => void) {
  if (revision(readContent(target)) !== expected) return false
  const pending = pendingDraft(target)
  try { renameSync(target, pending) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  try {
    if (revision(readContent(pending)) !== expected) return false
    publish?.()
    if (revision(readContent(pending)) !== expected) return false
    rmSync(pending)
    return true
  } finally { recoverDisplacedDraft(target) }
}

export function readBootstrapRepositoryDraft() {
  const path = draftPath()
  const content = lstatSync(dirname(path), { throwIfNoEntry: false }) ? withRepositoryDraft(path, readContent) : undefined
  if (content === undefined) return { repositories: {}, revision: null }
  let input: unknown
  try { input = JSON.parse(content.toString()) }
  catch { throw new Error('首次初始化的 Git 仓库配置须为有效的 JSON') }
  return { repositories: repositories(input), revision: revision(content) }
}

export function readInstallationRepositoryDraft() {
  const draft = readBootstrapRepositoryDraft()
  const { businessRepository, businessPluginRepository } = draft.repositories
  if ([businessRepository, businessPluginRepository].some(repository => repository && repository.baseBranch !== 'main')) {
    throw new Error('离线新装的业务仓须以 main 作为协作基线')
  }
  return draft
}

export function saveBootstrapRepositoryDraft(input: unknown) {
  const { repositories: submitted, revision: expected } = record(input, ['repositories', 'revision'])
  if (expected !== null && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected))) {
    throw new Error('请先读取首次初始化的 Git 仓库配置')
  }
  const settings = repositories(submitted)
  const content = JSON.stringify(settings, null, 2) + '\n'
  const path = draftPath()
  ensurePublicationParent(path, undefined, 0o700)
  withRepositoryDraft(path, () => withPublicationScratch(dirname(path), staging =>
    publishStagedFile(staging, path, temporary => writeFileSync(temporary, content, { flag: 'wx', mode: 0o600, flush: true }),
      (temporary, target) => publishBootstrapDraft(temporary, target, expected)), { destination: path }))
  return { repositories: settings, revision: revision(content) }
}

function publishBootstrapDraft(temporary: string, target: string, expected: string | null) {
  const publish = () => {
    try { linkSync(temporary, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw updatedDraft()
      throw error
    }
  }
  if (expected === null) publish()
  else if (!consumeDraft(target, expected, publish)) throw updatedDraft()
}

export function retireBootstrapRepositoryDraft(expected: string | null) {
  if (!expected) return
  const path = draftPath()
  if (!lstatSync(dirname(path), { throwIfNoEntry: false })) return
  withRepositoryDraft(path, target => consumeDraft(target, expected))
}
