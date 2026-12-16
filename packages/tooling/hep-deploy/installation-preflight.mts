import { lstatSync, statfsSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { ownsPort } from './platform-lifecycle.mts'
import { bundlePaths } from './bundle-layout.mts'
import { pathBytes, type InstallationLocation } from './installation-files.mts'
import { safeRelative } from './fsutil.mts'
import type { FileEntry } from './manifest.mts'
import type { DockerState } from './installation-docker.mts'
import type { HostState } from './installation-host.mts'
import type { InstallOptions } from './install.mts'

const below = (path: string, directory: string) => path === directory || path.startsWith(directory + '/')

function payloadRoot(path: string) {
  if (below(path, bundlePaths.offline) || below(path, bundlePaths.program)) return 'program'
  if (below(path, bundlePaths.install)) return undefined
  return below(path, bundlePaths.data) ? 'data' : 'workspace'
}

/** 介质大小按实际将落盘的程序、独立数据目录和离线工具材料估算。 */
export function installationDiskBudget(location: InstallationLocation, bundle: string, entries: FileEntry[]) {
  const requiredByRoot = new Map(location.roots.map(root => [root.id, 0]))
  for (const entry of entries.filter(entry => entry.type === 'file')) {
    const key = payloadRoot(entry.path)
    if (!key) continue
    const selected = requiredByRoot.has('workspace') ? 'workspace' : key
    const current = requiredByRoot.get(selected)
    if (current !== undefined) requiredByRoot.set(selected, current + lstatSync(join(bundle, safeRelative(entry.path))).size)
  }
  const devices = new Map<number, { paths: string[]; requiredBytes: number; availableBytes: number }>()
  for (const root of location.roots) {
    const device = lstatSync(root.path).dev
    const fs = statfsSync(root.path)
    const volume = devices.get(device) ?? { paths: [], requiredBytes: 0, availableBytes: fs.bavail * fs.bsize }
    volume.paths.push(root.path)
    volume.requiredBytes += requiredByRoot.get(root.id) ?? 0
    devices.set(device, volume)
  }
  return [...devices.values()].map(volume => {
    const reclaimedBytes = volume.requiredBytes > volume.availableBytes ? volume.paths.reduce((sum, path) => sum + pathBytes(path), 0) : 0
    if (volume.requiredBytes > volume.availableBytes + reclaimedBytes) throw new Error(`覆盖安装介质需要 ${volume.requiredBytes} 字节，目标空间不足：${volume.paths.join('、')}`)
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
