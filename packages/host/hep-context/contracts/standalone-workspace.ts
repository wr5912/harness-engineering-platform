import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readlinkSync, readSync,
  realpathSync, renameSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { requireLayoutIdentity } from './directory-layout.ts'

function directory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && (!info.isDirectory() || realpathSync(path) !== path)) {
    throw new Error(`任务工作区须为实体目录：${path}`)
  }
  return info
}

function mountedInside(root: string) {
  return readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some(line => {
    const mount = line.split(' ')[4]?.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
    return mount === root || mount?.startsWith(root + '/')
  })
}
function fingerprint(root: string, expectedDevice: number) {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(64 * 1024)
  function visit(path: string, relative: string) {
    const stat = lstatSync(path)
    if (stat.dev !== expectedDevice) throw new Error(`任务工作区含独立挂载：${path}`)
    const record = [relative, stat.mode, stat.uid, stat.gid, stat.ino, stat.size, stat.mtimeMs]
    if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify([...record, readlinkSync(path)]))
    } else if (stat.isDirectory()) {
      hash.update(JSON.stringify(record))
      for (const name of readdirSync(path).sort()) visit(join(path, name), join(relative, name))
    } else if (stat.isFile()) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const actual = fstatSync(fd)
        if (actual.ino !== stat.ino || actual.dev !== stat.dev) throw new Error('任务文件在核对期间发生变化：' + path)
        const fileHash = createHash('sha256')
        let length
        while ((length = readSync(fd, buffer)) !== 0) fileHash.update(buffer.subarray(0, length))
        hash.update(JSON.stringify([...record, fileHash.digest('hex')]))
      } finally { closeSync(fd) }
    } else {
      throw new Error(`任务工作区含特殊文件：${path}`)
    }
  }
  visit(root, '.')
  return hash.digest('hex')
}

export function inspectStandaloneWorkspace(root: string) {
  const base = resolve(root)
  requireLayoutIdentity(base, 'standalone')
  const state = join(base, 'state')
  const oldPath = join(state, 'project-workspace')
  const path = join(base, 'project-workspace')
  const old = directory(state) && directory(oldPath)
  const current = directory(path)
  if (old && current) throw new Error('发现两处任务工作区，保留两处并停止升级')
  if (!old) return { status: current ? 'ready' as const : 'missing' as const, path }
  if (old.dev !== lstatSync(base).dev || mountedInside(oldPath)) {
    throw new Error('旧任务工作区必须解除独立挂载，且与安装根位于同一文件系统')
  }
  return { status: 'migration_required' as const, path, oldPath, sha256: fingerprint(oldPath, old.dev) }
}

/**
 * 由已停机并持有实例维护锁的升级事务调用，期间实例不可启动。
 * rename 保留用户文件、权限和链接。发生冲突或摘要不符时直接停止。
 */
export function migrateStandaloneWorkspace(root: string, withStoppedInstance: (action: () => void) => void) {
  if (typeof withStoppedInstance !== 'function') throw new Error('迁移须在已停机的实例维护事务中执行')
  const plan = inspectStandaloneWorkspace(root)
  if (plan.status !== 'migration_required') return
  withStoppedInstance(() => {
    const identity = lstatSync(plan.oldPath)
    if (lstatSync(plan.path, { throwIfNoEntry: false })) throw new Error('迁移目标已存在')
    renameSync(plan.oldPath, plan.path)
    const walked = lstatSync(plan.path)
    if (walked.ino !== identity.ino || walked.dev !== identity.dev
        || fingerprint(plan.path, identity.dev) !== plan.sha256) {
      throw new Error('迁移后文件身份或摘要不一致，保留已迁入的数据并停止升级')
    }
  })
}
