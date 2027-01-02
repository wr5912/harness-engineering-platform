import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { ImageInfo } from '@harness-engineering-platform/hep-deploy/image'
import { hasPlatformInstallation, requireInstalledPlatformGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'
import { defaultProgramRoot, workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { nativeImagePlatform } from './image-identity.mts'

const execute = promisify(execFile)
export const imageFingerprintLabel = 'org.harness-engineering-platform.dsh.image-build-fingerprint'
const digest = /^sha256:[a-f0-9]{64}$/u

type WorkspaceRuntime = { image_id: string; local_image_tag: string; build_fingerprint: string; platform: string; workspace_default: true }

function runtimeRegistry(dataRoot: string) {
  const path = workspaceLocalPath(dataRoot, 'artifacts/runtime-images/registry.json')
  try {
    const value = readStrictJson(path)
    if (value?.schemaVersion !== 1) throw new Error('不支持的登记版本')
    return value.selected as { id?: string; tag?: string; arch?: string; fingerprint?: string } | undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('无法读取工作区 Runtime 镜像登记，请重新核对。', { cause: error })
  }
}

/** 实例、评测和可用性检查共用工作区登记。安装站点缺少覆盖登记时使用安装介质锁定的镜像。 */
export function selectedWorkspaceImage(dataRoot: string, programRoot = defaultProgramRoot()): WorkspaceRuntime | Record<string, never> {
  const selected = runtimeRegistry(dataRoot)
  if (selected !== undefined) {
    const { id, tag, arch, fingerprint } = selected ?? {}
    if (typeof id !== 'string' || !digest.test(id) || typeof fingerprint !== 'string' || !digest.test(fingerprint)
      || (arch !== 'amd64' && arch !== 'arm64')) throw new Error('工作区 Runtime 镜像登记缺少有效的镜像 ID、架构或构建指纹。')
    return { image_id: id, local_image_tag: typeof tag === 'string' && tag ? tag : id,
      build_fingerprint: fingerprint, platform: `linux/${arch}`, workspace_default: true }
  }
  if (!hasPlatformInstallation(programRoot)) return {}
  const installed = requireInstalledPlatformGeneration(programRoot, dataRoot).runtime
  if (!installed) throw new Error('当前安装回执缺少已锁定的 Runtime 镜像。')
  return { image_id: installed.id, local_image_tag: installed.id, build_fingerprint: installed.fingerprint,
    platform: nativeImagePlatform(), workspace_default: true }
}

export function workspaceRuntimeImageProblem(image: ImageInfo, expected: { id?: string; platform?: string; fingerprint?: string }) {
  if (!digest.test(image.id) || image.id !== expected.id) return '平台默认 Runtime 镜像 ID 不符，请重新登记。'
  const host = nativeImagePlatform()
  const platform = `${image.os ?? 'None'}/${image.arch ?? 'None'}`
  if (expected.platform !== host || platform !== host) {
    return `平台默认 Runtime 镜像架构不符：本机 ${host}，登记 ${expected.platform ?? '缺失'}，实际 ${platform}。`
  }
  if (!expected.fingerprint || !digest.test(expected.fingerprint) || image.labels?.[imageFingerprintLabel] !== expected.fingerprint) {
    return '平台默认 Runtime 镜像构建指纹与工作区登记不符，请导入锁定的镜像归档并重新核对。'
  }
}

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
