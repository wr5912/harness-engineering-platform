import { workspaceLocalPath } from '../paths.mts'
import { readDshSourceLock } from '../../runtime/adapters/dsh-container/source-lock.mts'
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createWorkspaceOperation } from '../workspace-scratch.mts'
import { agentCommand } from './agent/process.mts'
import type { AgentPackageHooks } from './agent/types.mts'
import { inspectImageArchive } from './image.mts'
import { sha256Text, type Arch } from './manifest.mts'

export const baseImageArchiveName = 'node-base.tar'
export function baseImageSource(programRoot: string, arch: Arch) {
  if (!['amd64', 'arm64'].includes(arch)) throw new Error('基础镜像只支持 amd64/arm64')
  const reference = readDshSourceLock(programRoot).node_base
  const digest = typeof reference === 'string' ? /^(?!-)[^\s@]+@(sha256:[0-9a-f]{64})$/.exec(reference)?.[1] : undefined
  if (typeof reference !== 'string' || !reference) throw new Error('source.lock.json 未提供可供 Docker 使用的 node_base')
  if (!digest) console.warn('base-image warning: node_base 未声明固定摘要，继续使用配置的镜像引用')
  return { reference, digest, cache: workspaceLocalPath(programRoot, 'base-images', arch, digest?.slice(7) ?? sha256Text(reference)) }
}

export function cachedBaseImage(programRoot: string, arch: Arch): string | undefined {
  const source = baseImageSource(programRoot, arch), archive = join(source.cache, baseImageArchiveName)
  if (!existsSync(archive)) return undefined
  inspectImageArchive(archive, source.reference, arch)
  return archive
}

/** 保存原始 OCI 根摘要和目标平台；不修改 tag，不在导入端依赖网络查询。 */
export async function prepareBaseImageResources(programRoot: string, arch: Arch, output: string, hooks: AgentPackageHooks & {
  sourceDirectory?: string; offline?: boolean; command?: typeof agentCommand
} = {}) {
  hooks.signal?.throwIfAborted()
  const source = baseImageSource(programRoot, arch), directory = resolve(output), archive = join(directory, baseImageArchiveName)
  if (existsSync(archive)) {
    try {
      const info = inspectImageArchive(archive, source.reference, arch)
      return { reference: source.reference, arch: info.arch ?? arch, archive, id: info.id }
    } catch { hooks.signal?.throwIfAborted(); /* 新资源完整核对之前保留原缓存。 */ }
  }
  if (hooks.offline && !hooks.sourceDirectory) throw new Error(`离线准备缺少固定 linux/${arch} 基础镜像；请指定 base-image-source-directory`)
  mkdirSync(directory, { recursive: true })
  const staging = createWorkspaceOperation(programRoot, 'node-base-image', directory)
  const partial = join(staging, baseImageArchiveName)
  const command = hooks.command ?? agentCommand
  try {
    if (hooks.sourceDirectory) copyFileSync(join(hooks.sourceDirectory, baseImageArchiveName), partial)
    else {
      const save = async () => {
        await command('docker', ['save', '-o', partial, source.reference], { signal: hooks.signal })
        return inspectImageArchive(partial, source.reference, arch)
      }
      try { await save() }
      catch {
        hooks.signal?.throwIfAborted()
        await command('docker', ['pull', '--platform', `linux/${arch}`, source.reference], { signal: hooks.signal })
        await save()
      }
    }
    hooks.signal?.throwIfAborted()
    const info = inspectImageArchive(partial, source.reference, arch)
    renameSync(partial, archive)
    return { reference: source.reference, arch: info.arch ?? arch, archive, id: info.id }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
