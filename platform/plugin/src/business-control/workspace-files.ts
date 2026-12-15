import { dirname, resolve } from 'node:path'
import type { FileSystem } from '@deepseek-ai/dsh-fs'

/** 原生 workspaceFileScope lookup 以 Session 标识定位实例任务目录。 */
export const businessWorkspaceFileActions = [
  'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/stat', 'workspaceFiles/list',
  'workspaceFiles/search', 'officeKit/render',
]

const pathActions = new Set(businessWorkspaceFileActions.filter(action => action !== 'workspaceFiles/search'))
export const businessWorkspacePathError = '文件路径必须位于当前业务实例的任务工作区内'

type BusinessFileSystem = Pick<FileSystem, 'resolve' | 'processPath' | 'contains' | 'lstat' | 'stat'>

async function workspaceTarget(fs: BusinessFileSystem, workspace: string, path: string, cwd: string, signal: AbortSignal) {
  const [root, target] = await Promise.all([fs.resolve(workspace, { signal }), fs.resolve(path, { cwd, signal })])
  if (!fs.contains(root, target)) throw new Error(businessWorkspacePathError)
  // Native resolve permits missing suffixes for new files. An unresolved link is not a writable missing suffix.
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

/** 普通文件与 Office 预览共用 DSH 的物理路径解析；HTML 资源也校验基准文件。 */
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
