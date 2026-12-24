import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { appliedPlatformPath, readAppliedPlatform } from './applied-platform.ts'
import { defaultProgramRoot, expandUserPath, sourceCatalogPath } from './paths.ts'
import { readStrictJson } from './strict-json.ts'
import { splitWorkspaceForData } from './directory-layout.ts'

const workspacePattern = /^workspace-[a-zA-Z0-9-]+$/

export function readWorkspaceDescriptor(root: string) {
  const path = join(root, 'workspace.json')
  if (!existsSync(path)) return null
  const descriptor = readStrictJson(path)
  if (descriptor.schemaVersion !== 1) console.warn(`workspace warning: 工作区记录版本为 ${descriptor.schemaVersion}，继续读取 ${path}。`)
  const { legacyRoots = [] } = descriptor
  if (typeof descriptor.id !== 'string' || !workspacePattern.test(descriptor.id) || !Array.isArray(legacyRoots)
    || legacyRoots.some((value: unknown) => typeof value !== 'string' || !isAbsolute(value))) {
    throw new Error('workspace.json 的 id 或 legacyRoots 无效')
  }
  return descriptor
}

export function programRoot(): string {
  return defaultProgramRoot()
}

export function appliedPlatform(assetRoot: string) {
  const root = programRoot()
  const value = readAppliedPlatform(root, assetRoot)
  if (!value) return
  return {
    path: appliedPlatformPath(root), workspace: value.workspace,
    managerRoot: value.managerWorkspaceRoot, businessRoot: value.businessRoot, assistantWorkspace: value.assistantWorkspace,
  }
}

export function workspaceIdentity(assetRoot: string): { id: string; root: string; legacyRoots: string[] } {
  const root = resolve(assetRoot)
  const applied = appliedPlatform(root)
  const descriptor = join(root, 'workspace.json')
  if (!applied && !existsSync(descriptor)) {
    return { id: `workspace-${createHash('sha256').update(root).digest('hex').slice(0, 24)}`, root, legacyRoots: [] }
  }
  const value = applied ? applied.workspace : JSON.parse(readFileSync(descriptor, 'utf8'))
  if (value.schemaVersion !== 1) console.warn(`hep-workspace warning: 工作区记录版本为 ${value.schemaVersion}，继续读取 ${descriptor}`)
  if (typeof value.id !== 'string' || !workspacePattern.test(value.id)
    || !Array.isArray(value.legacyRoots ?? []) || (value.legacyRoots ?? []).some((entry: unknown) => typeof entry !== 'string' || !isAbsolute(entry))) {
    throw new Error(`工作区描述无效：${descriptor}`)
  }
  return { id: value.id, root, legacyRoots: [...new Set<string>(value.legacyRoots ?? [])].map(entry => resolve(entry)) }
}

export function workspaceConfigPath(assetRoot: string, name: string): string {
  if (!/^[a-z][a-z0-9-]*\.json$/.test(name)) throw new Error('配置文件名无效')
  if (name === 'sources.json') return sourceCatalogPath(resolve(assetRoot))
  if (name === 'sites.json') {
    const applied = appliedPlatform(assetRoot)
    if (applied) return applied.path
  }
  const mcp = { 'mcp-manager.json': 'manager.json', 'mcp-compositions.json': 'compositions.json' }[name]
  if (mcp && existsSync(join(assetRoot, 'mcp', 'manager.json'))) return join(resolve(assetRoot), 'mcp', mcp)
  const current = join(resolve(assetRoot), 'config', name)
  if (existsSync(join(assetRoot, 'workspace.json')) || existsSync(current)) return current
  const legacy: Record<string, string> = {
    'mcp-compositions.json': 'platform/mcp-compositions.json',
    'sites.json': 'apps/web/dsh-adapter/sites.json',
  }
  return legacy[name] ? join(resolve(assetRoot), legacy[name]) : current
}

export function declaredBusinessAgentsRoot(assetRoot: string): string | undefined {
  const split = splitWorkspaceForData(assetRoot)
  if (split) return split.business
  const explicit = process.env.HARNESS_BUSINESS_AGENTS_ROOT
  if (explicit) return resolve(expandUserPath(explicit))
  const applied = appliedPlatform(assetRoot)
  if (applied) return applied.businessRoot
  const repositories = join(resolve(assetRoot), 'config/repositories.json')
  try {
    const value = JSON.parse(readFileSync(repositories, 'utf8'))
    const entry = Array.isArray(value?.repositories)
      ? value.repositories.find((item: any) => item?.id === 'business-agents')
      : undefined
    if (typeof entry?.path === 'string' && entry.path) return resolve(resolve(assetRoot), entry.path)
  } catch {   }
}

