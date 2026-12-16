import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { runtimePackageManifest } from '@harness-engineering-platform/hep-context/dsh-runtime'

export const businessWorkspaceFileActions = [
  'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/stat', 'workspaceFiles/list',
  'workspaceFiles/search', 'officeKit/render',
]

const pathActions = new Set(businessWorkspaceFileActions.filter(action => action !== 'workspaceFiles/search'))
const toolPathKeys = new Map([
  ['read', 'file_path'], ['write', 'file_path'], ['edit', 'file_path'],
  ['glob', 'path'], ['grep', 'path'], ['str_replace_editor', 'path'],
  ['office_render', 'input'], ['office_convert', 'input'], ['office_recalculate', 'input'],
])

export const businessWorkspacePathError = '文件路径必须位于当前业务实例的任务工作区内'

type BusinessFileSystem = Pick<FileSystem, 'resolve' | 'processPath' | 'contains' | 'lstat' | 'stat'>

async function workspaceTarget(fs: BusinessFileSystem, workspace: string, path: string, cwd: string, signal: AbortSignal) {
  const [root, target] = await Promise.all([fs.resolve(workspace, { signal }), fs.resolve(path, { cwd, signal })])
  if (!fs.contains(root, target)) throw new Error(businessWorkspacePathError)
  if (await fs.stat(target, signal) === undefined) {
    let entryPath = target.displayPath
    while (true) {
      const entry = await fs.lstat(entryPath, { cwd }, signal)
      if (entry?.type === 'symlink') throw new Error(businessWorkspacePathError)
      const parent = dirname(entryPath)
      if (entry !== undefined || parent === entryPath) break
      entryPath = parent
    }
  }
  return target
}

export async function assertBusinessWorkspaceRpc(fs: BusinessFileSystem, workspace: string, action: string, args: unknown, signal: AbortSignal): Promise<void> {
  if (!pathActions.has(action)) return
  const input = args as { path?: unknown; options?: { baseFile?: unknown } } | undefined
  if (typeof input?.path !== 'string') throw new Error(businessWorkspacePathError)
  const baseFile = action === 'workspaceFiles/readBytes' ? input.options?.baseFile : undefined
  let path = input.path
  if (baseFile !== undefined) {
    if (typeof baseFile !== 'string') throw new Error(businessWorkspacePathError)
    path = path.replace(/\\/g, '/')
    if (!path || path.startsWith('/') || /^[a-z][a-z\d+.-]*:/iu.test(path) || path.includes('\0')) throw new Error(businessWorkspacePathError)
    const base = await workspaceTarget(fs, workspace, baseFile, workspace, signal)
    path = resolve(dirname(fs.processPath(base)), path)
  }
  await workspaceTarget(fs, workspace, path, workspace, signal)
}

let nativePatchParser: Promise<(input: string) => { path: string; moveTo?: string }[]> | undefined

async function patchPaths(input: string): Promise<string[]> {
  nativePatchParser ??= (async () => {
    const requireFromTool = createRequire(runtimePackageManifest('@deepseek-ai/dsh-tool-fs'))
    const { parsePatch } = await import(requireFromTool.resolve('@deepseek-ai/dsh-fs-patch'))
    return parsePatch
  })()
  return (await nativePatchParser)(input).flatMap(item => item.moveTo === undefined ? [item.path] : [item.path, item.moveTo])
}

export async function assertBusinessWorkspaceTool(fs: BusinessFileSystem, workspace: string, name: string, args: unknown,
  cwd: () => Promise<string | undefined>, signal: AbortSignal): Promise<void> {
  const input = args as Record<string, unknown> | undefined
  const key = toolPathKeys.get(name)
  if (key === undefined && name !== 'apply_patch') return
  const value = input?.[key ?? 'input']
  const paths = name === 'apply_patch' && typeof value === 'string' ? await patchPaths(value)
    : typeof value === 'string' ? [value] : (name === 'grep' || name === 'glob') && value === undefined ? ['.'] : []
  if (paths.length === 0) return
  const actualCwd = await cwd() ?? workspace
  for (const path of paths) await workspaceTarget(fs, workspace, path, actualCwd, signal)
}
