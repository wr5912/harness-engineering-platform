import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import { join } from 'node:path'

export const profileFileStat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })

export function sameProfileFile(current: BigIntStats | undefined, saved: BigIntStats) {
  return current && current.dev === saved.dev && current.ino === saved.ino && current.mode === saved.mode &&
    current.size === saved.size && current.mtimeNs === saved.mtimeNs && current.ctimeNs === saved.ctimeNs
}

export function readProfileFile(path: string) {
  if (!profileFileStat(path)?.isFile()) return
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd, { bigint: true })
    if (info.isFile()) return { info, bytes: readFileSync(fd) }
  } finally { closeSync(fd) }
}

export function withProfileLock<T>(profile: string, publish: (ownsLock: () => boolean) => T): T {
  const path = join(profile, 'package.json.lock')
  let fd: number
  try { fd = openSync(path, 'wx', 0o600) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('原生 Profile 正在写入；保留原配置，请稍后重试。')
    throw error
  }
  try {
    const owner = fstatSync(fd, { bigint: true })
    const ownsLock = () => {
      const current = profileFileStat(path)
      return current?.dev === owner.dev && current.ino === owner.ino
    }
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, process.pid + '\n')
      return publish(ownsLock)
    } finally {
      if (ownsLock()) unlinkSync(path)
    }
  } finally { closeSync(fd) }
}