export function businessAgentsRoot(assetRoot: string): string {
  const declared = declaredBusinessAgentsRoot(assetRoot)
  if (declared) return declared
  const sibling = resolve(assetRoot, '..', 'business-agents')
  return existsSync(sibling) ? sibling : resolve(assetRoot)
}

export interface AssistantWorkspaceScope {
  schema_version: 1
  kind: 'platform-assistant-business-workspace'
  default_repository_id: 'manager-workspace' | 'data'
  allowed_repository_ids: string[]
  business_repository_id: 'business-agents'
  excluded_repository_ids: string[]
  roles: Record<string, string>
  manager_workspace_root: string
  roots: { data: string; business_agents: string }
}

export function managerWorkspaceRoot(assetRoot: string): string {
  const root = resolve(assetRoot)
  const split = splitWorkspaceForData(root)
  if (split) {
    const explicit = process.env.HARNESS_MANAGER_WORKSPACE_ROOT
    if (explicit && resolve(explicit) !== split.manager) throw new Error('管理工作区环境变量与分离布局不一致')
    return split.manager
  }
  const applied = appliedPlatform(root)
  if (applied) return applied.managerRoot
  const explicit = process.env.HARNESS_MANAGER_WORKSPACE_ROOT
  if (explicit) return resolve(explicit)
  const config = join(root, 'config/assistant-workspace.json')
  if (existsSync(config)) {
    const value = JSON.parse(readFileSync(config, 'utf8'))
    if (typeof value?.workspaceRoot === 'string' && value.workspaceRoot && !isAbsolute(value.workspaceRoot)) return resolve(root, value.workspaceRoot)
  }
  return basename(dirname(root)) === 'manager-workspace' ? dirname(root) : root
}

function repositoryIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0
    && value.every(id => typeof id === 'string' && /^[a-z][a-z0-9-]*$/.test(id))
}

function validRepositorySelection(allowed: unknown, excluded: unknown, split: boolean): boolean {
  return repositoryIds(allowed) && repositoryIds(excluded)
    && allowed.includes('business-agents') && (split ? allowed.length === 1 && excluded.includes('data')
      : allowed.length === 2 && allowed.includes('data'))
    && excluded.includes('harness-engineering-platform') && excluded.includes('platform-manager-dsh-home')
    && !excluded.some(id => allowed.includes(id))
}

function validRepositoryRoles(roles: unknown): boolean {
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return false
  const fields = roles as Record<string, unknown>
  return ['data', 'business-agents', 'harness-engineering-platform', 'platform-manager-dsh-home'].every(name => {
    const role = fields[name]
    return typeof role === 'string' && Boolean(role.trim())
  })
}

function isPhysicalDirectory(directory: string): boolean {
  try {
    return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true && realpathSync(directory) === directory
  } catch { return false }
}

function assertManagerDirectories(dataRoot: string, managerRoot: string, businessRoot: string) {
  for (const directory of [managerRoot, dataRoot, businessRoot]) {
    if (!isPhysicalDirectory(directory)) throw new Error(`管理助手工作区必须使用真实目录：${directory}`)
  }
  if (dirname(businessRoot) !== managerRoot) throw new Error('业务仓库必须直接位于管理助手工作区中')
}

function defaultWorkspaceScope(root: string, split: boolean) {
  const nested = basename(dirname(root)) === 'manager-workspace'
  return {
    schemaVersion: 1,
    kind: 'platform-assistant-business-workspace',
    defaultRepositoryId: split || nested ? 'manager-workspace' : 'data',
    allowedRepositoryIds: split ? ['business-agents'] : ['data', 'business-agents'],
    businessRepositoryId: 'business-agents',
    excludedRepositoryIds: [...(split ? ['data'] : []), 'harness-engineering-platform', 'platform-manager-dsh-home'],
    roles: {
      data: 'business-runtime-and-history',
      'business-agents': 'business-definition-acceptance-and-harness',
      'harness-engineering-platform': 'tool-source-only',
      'platform-manager-dsh-home': 'runtime-identity-only',
    },
    workspaceRoot: split ? '../manager-workspace' : nested ? '..' : '.',
  }
}

function readWorkspaceScope(root: string, path: string, fallback: ReturnType<typeof defaultWorkspaceScope>) {
  const applied = appliedPlatform(root)
  if (applied) return applied.assistantWorkspace
  if (!existsSync(path)) return fallback
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch { throw new Error(`管理助手业务工作区契约不是有效 JSON：${path}`) }
}

