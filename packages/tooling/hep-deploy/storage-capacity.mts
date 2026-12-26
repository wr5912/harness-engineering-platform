import { lstatSync, realpathSync, statfsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

type Filesystem = { device: number; availableBytes: number; freeInodes: number | null }
type Demand = { path: string; bytes: number; entries: number }
export type VolumeBudget = Filesystem & { paths: string[]; requiredBytes: number; requiredEntries: number }

export function filesystemCapacity(path: string): Filesystem & { allocationUnit: number } {
  let existing = resolve(path)
  while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing)
  const info = lstatSync(existing)
  if (realpathSync(existing) !== existing) throw Error(`容量核对需要实体路径：${existing}`)
  const { bsize, frsize, bavail, files, ffree } = statfsSync(existing)
  const allocationUnit = frsize || bsize
  return { device: info.dev, allocationUnit, availableBytes: allocationUnit * bavail, freeInodes: files > 0 ? ffree : null }
}

export function volumeBudgets(demands: Demand[], inspect: (path: string) => Filesystem = filesystemCapacity) {
  const devices = new Map<number, VolumeBudget>()
  for (const { path, bytes, entries } of demands) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(entries) || entries < 0) {
      throw Error('容量记录须提供非负的字节数和文件节点数')
    }
    const measured = inspect(path)
    const volume = devices.get(measured.device) ?? { device: measured.device, availableBytes: measured.availableBytes,
      freeInodes: measured.freeInodes, paths: [], requiredBytes: 0, requiredEntries: 0 }
    if (!volume.paths.includes(path)) volume.paths.push(path)
    volume.requiredBytes += bytes
    volume.requiredEntries += entries
    volume.availableBytes = Math.min(volume.availableBytes, measured.availableBytes)
    if (measured.freeInodes !== null) volume.freeInodes = Math.min(volume.freeInodes ?? measured.freeInodes, measured.freeInodes)
    devices.set(measured.device, volume)
  }
  return [...devices.values()]
}

export function capacityProblem(budget: VolumeBudget) {
  const target = budget.paths.join('、')
  if (budget.requiredBytes > budget.availableBytes) {
    return `${target} 至少需要 ${budget.requiredBytes} 字节，当前可用 ${budget.availableBytes} 字节`
  }
  if (budget.freeInodes !== null && budget.requiredEntries > budget.freeInodes) {
    return `${target} 至少需要 ${budget.requiredEntries} 个文件节点，当前可用 ${budget.freeInodes} 个`
  }
}
