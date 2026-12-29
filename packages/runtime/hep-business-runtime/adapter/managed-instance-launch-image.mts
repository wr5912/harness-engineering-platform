import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { verifyRuntimeDshVersion } from './instance-execution.mts'
import { managedInstanceTargetFromRegistration } from './managed-instance-target.mts'
import { readRuntimeImage } from './runtime-image-inspection.mts'
import { IMAGE_LABEL_KEY, selectedWorkspaceImage } from './source-contract.mts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'

type Json = Record<string, unknown>
type ImageInput = { action: 'select' | 'verify'; dataRoot: string; current?: Json; contract?: Json; explicit?: Json; override?: Json; replace?: boolean }
type ImageReferencesInput = { action: 'references'; dataRoot: string; lockDescriptor: number }
const execute = promisify(execFile)
const immutableImage = /^sha256:[a-f0-9]{64}$/
const probeTimeout = 300_000
const present = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined
const hostPlatform = () => 'linux/' + (process.arch === 'arm64' ? 'arm64' : 'amd64')

function registeredRuntimeImage(current: Json) {
  const imageId = present(current.image_id), platform = present(current.image_platform)
  if (!imageId) return {}
  return { local_image_tag: present(current.image_tag) ?? imageId, image_id: imageId,
    build_fingerprint: present(current.image_build_fingerprint) ?? '', ...(platform ? { platform } : {}) }
}

export function selectLaunchRuntimeImage({ dataRoot, current, contract, explicit }: Pick<ImageInput, 'dataRoot' | 'current' | 'contract' | 'explicit'>) {
  const selected: Json = current ? registeredRuntimeImage(current) : contract?.mcp_fixture ? {} : selectedWorkspaceImage(dataRoot)
  if (present(explicit?.image_id) && explicit?.image_id !== selected.image_id) delete selected.workspace_default
  return { ...selected, ...explicit }
}

function launchImageRequest(contract: Json, override?: Json) {
  const image = { ...contract.image as Json, ...override }
  const expectedId = present(image.image_id) ?? present(image.id)
  const tag = present(image.local_image_tag) ?? expectedId
  return { tag, expectedId, reference: expectedId ?? tag, fingerprint: present(image.build_fingerprint),
    targetPlatform: present(image.platform), workspaceDefault: Boolean(image.workspace_default) }
}

function describeImageFailure(requested: ReturnType<typeof launchImageRequest>, error: unknown, expired: boolean) {
  if (expired) return 'Docker 镜像查询超时，请检查 Docker 服务后重试。'
  const failure = error as NodeJS.ErrnoException & { stderr?: string }
  if (failure.code === 'ENOENT') return '未找到 Docker 命令，请检查平台服务器上的 Docker 安装。'
  if (failure.code === 'EACCES') return '没有访问 Docker 的权限，请检查平台服务账号的 Docker 权限。'
  if (typeof failure.code === 'number') {
    const detail = redactInstanceText(failure.stderr?.trim() || 'Docker 未返回具体原因').slice(-400)
    return `无法查询标准 Runtime 镜像 ${requested.tag}（docker image inspect 退出码 ${failure.code}）：${detail}；请检查 Docker 服务、访问权限及镜像是否已导入`
  }
  return `无法读取 Docker 镜像 ${requested.tag}：${redactInstanceText(failure.message).slice(-400)}`
}

async function observedLaunchImage(requested: ReturnType<typeof launchImageRequest>) {
  const signal = AbortSignal.timeout(probeTimeout)
  if (!requested.reference || requested.reference.startsWith('-')) throw new Error('没有可执行的 Runtime 镜像引用；请选择或导入镜像')
  try { return await readRuntimeImage(requested.reference, signal, composeProcessEnvironment()) }
  catch (error) { throw new Error(describeImageFailure(requested, error, signal.aborted)) }
}