function validManagerLocation(value: any, root: string, managerRoot: string, split: boolean) {
  const managerMode = value?.defaultRepositoryId === 'manager-workspace'
  const configuredWorkspaceRoot = value?.workspaceRoot ?? (managerMode ? '..' : '.')
  if (typeof configuredWorkspaceRoot !== 'string' || isAbsolute(configuredWorkspaceRoot)) return false
  if (split) return managerMode && configuredWorkspaceRoot === '../manager-workspace'
  return !managerMode || configuredWorkspaceRoot === '..' && basename(managerRoot) === 'manager-workspace' && dirname(root) === managerRoot
}

export function assistantWorkspaceScope(assetRoot: string): AssistantWorkspaceScope {
  const root = resolve(assetRoot)
  const split = Boolean(splitWorkspaceForData(root))
  const path = join(root, 'config/assistant-workspace.json')
  const fallback = defaultWorkspaceScope(root, split)
  const value = readWorkspaceScope(root, path, fallback)
  const managerRoot = managerWorkspaceRoot(root)
  if (value?.schemaVersion !== 1 || value.kind !== fallback.kind || !['manager-workspace', 'data'].includes(value.defaultRepositoryId)
    || value.businessRepositoryId !== 'business-agents' || !validRepositorySelection(value.allowedRepositoryIds, value.excludedRepositoryIds, split)
    || !validManagerLocation(value, root, managerRoot, split)
    || !validRepositoryRoles(value.roles)) {
    throw new Error(`管理助手业务工作区契约无效：${path}`)
  }
  const businessRoot = businessAgentsRoot(root)
  if (value.defaultRepositoryId === 'manager-workspace') assertManagerDirectories(root, managerRoot, businessRoot)
  return {
    schema_version: 1,
    kind: value.kind,
    default_repository_id: value.defaultRepositoryId,
    allowed_repository_ids: [...value.allowedRepositoryIds],
    business_repository_id: 'business-agents',
    excluded_repository_ids: [...value.excludedRepositoryIds],
    roles: { ...value.roles },
    manager_workspace_root: managerRoot,
    roots: { data: root, business_agents: businessRoot },
  }
}

type ManagementRepositoryBinding = { id?: unknown; workspace?: unknown }

export function managementCwdCanWrite(assetRoot: string, cwd: string | undefined, repository?: ManagementRepositoryBinding): boolean {
  if (!cwd) return false
  const root = resolve(assetRoot)
  const split = splitWorkspaceForData(root)
  const current = split ? [split.manager, split.business] : [root, managerWorkspaceRoot(root), businessAgentsRoot(root)]
  if (!current.includes(cwd) || !isPhysicalDirectory(cwd)) return false
  if (!split || !repository) return true
  const target = repository.id === 'manager-workspace' ? split.manager : repository.id === 'business-agents' ? split.business : undefined
  return target !== undefined && repository.workspace === target && isPhysicalDirectory(target)
}

export function requireWritableManagementCwd(assetRoot: string, cwd: string | undefined, repository?: ManagementRepositoryBinding) {
  if (!managementCwdCanWrite(assetRoot, cwd, repository)) {
    throw Object.assign(new Error('该会话的工作目录或目标仓库仅供读取，请在当前管理工作区创建会话'), { code: 'forbidden' })
  }
}

export function workspaceOwnsCwd(assetRoot: string, cwd?: string | null): boolean {
  if (!cwd || !isAbsolute(cwd)) return false
  const workspace = workspaceIdentity(assetRoot)
  return [workspace.root, ...workspace.legacyRoots].includes(resolve(cwd))
}

export function managementSessionRoots(assetRoot: string): string[] {
  const workspace = workspaceIdentity(assetRoot)
  const previousBusinessRoots = workspace.legacyRoots.map(previous => join(dirname(previous), 'business-agents'))
  const previousManagerRoots = workspace.legacyRoots.map(dirname).filter(previous => basename(previous) === 'manager-workspace')
  const applied = appliedPlatform(assetRoot)
  if (applied) {
    const business = lstatSync(applied.businessRoot, { throwIfNoEntry: false })?.isDirectory() ? [applied.businessRoot] : []
    return [...new Set([workspace.root, ...workspace.legacyRoots, ...previousBusinessRoots, ...previousManagerRoots, applied.managerRoot, ...business])]
  }
  const scope = assistantWorkspaceScope(assetRoot)
  return [...new Set([workspace.root, ...workspace.legacyRoots, ...previousBusinessRoots, ...previousManagerRoots, scope.manager_workspace_root, scope.roots.business_agents])]
}

export function workspaceOwnsManagementCwd(assetRoot: string, cwd?: string | null): boolean {
  return Boolean(cwd && isAbsolute(cwd) && managementSessionRoots(assetRoot).includes(resolve(cwd)))
}
