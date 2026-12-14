import { lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  isManagerTaskId, managerTaskDirectory, managerTasksRoot, managerTaskExpiry, managerTaskLastFileChange,
  withManagerTaskLock,
} from './manager-task-files.ts'

const pendingPrefix = '.prune-'
type Item = { task_id?: string; entry?: string; reason: string; expires_at?: string }
type Candidate = { name: string; taskId: string; device: number; inode: number; activity: number; item: Item }
type Report = { schema_version: 1; status: 'succeeded' | 'partial'; applied: boolean; candidates: Item[]; deleted: Item[]; skipped: Item[]; failed: Item[] }

function within(path: string, root: string) {
  return path === root || path.startsWith(root + '/')
}

function mounts(root: string) {
  return readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => {
    const encoded = line.split(' ')[4]
    if (!encoded?.startsWith('/')) throw new Error('无法核对宿主机挂载点')
    return encoded.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
  }).filter(path => within(path, root))
}

function whileAlive<T>(read: () => T): T | undefined {
  try { return read() } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

function isPlatformChild(pid: number, platformPid: number) {
  for (let parent = pid; parent > 0;) {
    if (parent === platformPid) return true
    const status = whileAlive(() => readFileSync(`/proc/${parent}/status`, 'utf8'))
    parent = Number(status?.match(/^PPid:\s+(\d+)/m)?.[1])
  }
  return false
}

function openedPaths(root: string, pid: string, platformPid: number, uid: number) {
  const proc = `/proc/${pid}`
  if (whileAlive(() => lstatSync(proc))?.uid !== uid) return []
  try {
    const files = whileAlive(() => readdirSync(`${proc}/fd`)) ?? []
    return ['cwd', ...files.map(file => `fd/${file}`)].map(file =>
      whileAlive(() => readlinkSync(`${proc}/${file}`))?.replace(/ \(deleted\)$/, '') ?? '').filter(path => within(path, root))
  } catch (error) {
    if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '') || isPlatformChild(Number(pid), platformPid)) throw error
    return []
  }
}

function managerTaskPathsInUse(root: string, platformPid: number) {
  const uid = process.geteuid?.()
  if (uid === undefined) throw new Error('无法核对任务文件进程占用')
  return readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => openedPaths(root, pid, platformPid, uid))
}

function retainEntry(name: string, root: string, now: number, mounted: string[], skipped: Item[]): Candidate | undefined {
  const pending = name.startsWith(pendingPrefix)
  const taskId = pending ? name.slice(pendingPrefix.length) : name
  if (!isManagerTaskId(taskId)) {
    skipped.push({ entry: name, reason: 'unknown_entry' })
    return
  }
  const path = join(root, name)
  if (mounted.some(mount => within(mount, path))) {
    skipped.push({ task_id: taskId, reason: 'mount' })
    return
  }
  try {
    const { dev: device, ino: inode } = lstatSync(managerTaskDirectory(path))
    if (!pending) managerTaskDirectory(join(path, 'out'))
    const activity = managerTaskLastFileChange(path)
    const expiry = pending ? undefined : managerTaskExpiry(path, undefined, activity)
    if (expiry !== undefined && expiry > now) return
    return { name, taskId, device, inode, activity,
      item: { task_id: taskId, reason: pending ? 'retry' : 'expired', ...(expiry !== undefined ? { expires_at: new Date(expiry).toISOString() } : {}) } }
  } catch { skipped.push({ task_id: taskId, reason: 'invalid_or_unreadable' }) }
}

function candidatesAt(dataRoot: string, root: string, now: number, skipped: Item[]) {
  const mounted = mounts(root)
  if (mounted.includes(root)) {
    skipped.push({ reason: 'root_mount' })
    return []
  }
  const scratch = join(dataRoot, '.tmp/tasks')
  const scratchMounted = mounts(scratch)
  return readdirSync(root).sort().flatMap(name => {
    const item = retainEntry(name, root, now, mounted, skipped)
    if (!item) return []
    if (scratchMounted.some(path => path === scratch || within(path, join(scratch, item.taskId)))) {
      skipped.push({ task_id: item.taskId, reason: 'mount' })
      return []
    }
    return [item]
  })
}

function removeCandidate(root: string, candidate: Candidate, verify: () => void) {
  verify()
  const path = join(root, candidate.name), target = join(root, pendingPrefix + candidate.taskId)
  const stat = lstatSync(managerTaskDirectory(path))
  if (stat.dev !== candidate.device || stat.ino !== candidate.inode || managerTaskLastFileChange(path) !== candidate.activity) return 'changed'
  if (mounts(root).some(mount => mount === root || within(mount, path))) return 'mount'
  if (path !== target) {
    if (lstatSync(target, { throwIfNoEntry: false })) return 'retry_pending'
    renameSync(path, target)
  }
  const renamed = lstatSync(managerTaskDirectory(target))
  if (renamed.dev !== stat.dev || renamed.ino !== stat.ino) return 'changed'
  if (mounts(root).some(mount => mount === root || within(mount, target))) return 'mount'
  rmSync(target, { recursive: true })
}

function applyCandidates(dataRoot: string, root: string, original: Candidate[], now: number, platformPid: number, report: Report, verify: () => void) {
  const current = new Map(candidatesAt(dataRoot, root, now, []).map(entry => [entry.name, entry]))
  let held: string[]
  try { held = [...managerTaskPathsInUse(root, platformPid), ...managerTaskPathsInUse(join(dataRoot, '.tmp/tasks'), platformPid)] }
  catch { report.skipped.push({ reason: 'process_use_unverified' }); return }
  for (const candidate of original) {
    const next = current.get(candidate.name)
    if (!next || next.device !== candidate.device || next.inode !== candidate.inode || next.activity !== candidate.activity) {
      report.skipped.push({ ...candidate.item, reason: 'changed' })
      continue
    }
    if (held.some(path => within(path, join(root, candidate.name)) || within(path, join(dataRoot, '.tmp/tasks', candidate.taskId)))) {
      report.skipped.push({ ...candidate.item, reason: 'in_use' })
      continue
    }
    try {
      const reason = removeCandidate(root, candidate, verify)
      if (reason) report.skipped.push({ ...candidate.item, reason })
      else report.deleted.push(candidate.item)
    } catch { report.failed.push({ ...candidate.item, reason: 'delete_failed' }) }
  }
}

export async function pruneManagerTasks({ dataRoot, apply = false, now = Date.now(), checkIdle }: {
  dataRoot: string; apply?: boolean; now?: number; checkIdle: (dataRoot: string) => Promise<number | false>
}) {
  const report: Report = { schema_version: 1, status: 'succeeded', applied: apply, candidates: [], deleted: [], skipped: [], failed: [] }
  const root = managerTasksRoot(dataRoot)
  if (!root) return report
  const busy = () => { report.skipped.push({ reason: 'workspace_busy' }) }
  const candidates = withManagerTaskLock(root, true, () => { busy(); return [] }, () => candidatesAt(dataRoot, root, now, report.skipped))
  report.candidates = candidates.map(candidate => candidate.item)
  if (!apply || !candidates.length) return report

  let platformPid: number | false
  try { platformPid = await checkIdle(dataRoot) }
  catch { report.skipped.push({ reason: 'activity_unverified' }); return report }
  if (!platformPid) { report.skipped.push({ reason: 'platform_busy' }); return report }
  if (!lstatSync(root, { throwIfNoEntry: false })) return report
  withManagerTaskLock(root, false, busy, verify => applyCandidates(dataRoot, root, candidates, now, platformPid, report, verify))
  if (report.failed.length) report.status = 'partial'
  return report
}
