import { lstatSync, readdirSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { dirname, join, relative } from 'node:path'
import { inspectPersonalWorktrees } from './installation-repositories.mts'
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'
import { ownsPort } from './platform-lifecycle.mts'
import { bundlePaths } from './bundle-layout.mts'
import type { InstallationLocation } from './installation-files.mts'
import type { FileEntry, Manifest } from './manifest.mts'
import { verifyManagerWorkspaceMount } from './manager-workspace-mount.mts'
import { bundledPlatformArchiveProof } from './runtime-image-archive.mts'
import { dataStateSources, programStateSource, type StateCopySource } from './state.mts'
import { managerStateSources } from './workspace.mts'
import type { DockerState } from './installation-docker.mts'
import type { HostState } from './installation-host.mts'
import type { InstallOptions } from './install.mts'
import { filesystemCapacity, volumeBudgets } from './storage-capacity.mts'

const below = (path: string, directory: string) => path === directory || path.startsWith(directory + '/')
type InstallRoots = InstallationLocation['roots']
type Root = InstallRoots[number]['id']
type MediaFile = Pick<FileEntry, 'path'> & { type: FileEntry['type'] | 'directory'; bytes?: number }
type InstallStorageOptions = Pick<InstallOptions, 'bundleRoot' | 'skipImage'>
type Volume = { paths: string[]; requiredBytes: number; availableBytes: number }
type StorageTarget = { allocationUnit: number; volume: Volume }
type PreservedState = NonNullable<InstallOptions['preserveFrom']> & { managerWorkspace?: string }
type StateDemand = StateCopySource & { root: Root; replacedMedia?: string; bundledBytes: number }

export function verifyInstallationManagerMount(options: Pick<InstallOptions, 'start'>, manifest: Manifest) {
  // 控制仓恢复后，manager-workspace 位于它的 Git 工作树中。
  if (options.start && manifest.workspace?.repositories.some(repo => repo.name === 'control')) verifyManagerWorkspaceMount()
}

function payloadRoot(path: string): Root | undefined {
  if (path === bundlePaths.manifest) return 'program'
  if (below(path, bundlePaths.offline) || below(path, bundlePaths.program) || below(path, bundlePaths.hostResources)) return 'program'
  if (below(path, bundlePaths.repositories)) {
    const name = path.slice(bundlePaths.repositories.length + 1)
    if (/^program\.bundle(?:\.shallow)?$/u.test(name)) return 'program'
    if (/^data\.bundle(?:\.shallow)?$/u.test(name)) return 'data'
    return 'workspace'
  }
  if (below(path, bundlePaths.install)) return undefined
  return below(path, bundlePaths.data) ? 'data' : 'workspace'
}

function* recordedMedia(manifest: Manifest): Generator<MediaFile> {
  yield* manifest.files
  yield { path: bundlePaths.manifest, type: 'file' }
}

/** 按安装目标计量随包内容，包含供后续独立出包复用的原始 Runtime 和宿主资源。 */
export function* installationPayload(manifest: Manifest, skipImage = false, files: Iterable<MediaFile> = recordedMedia(manifest)) {
  const archive = !skipImage ? bundledPlatformArchiveProof(manifest.image, manifest.files)?.archive : undefined
  for (const entry of files) {
    const root = payloadRoot(entry.path)
    if (root) yield { ...entry, root }
    if (entry.path === archive) yield { ...entry, root: 'data' as const }
  }
}

function* copyTreeEntries(root: string, filter?: StateCopySource['filter'], path = ''): Generator<MediaFile> {
  const file = join(root, path)
  if (filter && !filter(file)) return
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info?.isDirectory()) {
    yield { path, type: 'directory' }
    for (const name of readdirSync(file)) yield* copyTreeEntries(root, filter, join(path, name))
  } else if (info?.isFile() || info?.isSymbolicLink()) {
    yield { path, type: info.isFile() ? 'file' : 'symlink', bytes: info.size }
  }
}

function allocatedBytes(entry: MediaFile, unit: number) {
  return entry.type === 'directory' ? unit : Math.ceil((entry.bytes ?? 0) / unit) * unit
}

function preservedStateDemands(previous: PreservedState | undefined, bundled: boolean): StateDemand[] {
  if (!previous) return []
  const program = programStateSource(previous.prefix)
  const demands: StateDemand[] = dataStateSources(previous.dataRoot).map(entry => ({
    ...entry, root: 'data', replacedMedia: join(bundlePaths.data, entry.path), bundledBytes: 0,
  }))
  if (program) demands.push({ ...program, root: 'program', replacedMedia: join(bundlePaths.program, program.path), bundledBytes: 0 })
  if (bundled && previous.managerHome) {
    demands.push(...managerStateSources(previous.managerHome, 'update').map(entry => ({ ...entry, root: 'workspace' as const, bundledBytes: 0 })))
  }
  if (bundled && previous.managerWorkspace) demands.push({
    root: 'workspace', path: managerTasksRelativePath, source: join(previous.managerWorkspace, managerTasksRelativePath), bundledBytes: 0,
  })
  if (bundled && previous.managerWorkspace) {
    const personal = inspectPersonalWorktrees(previous.dataRoot)
    for (const repository of personal?.repositories ?? []) {
      const path = join(dirname(bundlePaths.business), relative(previous.managerWorkspace, repository.path))
      demands.push({ root: 'workspace', path, source: repository.path, replacedMedia: path, bundledBytes: 0 })
    }
  }
  return demands
}

