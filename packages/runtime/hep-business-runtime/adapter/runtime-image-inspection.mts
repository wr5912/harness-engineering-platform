import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ImageInfo } from '@harness-engineering-platform/hep-deploy/image'

const execute = promisify(execFile)

export async function readRuntimeImage(reference: string, signal: AbortSignal, environment?: NodeJS.ProcessEnv): Promise<ImageInfo> {
  if (!reference || reference.startsWith('-')) throw new Error('没有可执行的 Runtime 镜像引用；请选择或导入镜像')
  const { stdout } = await execute('docker', ['image', 'inspect', reference, '--format', '{{json .}}'], {
    signal, env: environment, maxBuffer: 128 * 1024,
  })
  let value: { Id: string; Os?: string; Architecture?: string; Size?: number; Created?: string; Config?: { Labels?: Record<string, string> };
    RepoTags?: string[]; RepoDigests?: string[] }
  try { value = JSON.parse(stdout) }
  catch { throw new Error('无法解析 Docker 镜像元数据') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Docker 返回的镜像元数据格式无效')
  return { id: value.Id, arch: value.Architecture, os: value.Os, labels: value.Config?.Labels, repoTags: value.RepoTags ?? undefined,
    ...(value.RepoDigests?.length ? { repoDigests: value.RepoDigests } : {}), size: value.Size, created: value.Created }
}
