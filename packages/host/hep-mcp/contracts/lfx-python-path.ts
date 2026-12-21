const sharedPrefix = '@mcp/shared/'
export const lfxDraftFlowPath = /^(mcp\/compositions\/[a-z0-9-]+)\/flow\.json$/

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