function estimateInstallationWrites(targets: Map<Root, StorageTarget>, options: InstallStorageOptions, manifest: Manifest,
  previous?: PreservedState) {
  const bundled = targets.get('workspace')
  const demands = preservedStateDemands(previous, Boolean(bundled))
  const replacements = demands.filter(entry => entry.replacedMedia !== undefined)
  // 按解包后实际存在的目录和文件计量，普通资产可能已在介质中调整。
  for (const entry of installationPayload(manifest, options.skipImage, copyTreeEntries(options.bundleRoot))) {
    const target = bundled ?? targets.get(entry.root)
    if (!target) continue
    const bytes = allocatedBytes(entry, target.allocationUnit)
    const replaced = replacements.find(copy => below(entry.path, copy.replacedMedia!))
    if (replaced) replaced.bundledBytes += bytes
    else target.volume.requiredBytes += bytes
  }
  for (const copy of demands) {
    const target = bundled ?? targets.get(copy.root)
    if (!target) continue
    let copied = 0
    for (const entry of copyTreeEntries(copy.source, copy.filter)) copied += allocatedBytes(entry, target.allocationUnit)
    // 安装器先移除介质中的同一状态目录，再恢复现场副本。
    target.volume.requiredBytes += Math.max(copy.bundledBytes, copied)
  }
}

function reclaimableBytes(path: string, device: number): number {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry || entry.dev !== device) return 0
  if (entry.isDirectory()) return readdirSync(path).reduce((sum, name) => sum + reclaimableBytes(join(path, name), device), 0)
  // 稀疏文件按分配块计量，留有其他硬链接的文件不会在清除本目录后释放。
  return entry.isFile() && entry.nlink === 1 ? entry.blocks * 512 : 0
}

/** 按目标文件系统估算新安装和现场状态副本的写入量。覆盖安装可计入待清除文件。 */
export function installationDiskBudget(roots: InstallRoots, options: InstallStorageOptions, manifest: Manifest,
  { reclaimExisting = false, action = '安装', preserveFrom }: { reclaimExisting?: boolean; action?: string; preserveFrom?: PreservedState } = {}) {
  const targets = new Map<Root, StorageTarget>()
  for (const root of roots) {
    const { allocationUnit, availableBytes } = filesystemCapacity(root.path)
    const volume = { paths: [root.path], requiredBytes: 0, availableBytes }
    targets.set(root.id, { allocationUnit, volume })
  }
  estimateInstallationWrites(targets, options, manifest, preserveFrom)
  const demands = roots.map(root => ({ path: root.path, bytes: targets.get(root.id)!.volume.requiredBytes, entries: 0 }))
  return volumeBudgets(demands).map(({ device, paths, requiredBytes, availableBytes }) => {
    const volume = { paths, requiredBytes, availableBytes }
    const reclaimedBytes = reclaimExisting && volume.requiredBytes > volume.availableBytes
      ? volume.paths.reduce((sum, path) => sum + reclaimableBytes(path, device), 0) : 0
    if (volume.requiredBytes > volume.availableBytes + reclaimedBytes) {
      throw new Error(`${action}目标空间不足：${volume.paths.join('、')} 预计写入 ${volume.requiredBytes} 字节，当前可用 ${volume.availableBytes} 字节，可回收 ${reclaimedBytes} 字节`)
    }
    return { ...volume, reclaimedBytes }
  })
}

async function listenerAvailable(host: string, port: number) {
  const server = createServer()
  try {
    await once(server.listen({ host, port, exclusive: true }), 'listening')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return false
    throw error
  } finally {
    if (server.listening) await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()))
  }
}

export async function verifyRequestedPorts(options: InstallOptions, hostState: HostState, dockerState: DockerState) {
  if (!options.start || !options.host) return
  const host = options.host, ports = [options.port, ...(options.gatewayPort === undefined ? [] : [options.gatewayPort])]
  if (new Set(ports).size !== ports.length) throw new Error('平台和业务网关须使用不同监听端口')
  const pid = hostState.platform?.pid
  for (const port of ports) {
    if (await listenerAvailable(host, port)) continue
    const ownedPlatform = pid && (ownsPort(pid, host, port) || ownsPort(pid, '0.0.0.0', port)
      || hostState.platform?.host && ownsPort(pid, hostState.platform.host, port))
    const ownedContainer = dockerState.containers.some(container => Object.values(container.ports ?? {}).flat().some(binding =>
      binding && Number(binding.HostPort) === port && (binding.HostIp === host || binding.HostIp === '0.0.0.0' || host === '0.0.0.0')))
    if (!ownedPlatform && !ownedContainer) throw new Error(`监听 ${host}:${port} 由当前安装之外的服务使用`)
  }
}
