import { lstatSync, readdirSync, realpathSync, statfsSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { ownsPort } from './platform-lifecycle.mts'
import { bundlePaths } from './bundle-layout.mts'
import type { InstallationLocation } from './installation-files.mts'
import type { FileEntry, Manifest } from './manifest.mts'
import { bundledPlatformArchiveProof } from './runtime-image-archive.mts'
import type { DockerState } from './installation-docker.mts'
import type { HostState } from './installation-host.mts'
import type { InstallOptions } from './install.mts'

const below = (path: string, directory: string) => path === directory || path.startsWith(directory + '/')
type InstallRoots = InstallationLocation['roots']
type Root = InstallRoots[number]['id']
type MediaFile = Pick<FileEntry, 'path' | 'type'> & { bytes?: number }
type InstallStorageOptions = Pick<InstallOptions, 'bundleRoot' | 'skipImage'>
type Volume = { paths: string[]; requiredBytes: number; availableBytes: number }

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

function* unpackedMedia(root: string, path = ''): Generator<MediaFile> {
  // 手工解包后允许编辑普通资产，按安装时实际存在的文件计量。
  for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
    const file = path ? path + '/' + entry.name : entry.name
    if (entry.isDirectory()) yield* unpackedMedia(root, file)
    else if (entry.isFile()) yield { path: file, type: 'file', bytes: lstatSync(join(root, file)).size }
  }
}

function sumInstallationPayload(roots: InstallRoots, options: InstallStorageOptions, manifest: Manifest) {
  const required = new Map(roots.map(root => [root.id, 0]))
  const bundled = required.has('workspace')
  for (const file of installationPayload(manifest, options.skipImage, unpackedMedia(options.bundleRoot))) {
    const target = bundled ? 'workspace' : file.root
    const current = required.get(target)
    if (current !== undefined) required.set(target, current + (file.bytes ?? 0))
  }
  return required
}

function filesystemForTarget(path: string) {
  for (let existing = path; ; existing = dirname(existing)) {
    const info = lstatSync(existing, { throwIfNoEntry: false })
    if (!info) continue
    if (!info.isDirectory() || realpathSync(existing) !== existing) throw new Error(`安装目标须位于实体目录：${existing}`)
    const fs = statfsSync(existing)
    return { device: info.dev, availableBytes: fs.bavail * fs.bsize }
  }
}

function reclaimableBytes(path: string, device: number): number {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry || entry.dev !== device) return 0
  if (entry.isDirectory()) return readdirSync(path).reduce((sum, name) => sum + reclaimableBytes(join(path, name), device), 0)
  // 稀疏文件按分配块计量，留有其他硬链接的文件不会在清除本目录后释放。
  return entry.isFile() && entry.nlink === 1 ? entry.blocks * 512 : 0
}

/** 按随包内容估算各目标盘的写入量。仅覆盖安装可以计入待清除文件的空间。 */
export function installationDiskBudget(roots: InstallRoots, options: InstallStorageOptions, manifest: Manifest,
  { reclaimExisting = false, action = '安装' } = {}) {
  const required = sumInstallationPayload(roots, options, manifest)
  const devices = new Map<number, Volume>()
  for (const root of roots) {
    const { device, availableBytes } = filesystemForTarget(root.path)
    const volume = devices.get(device) ?? { paths: [], requiredBytes: 0, availableBytes }
    volume.paths.push(root.path)
    volume.requiredBytes += required.get(root.id) ?? 0
    volume.availableBytes = Math.min(volume.availableBytes, availableBytes)
    devices.set(device, volume)
  }
  return [...devices].map(([device, volume]) => {
    const reclaimedBytes = reclaimExisting && volume.requiredBytes > volume.availableBytes
      ? volume.paths.reduce((sum, path) => sum + reclaimableBytes(path, device), 0) : 0
    if (volume.requiredBytes > volume.availableBytes + reclaimedBytes) {
      throw new Error(`${action}目标空间不足：${volume.paths.join('、')} 随包内容估算需要 ${volume.requiredBytes} 字节，当前可用 ${volume.availableBytes} 字节，可回收 ${reclaimedBytes} 字节`)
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
