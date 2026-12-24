import { directorySegments } from '../../hep-context/contracts/directory-layout-segments.ts'

const sharedPrefix = '@mcp/shared/'
export const lfxCompositionId = new RegExp(`^${directorySegments['flow-id']}$`, 'u')
export const lfxFlowDigest = new RegExp(`^${directorySegments['flow-digest']}$`, 'u')
export const lfxDraftFlowPath = new RegExp(`^(mcp/compositions/${directorySegments['flow-id']})/flow\\.json$`, 'u')
export const lfxFrozenDirectory = new RegExp(`^mcp/compositions/${directorySegments['flow-id']}/versions/${directorySegments['flow-digest']}$`, 'u')

export function lfxPythonModulePath(composition: string, name: string, entry: unknown): string {
  const path = lfxDeclaredSourcePath(composition, name, entry)
  if (!path.endsWith('.py')) throw new Error(`LFX Python 模块需要规范的 .py 相对路径：${name}`)
  return path
}

export function editableLfxPythonModule(composition: string, name: string, entry: unknown) {
  const path = lfxPythonModulePath(composition, name, entry)
  return path.startsWith(composition + '/') && !path.startsWith(composition + '/versions/') ? path : undefined
}

export function lfxDeclaredSourcePath(composition: string, name: string, entry: unknown): string {
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new Error(`LFX 源码或资源登记名无效：${name}`)
  const shared = typeof entry === 'string' && entry.startsWith(sharedPrefix)
  const relative = shared ? entry.slice(sharedPrefix.length) : entry
  if (typeof relative !== 'string'
    || relative.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
    throw new Error(`LFX 源码或资源需要规范的相对路径：${name}`)
  }
  return `${shared ? 'mcp/shared' : composition}/${relative}`
}