function launchImageNotes(requested: ReturnType<typeof launchImageRequest>, image: Awaited<ReturnType<typeof readRuntimeImage>>) {
  const { expectedId, tag, fingerprint, targetPlatform } = requested
  const actual = image.labels?.[IMAGE_LABEL_KEY] ?? '', platform = `${image.os ?? 'None'}/${image.arch ?? 'None'}`
  const validId = immutableImage.test(image.id)
  if (requested.workspaceDefault && (!validId || image.id !== expectedId)) throw new Error('平台默认 Runtime 镜像 ID 不符，请重新登记。')
  const host = hostPlatform()
  if (requested.workspaceDefault && (targetPlatform !== host || platform !== host)) {
    throw new Error(`平台默认 Runtime 镜像架构不符：本机 ${host}，登记 ${targetPlatform ?? '缺失'}，实际 ${platform}。`)
  }
  if (requested.workspaceDefault && (!fingerprint || !immutableImage.test(fingerprint) || actual !== fingerprint)) {
    throw new Error('平台默认 Runtime 镜像构建指纹与工作区登记不符，请导入锁定的镜像归档并重新核对。')
  }
  const warnings: string[] = []
  if (!validId) warnings.push(`镜像 ${tag} 的 ID 格式未识别：${image.id ?? 'None'}；继续使用实际引用。`)
  if (fingerprint && actual !== fingerprint) {
    const legacy = image.labels?.['org.ai-agent-harness.dsh.image-build-fingerprint']
    const detail = legacy && !actual ? `；镜像记录使用 org.ai-agent-harness.dsh.image-build-fingerprint=${legacy}` : ''
    warnings.push(`镜像 ${tag} 的构建指纹不匹配（标签 ${IMAGE_LABEL_KEY}，期望 ${fingerprint}，实际 ${actual || '缺失'}）${detail}；继续使用当前所选镜像。`)
  }
  if (targetPlatform && platform !== targetPlatform) warnings.push(`镜像 ${tag} 平台记录不同（期望 ${targetPlatform}，实际 ${platform}），继续执行。`)
  if (expectedId && expectedId !== image.id) warnings.push(`镜像 ${tag} ID 记录不同（期望 ${expectedId}，实际 ${image.id}），使用实际 ID。`)
  return { identity: { image_tag: tag, image_id: image.id, image_ref: validId ? image.id : tag, image_build_fingerprint: actual,
    platform, role: image.labels?.['io.hep.runtime-role'] ?? null }, warnings }
}

async function activeImage(dataRoot: string, current: Json) {
  const name = present(current.name)
  if (!name) return { failed: true }
  const { project } = managedInstanceTargetFromRegistration(dataRoot, name, current)
  const options = { timeout: probeTimeout, maxBuffer: 128 * 1024, env: composeProcessEnvironment(), encoding: 'utf8' as const }
  try {
    const { stdout } = await execute('docker', ['ps', '--filter', `label=com.docker.compose.project=${project}`,
      '--filter', 'label=com.docker.compose.service=dsh', '--format', '{{.ID}}'], options)
    const id = stdout.trim().split('\n')[0]
    if (!id) return { failed: false }
    if (!/^[a-f0-9]{12,64}$/.test(id)) return { failed: true }
    const observed = await execute('docker', ['inspect', '--format', '{{.Image}}', id], options)
    const image = observed.stdout.trim()
    return immutableImage.test(image) ? { failed: false, image } : { failed: true }
  } catch { return { failed: true } }
}

export async function validateLaunchRuntimeImage(programRoot: string, { dataRoot, contract = {}, current, override, replace }: ImageInput) {
  const requested = launchImageRequest(contract, override)
  const image = await observedLaunchImage(requested)
  const { identity, warnings } = launchImageNotes(requested, image)
  const standalone = Boolean(contract.native_mcp || current?.native_mcp)
  const { role } = identity
  if (standalone && role !== null && role !== 'standalone') throw new Error('原生 MCP 分组需要 standalone Runtime；请选择支持独立启动的镜像。')
  const scope = requested.workspaceDefault || standalone && !role ? role === 'managed' ? 'managed' : role === 'standalone' ? 'standalone' : 'standard' : 'cli'
  verifyRuntimeDshVersion(identity.image_id, readDshSourceLock(programRoot).cli_version, composeProcessEnvironment(), scope)
  for (const note of warnings) console.warn('dsh-dev warning: ' + redactInstanceText(note).slice(-800))
  if (current) {
    const active = await activeImage(dataRoot, current)
    if (active.failed) console.warn(`dsh-dev warning: 未取得实例 ${current.name} 当前镜像记录，继续执行。`)
    if (active.image && active.image !== identity.image_id && !replace) {
      console.warn(`实例 ${current.name} 当前运行镜像为 ${active.image}，与待启动镜像 ${identity.image_id} 不同；继续执行所请求的实例操作。`)
    }
  }
  return identity
}

async function launchImageOperation(program: string, request: ImageInput | ImageReferencesInput) {
  if (request.action === 'select') return selectLaunchRuntimeImage(request)
  if (request.action === 'verify') return validateLaunchRuntimeImage(program, request)
  if (request.action === 'references') {
    const { synchronizeInheritedRuntimeImageReferences } = await import('@harness-engineering-platform/hep-deploy/runtime-image')
    return synchronizeInheritedRuntimeImageReferences(program, request.dataRoot, request.lockDescriptor)
  }
  throw new Error('未知的实例启动镜像操作')
}

if (import.meta.main) {
  try {
    const request = JSON.parse(readFileSync(0, 'utf8')) as ImageInput | ImageReferencesInput
    const program = resolve(import.meta.dirname, '../../../..')
    const result = await launchImageOperation(program, request)
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error('DSH_STARTUP_IMAGE_ERROR:' + redactInstanceText((error as Error).message))
    process.exitCode = 1
  }
}
