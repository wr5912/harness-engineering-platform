import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from 'node:fs'

export const managerTasksRelativePath = '.tmp'
export const legacyManagerTasksRelativePath = '.local/tasks'
export const managerTaskSections = ['tmp', 'out'] as const
export const managerTaskActivityFile = '.task.json'

export function isManagerTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

export function assertManagerTaskEntries(root: string, allowIncomplete = false) {
  const entries = readdirSync(root, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === managerTaskActivityFile && entry.isFile()) continue
    if (managerTaskSections.some(section => section === entry.name) && entry.isDirectory()) continue
    throw new Error(`管理任务包含未登记的文件或目录：${entry.name}`)
  }
  if (!allowIncomplete && !managerTaskSections.every(section => entries.some(entry => entry.name === section))) {
    throw new Error('管理任务需要 tmp/ 和 out/ 目录')
  }
}

export function digestManagerTaskFile(path: string, expected: Stats) {
  if (realpathSync(path) !== path) throw new Error(`任务文件路径经过符号链接：${path}`)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const matches = () => {
      const stat = fstatSync(fd)
      return stat.isFile() && stat.dev === expected.dev && stat.ino === expected.ino
        && stat.size === expected.size && stat.mtimeMs === expected.mtimeMs && stat.ctimeMs === expected.ctimeMs
    }
    if (!matches()) throw new Error(`文件有变化，请重新检查：${path}`)
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(64 * 1024)
    let remaining = expected.size
    while (remaining > 0) {
      const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null)
      if (bytes === 0) break
      hash.update(buffer.subarray(0, bytes))
      remaining -= bytes
    }
    if (remaining !== 0 || !matches()) throw new Error(`文件有变化，请重新检查：${path}`)
    return hash.digest('hex')
  } finally { closeSync(fd) }
}
