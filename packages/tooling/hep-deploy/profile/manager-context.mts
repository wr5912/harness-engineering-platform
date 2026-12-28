import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { executablePath } from '../../../host/hep-context/contracts/runtime-environment.ts'
import { splitWorkspaceForData } from '../../../host/hep-context/contracts/directory-layout.ts'
import { managerHome } from '../../../host/hep-context/contracts/manager-home.ts'
import { expandUserPath, resolveWorkspaceLocation } from '../../../host/hep-context/contracts/paths.ts'
import { nativeManagementPackages, platformSupportSources } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { unresolvedManagementArtifactReferences } from './artifact-references.mts'
import { managementSupportIndex, validateManagementSupportIndex } from './management-support-index.mts'

export const profileName = 'harness-platform'

export interface WorkspaceDescriptor {
  id: string
  schemaVersion?: unknown
  extensions?: unknown
}

export function managerWorkspaceDescriptor(dataRoot: string): WorkspaceDescriptor {
  const descriptor = join(dataRoot, 'workspace.json')
  try {
    const value = JSON.parse(readFileSync(descriptor, 'utf8'))
    if (value?.schemaVersion !== 1) console.error(`警告：工作区记录版本为 ${value?.schemaVersion ?? 'None'}，继续使用当前目录。`)
    if (typeof value?.id === 'string' && /^workspace-[a-zA-Z0-9-]+$/.test(value.id)) return value
  } catch { }
  throw new Error(`无法读取工作区身份：${descriptor}；请先准备独立数据工作区。`)
}

export function selectedManagerHome(dataRoot: string, env: NodeJS.ProcessEnv) {
  const explicit = env.HARNESS_MANAGER_DSH_HOME
  const source = explicit ? { ...env, HARNESS_MANAGER_DSH_HOME: expandUserPath(explicit, env) } : env
  try { return resolveWorkspaceLocation(managerHome(dataRoot, source)) }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('无法读取平台管理助手 HOME 定位。')
    throw error
  }
}

function authoredManagerRoot(dataRoot: string, env: NodeJS.ProcessEnv) {
  if (env.HARNESS_MANAGER_WORKSPACE_ROOT) return expandUserPath(env.HARNESS_MANAGER_WORKSPACE_ROOT, env)
  try {
    const root = JSON.parse(readFileSync(join(dataRoot, 'config/assistant-workspace.json'), 'utf8'))?.workspaceRoot
    if (typeof root === 'string' && root && !isAbsolute(root)) return resolve(dataRoot, root)
  } catch { }
  const parent = dirname(dataRoot)
  return basename(parent) === 'manager-workspace' ? parent : dataRoot
}

function authoredBusinessRoot(dataRoot: string, env: NodeJS.ProcessEnv) {
  if (env.HARNESS_BUSINESS_AGENTS_ROOT) return expandUserPath(env.HARNESS_BUSINESS_AGENTS_ROOT, env)
  try {
    const { repositories } = JSON.parse(readFileSync(join(dataRoot, 'config/repositories.json'), 'utf8'))
    const path = repositories?.find((entry: { id?: string }) => entry?.id === 'business-agents')?.path
    if (typeof path === 'string' && path.trim()) return resolve(dataRoot, path)
  } catch { }
  const sibling = resolve(dataRoot, '..', 'business-agents')
  return statSync(sibling, { throwIfNoEntry: false })?.isDirectory() ? sibling : dataRoot
}

export function authoredManagerRoots(dataRoot: string, env: NodeJS.ProcessEnv = process.env) {
  const split = splitWorkspaceForData(dataRoot)
  if (split) return { managerRoot: split.manager, businessRoot: split.business }
  return { managerRoot: resolveWorkspaceLocation(authoredManagerRoot(dataRoot, env)),
    businessRoot: resolveWorkspaceLocation(authoredBusinessRoot(dataRoot, env)) }
}

export function dshExecutable(env: NodeJS.ProcessEnv) {
  const configured = env.HEP_DSH
  if (configured?.includes('/')) return resolve(configured)
  try { return executablePath(configured || 'dsh', env) }
  catch {
    if (configured) return resolve(configured)
    throw new Error('统一环境未找到 DSH；请先准备平台运行资源。')
  }
}

function validateManagementSupport(programRoot: string) {
  const support = platformSupportSources(programRoot)
  const index = join(programRoot, managementSupportIndex)
  if (!support.length && !statSync(index, { throwIfNoEntry: false })) return
  const indexed = validateManagementSupportIndex(programRoot, index)
  const paths = support.map(({ entry }) => `packages/tooling/hep-deploy/platform-support/plugin/lib/${entry}.js`)
  const omitted = paths.filter(path => !indexed.has(join(programRoot, path)))
  if (omitted.length) throw new Error(`管理平台聚合构建索引未登记：${omitted.join('、')}`)
}

export function inspectManagementArtifacts(programRoot: string, { required = false } = {}) {
  const entries = nativeManagementPackages(programRoot)
  const webserver = 'apps/web/dsh-adapter/lib/platform-webserver.mjs'
  const declared = [...entries.flatMap(({ id, output, artifacts }) =>
    [...new Set([output, ...artifacts.map(artifact => artifact.output)])].map(path => ({ id, path }))), { id: 'Web', path: webserver }]
  const missing = declared.filter(({ path }) => !statSync(join(programRoot, path), { throwIfNoEntry: false })?.isFile())
  if (required) {
    const failures = []
    if (missing.length) failures.push(`缺少 ${missing.length} 项管理平台启动制品`, ...missing.map(({ id, path }) => `${id} ${path}`))
    try { validateManagementSupport(programRoot) }
    catch (error) { failures.push(error instanceof Error ? error.message : String(error)) }
    const unresolved = unresolvedManagementArtifactReferences(programRoot)
    if (unresolved.length) failures.push('当前管理制品仍引用无法解析的退役入口', ...unresolved)
    if (failures.length) throw new Error(`管理平台启动预检失败（${programRoot}）\n${failures.join('\n')}`)
  }
  for (const { id, path } of missing) {
    const label = id === 'Web' ? 'Web 基址适配' : '插件'
    console.error(`警告：缺少 ${label}构建产物：${join(programRoot, path)}。`)
  }
  const output = (id: string) => {
    const entry = entries.find(entry => entry.id === id)
    return entry ? join(programRoot, entry.output) : null
  }
  return { webserver: join(programRoot, webserver), plugin: output('H12'), client: output('C01') }
}
