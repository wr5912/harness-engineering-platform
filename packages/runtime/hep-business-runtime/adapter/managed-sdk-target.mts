import { execFile } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { inspectImage } from '@harness-engineering-platform/hep-deploy/image'
import { tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { ensureDirectory, initInstanceWorkspace, requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { InstanceRegistry, businessSourceIdentity, instanceBelongsToWorkspace, instancesRoot, workspaceDescriptor } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { verifyRuntimeDshVersion } from './instance-execution.mts'
import { acquireManagedInstanceLock } from './managed-instance-host-lock.mts'
import { managedProjectName, readManagedLaunchRegistration, scopedManagedProject, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { runtimeRoleLabel } from './runtime-role.mts'
import { imageFingerprintLabel as IMAGE_LABEL_KEY, selectedWorkspaceImage, workspaceRuntimeImageProblem } from './runtime-image-inspection.mts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'

type Json = Record<string, any>
const readDocker = promisify(execFile)
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function assertExistingSdk(name: string, dataRoot: string, manifest: Json, source: Json, home: string, hasControl: boolean) {
  if (manifest.profile !== 'sdk') throw new Error('同名实例使用 Web Profile，请为 SDK 使用新的实例名')
  if (!instanceBelongsToWorkspace(dataRoot, manifest) || (manifest.name && manifest.name !== name)) {
    throw new Error(`实例 ${name} 不属于当前工作区或缺少可确认的迁移来源`)
  }
  const [previousAgent, previousVariant] = businessSourceIdentity(manifest.source_id)
  const [nextAgent, nextVariant] = businessSourceIdentity(source.source_id)
  if (previousAgent !== nextAgent || previousVariant !== nextVariant || (manifest.agent_id ?? previousAgent) !== (source.agent_id ?? nextAgent)
    || manifest.mode !== 'verification' || manifest.mounts?.analysis_workspace != null) {
    throw new Error(`实例 ${name} 已存在且来源/模式不同或归因 Run 不同，请改用新的实例名`)
  }
  if (manifest.business_control != null && !hasControl) throw new Error('此实例已登记业务控制，受控 SDK 尚未接入 R02 控制通道')
  if (manifest.business_control == null && hasControl) throw new Error('当前 SDK 实例没有可使用的控制登记')
  const pending = manifest.sdk_registration_pending === true && manifest.status === 'stopped'
    && manifest.sdk_operation_id === undefined && manifest.business_control != null
  const storedHome = stat(home)
  if (manifest.home_directory !== home || (!storedHome && !pending)
    || storedHome && (!storedHome.isDirectory() || realpathSync(home) !== home)) {
    throw new Error('既有 SDK 实例缺少 HOME 登记或路径不一致；拒绝创建空 HOME 替代')
  }
}

async function dockerInstances(filters: string[], options: { stopped: boolean; signal: AbortSignal }) {
  const args = ['ps', ...(options.stopped ? ['-a'] : []), ...filters.flatMap(filter => ['--filter', filter]), '--format', '{{.ID}}']
  const { stdout } = await readDocker('docker', args, { encoding: 'utf8', env: composeProcessEnvironment(),
    maxBuffer: 1024 * 1024, timeout: 300_000, signal: options.signal })
  return Boolean(stdout.trim())
}

function lockSdk(directory: string) {
  mkdirSync(directory, { recursive: true })
  const fd = openSync(join(directory, 'sdk.lock'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_CREAT, 0o600)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1) throw new Error('SDK 实例锁文件归属无法确认')
    if (!tryConfigLock(fd)) throw new Error('此 SDK 实例已有执行，等待完成或停止后再试')
    return () => closeSync(fd)
  } catch (error) { closeSync(fd); throw error }
}

async function verifyNewSdkTarget(name: string, project: string, container: string, home: string, hasControl: boolean, signal: AbortSignal) {
  if (hasControl) throw new Error('受控 SDK 须使用已登记的实例')
  const results = await Promise.all([
    dockerInstances(['label=com.docker.compose.project=' + project], { stopped: true, signal }),
    dockerInstances(['name=^/' + container + '$'], { stopped: true, signal }),
  ])
  if (results.some(Boolean)) throw new Error(`Docker 中已存在同名项目或容器 ${name}，但当前工作区没有对应登记`)
  if (stat(home) && !stat(home)?.isDirectory()) throw new Error('实例 HOME 必须是实体目录')
}

function prepareManagedSdkWorkspace(program: string, dataRoot: string, directory: string, name: string, source: Json) {
  if (source.harness_schema_version !== '3.0') return
  const root = requirePlatformLayout(program, dataRoot)
  if (directory !== join(dataRoot, '.hep/state/instances', name)) throw new Error('原生托管实例必须使用目录合同中的实例根')
  const seed = source.harness_runtime?.project_workspace?.path
  const candidate = source.candidate_source_root
  if (seed !== undefined && (typeof candidate !== 'string' || !isAbsolute(candidate))) throw new Error('SDK 项目种子缺少有效的固定来源')
  initInstanceWorkspace(root, name, seed === undefined ? {} : { seed: join(candidate, seed) })
  ensureDirectory(root, relative(root, managedRuntimeFileRoot(directory, source.harness_schema_version, 'sdk')))
}

export async function bindManagedSdkTarget(program: string, dataRoot: string, name: string, source: Json, signal: AbortSignal,
  { hasControl = false, createOnly = false } = {}) {
  const directory = join(instancesRoot(dataRoot), name)
  const home = join(directory, 'dsh-home')
  const registry = new InstanceRegistry(program, dataRoot)
  const releaseHost = await acquireManagedInstanceLock(120_000, signal)
  try {
    if (stat(directory) && !stat(directory)?.isDirectory()) throw new Error('SDK 实例目录必须为实体目录')
    const manifest = readManagedLaunchRegistration(registry, directory, name)
    if (createOnly && manifest) throw new Error(`实例 ${name} 已有登记；请使用其他实例名`)
    const workspace = workspaceDescriptor(dataRoot)
    const project = manifest ? managedProjectName(name, manifest.project, workspace?.id) : scopedManagedProject(name, workspace?.id)
    const container = project === 'dsh-dev-' + name ? name : project + '-dsh'
    if (manifest) {
      assertExistingSdk(name, dataRoot, manifest, source, home, hasControl)
      await verifyManagedDockerRegistration({ directory, name, project, manifest, file: join(directory, 'compose.yaml'),
        dataRoot, legacyRoots: workspace?.legacyRoots ?? [] }, signal)
    } else await verifyNewSdkTarget(name, project, container, home, hasControl, signal)
    signal.throwIfAborted()
    prepareManagedSdkWorkspace(program, dataRoot, directory, name, source)
    return { directory, home, manifest, workspace: workspace?.id ?? null, project, container, registry, release: lockSdk(directory) }
  } finally { releaseHost() }
}

export async function ensureSdkContainerStopped(project: string, signal: AbortSignal) {
  if (await dockerInstances(['label=com.docker.compose.project=' + project, 'label=com.docker.compose.service=dsh'], { stopped: false, signal })) {
    throw new Error('此实例容器仍在运行或无法确认状态，未启动另一执行')
  }
}

function sdkImageSelection(source: Json, dataRoot: string, program: string, manifest?: Json) {
  const recorded = manifest?.image_id ? { image_id: manifest.image_id, local_image_tag: manifest.image_tag || manifest.image_id,
    build_fingerprint: manifest.image_build_fingerprint || '', ...(manifest.image_platform ? { platform: manifest.image_platform } : {}) } : {}
  return { ...source.image, ...(manifest?.image_id ? recorded : selectedWorkspaceImage(dataRoot, program)) }
}

export function verifyManagedSdkImage(program: string, dataRoot: string, source: Json, manifest: Json | undefined, signal: AbortSignal) {
  const selection = sdkImageSelection(source, dataRoot, program, manifest)
  const tag = selection.local_image_tag || selection.image_id
  signal.throwIfAborted()
  const image = inspectImage(selection.image_id || tag)
  const platform = `${image.os}/${image.arch}`, fingerprint = image.labels?.[IMAGE_LABEL_KEY]
  const role = image.labels?.[runtimeRoleLabel]
  if (selection.workspace_default) {
    const issue = workspaceRuntimeImageProblem(image, { id: selection.image_id, platform: selection.platform, fingerprint: selection.build_fingerprint })
    if (issue) throw new Error(issue)
  }
  const scope = selection.workspace_default ? role === 'managed' ? 'managed' : role === 'standalone' ? 'standalone' : 'standard' : 'cli'
  verifyRuntimeDshVersion(image.id, String(readDshSourceLock(program).cli_version), composeProcessEnvironment(), scope)
  if (selection.build_fingerprint && selection.build_fingerprint !== fingerprint) console.error(`dsh-dev warning: 镜像 ${tag} 的构建指纹不匹配；继续使用当前所选镜像`)
  if (selection.platform && selection.platform !== platform) console.error(`dsh-dev warning: 镜像 ${tag} 平台记录不同，继续执行`)
  if (selection.image_id && selection.image_id !== image.id) console.error(`dsh-dev warning: 镜像 ${tag} ID 记录不同，使用实际 ID`)
  return { image_id: image.id, image_tag: tag, image_build_fingerprint: fingerprint ?? null, platform }
}
