import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertManagerTaskEntries, digestManagerTaskFile, isManagerTaskId, managerTaskActivityFile, managerTaskSections, managerTasksRelativePath } from './manager-task-paths.mts'
import { defaultAssetRoot } from './paths.mts'
import { assistantWorkspaceScope } from './plugin/src/workspace.ts'
import { tryConfigLock } from './env/file-lock.mts'
import { managerTasksIdle, pathsUnder, taskMounts, taskPathsInUse } from './task-files-usage.mts'

const states = ['completed', 'paused', 'failed', 'unknown'] as const
type TaskState = 'open' | typeof states[number]
type Activity = { schema_version: 1; state: TaskState; last_used_at: number; retain_reason?: string }
const activityFile = managerTaskActivityFile
const activityMaxBytes = 4096
const purgePrefix = '.prune-'
const day = 86_400_000

function directory(path: string, create = false) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) {
    throw new Error(`任务位置必须是已存在的真实目录：${path}`)
  }
  return path
}

function managerTasksRoot(dataRoot: string): string {
  const scope = assistantWorkspaceScope(dataRoot)
  const root = scope.manager_workspace_root
  if (scope.default_repository_id !== 'manager-workspace' || root === scope.roots.data
    || !lstatSync(join(root, '.manager-workspace'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('任务文件需要独立的管理工作区，请核对当前工作区和会话')
  }
  return join(directory(root), managerTasksRelativePath)
}

function locate(root: string, taskId: string, create: boolean) {
  const taskRoot = directory(join(root, taskId), create)
  assertManagerTaskEntries(taskRoot, create)
  const [tmp, out] = managerTaskSections.map(section => directory(join(taskRoot, section), create))
  return { schema_version: 1, status: 'succeeded', task_id: taskId, task_root: taskRoot, tmp, out }
}

function withTaskLock<T>(root: string, shared: boolean, busy: () => T, operation: (verifyRoot: () => void) => T): T {
  const descriptor = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryConfigLock(descriptor, shared)) return busy()
    const original = fstatSync(descriptor)
    const verifyRoot = () => {
      const current = lstatSync(directory(root))
      if (original.dev !== current.dev || original.ino !== current.ino) throw new Error('任务根目录已变化，请重试')
    }
    verifyRoot()
    return operation(verifyRoot)
  } finally { closeSync(descriptor) }
}

function readActivity(root: string): Activity | undefined {
  const path = join(root, activityFile)
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > activityMaxBytes) throw new Error('任务活动记录类型或大小无效')
    const value = JSON.parse(readFileSync(descriptor, 'utf8'))
    if (value?.schema_version !== 1 || !['open', ...states].includes(value.state)
      || !Number.isSafeInteger(value.last_used_at) || value.last_used_at < 0 || value.last_used_at > 8.64e15 - 30 * day
      || (value.retain_reason !== undefined && typeof value.retain_reason !== 'string')) throw new Error('任务活动记录无效')
    return value
  } finally { closeSync(descriptor) }
}

function saveActivity(root: string, state: TaskState, retain_reason?: string): Activity {
  const previous = readActivity(root)
  if (state === 'completed' && previous?.state === state && previous.retain_reason === retain_reason) return previous
  const last_used_at = state === 'completed' && previous?.state === 'completed' ? previous.last_used_at : Date.now()
  const record: Activity = { schema_version: 1, state, last_used_at, retain_reason }
  const payload = JSON.stringify(record) + '\n'
  if (Buffer.byteLength(payload) > activityMaxBytes) throw new Error('任务活动记录过大，请缩短保留原因')
  const staged = join(directory(join(root, 'tmp')), `.activity-${randomUUID()}.json`)
  const descriptor = openSync(staged, 'wx', 0o600)
  try {
    try { writeFileSync(descriptor, payload); fsyncSync(descriptor) }
    finally { closeSync(descriptor) }
    renameSync(staged, join(root, activityFile))
  } finally { rmSync(staged, { force: true }) }
  return record
}

function treeActivity(root: string): number {
  const stat = lstatSync(root)
  let latest = Math.floor(stat.mtimeMs)
  if (stat.isDirectory()) {
    directory(root)
    for (const name of readdirSync(root)) latest = Math.max(latest, treeActivity(join(root, name)))
  }
  return latest
}

function expiresAt(root: string, activity?: Activity): number {
  if (activity?.state === 'completed') return activity.last_used_at + 7 * day
  return Math.max(activity?.last_used_at ?? 0, treeActivity(root)) + 30 * day
}

type TaskFile = { path: string; type: 'file' | 'directory' | 'unsupported'; bytes?: number; sha256?: string }

function fileEntries(root: string, current: string, result: TaskFile[]) {
  for (const name of readdirSync(directory(current)).sort()) {
    if (current === root && (name === activityFile || name.startsWith(activityFile + '.'))) continue
    const absolute = join(current, name), path = relative(root, absolute), stat = lstatSync(absolute)
    if (stat.isDirectory()) {
      result.push({ path, type: 'directory' })
      fileEntries(root, absolute, result)
    } else if (stat.isFile()) {
      result.push({ path, type: 'file', bytes: stat.size, sha256: digestManagerTaskFile(absolute, stat) })
    } else result.push({ path, type: 'unsupported' })
  }
}

export function taskFiles(action: 'open' | 'inspect' | 'close', options: { dataRoot: string; taskId?: string; state?: string; retainReason?: string }) {
  const state = options.state ?? 'completed'
  if (action !== 'close' && (options.state !== undefined || options.retainReason !== undefined)) throw new Error('留存选项仅用于 close')
  if (!states.some(value => value === state)) throw new Error('任务状态须为 completed、paused、failed 或 unknown')
  if (action !== 'open' && !options.taskId) throw new Error('inspect 和 close 需要 --task-id')
  const taskId = options.taskId ?? randomUUID()
  if (!isManagerTaskId(taskId)) throw new Error('任务 ID 必须为小写 UUIDv4')
  const root = directory(managerTasksRoot(options.dataRoot), action === 'open')
  return withTaskLock(root, action === 'inspect', () => { throw new Error('任务目录正在处理，请重试') }, () => {
    const task = locate(root, taskId, action === 'open')
    if (action === 'open') {
      saveActivity(task.task_root, 'open')
      return task
    }
    const files: TaskFile[] = []
    fileEntries(task.task_root, task.task_root, files)
    const deliverables = files.filter(file => file.path.startsWith('out/') && file.type === 'file')
    if (action === 'inspect') {
      const activity = readActivity(task.task_root)
      const expires_at = new Date(expiresAt(task.task_root, activity)).toISOString()
      return { ...task, files, deliverables, state: activity?.state ?? 'open', expires_at, retain_reason: activity?.retain_reason ?? null }
    }
    const retainReason = options.retainReason?.trim() || undefined
    const cleanupCandidates = state === 'completed' && !retainReason
      ? files.filter(file => file.path.startsWith('tmp/') && file.type === 'file').map(file => file.path) : []
    const expires_at = new Date(expiresAt(task.task_root, saveActivity(task.task_root, state as TaskState, retainReason))).toISOString()
    return { ...task, state, files, deliverables, cleanup_candidates: cleanupCandidates, retain_reason: retainReason ?? null, expires_at }
  })
}

type PruneItem = { task_id?: string; entry?: string; reason: string; expires_at?: string }
type Candidate = { name: string; device: number; inode: number; item: PruneItem }
type PruneReport = { schema_version: number; status: string; applied: boolean; candidates: PruneItem[]; deleted: PruneItem[]; skipped: PruneItem[]; failed: PruneItem[] }

function pruneCandidates(root: string, now: number, rejected: PruneItem[]): Candidate[] {
  const mounts = taskMounts(root)
  if (mounts.includes(root)) throw new Error('临时根目录是挂载点')
  const candidates: Candidate[] = []
  for (const name of readdirSync(root).sort()) {
    const purging = name.startsWith(purgePrefix)
    const task_id = purging ? name.slice(purgePrefix.length) : name
    if (!isManagerTaskId(task_id)) {
      rejected.push({ entry: name, reason: 'unknown_entry' })
      continue
    }
    const path = join(root, name)
    try {
      const stat = lstatSync(directory(path))
      assertManagerTaskEntries(path, purging)
      if (mounts.some(mount => pathsUnder(mount, path))) {
        rejected.push({ task_id, reason: 'mount' })
        continue
      }
      if (purging) {
        candidates.push({ name, device: stat.dev, inode: stat.ino, item: { task_id, reason: 'retry' } })
        continue
      }
      const expiry = expiresAt(path, readActivity(path))
      if (expiry <= now) candidates.push({ name, device: stat.dev, inode: stat.ino, item: { task_id, reason: 'expired', expires_at: new Date(expiry).toISOString() } })
    } catch { rejected.push({ task_id, reason: 'invalid_or_unreadable' }) }
  }
  return candidates
}

function removeCandidate(root: string, candidate: Candidate, verifyRoot: () => void): string | undefined {
  const { name, device, inode, item } = candidate
  const path = join(root, name)
  const pending = join(root, purgePrefix + item.task_id)
  verifyRoot()
  const stat = lstatSync(directory(path))
  if (stat.dev !== device || stat.ino !== inode) return 'changed'
  assertManagerTaskEntries(path, path === pending)
  if (taskMounts(root).some(mount => mount === root || pathsUnder(mount, path))) return 'mount'
  if (path !== pending) {
    if (lstatSync(pending, { throwIfNoEntry: false })) return 'retry_pending'
    renameSync(path, pending)
  }
  verifyRoot()
  const queued = lstatSync(directory(pending))
  if (queued.dev !== device || queued.ino !== inode) return 'changed'
  if (taskMounts(root).some(mount => mount === root || pathsUnder(mount, pending))) return 'mount'
  assertManagerTaskEntries(pending, true)
  rmSync(pending, { recursive: true })
}

function applyCandidates(root: string, candidates: Candidate[], now: number, platformPid: number, report: PruneReport, verifyRoot: () => void) {
  const current = new Map(pruneCandidates(root, now, []).map(candidate => [candidate.name, candidate]))
  let held: Set<string>
  try { held = taskPathsInUse(root, platformPid) }
  catch { report.skipped.push({ reason: 'process_use_unverified' }); return }
  for (const candidate of candidates) {
    const { name, device, inode, item } = candidate
    const entry = current.get(name)
    if (!entry || entry.device !== device || entry.inode !== inode) {
      report.skipped.push({ ...item, reason: 'changed' })
      continue
    }
    if ([...held].some(target => pathsUnder(target, join(root, name)))) {
      report.skipped.push({ ...item, reason: 'in_use' })
      continue
    }
    try {
      const reason = removeCandidate(root, candidate, verifyRoot)
      if (reason) report.skipped.push({ ...item, reason })
      else report.deleted.push(item)
    } catch { report.failed.push({ ...item, reason: 'delete_failed' }) }
  }
}

export async function pruneManagerTasks({ dataRoot, apply = false, now = Date.now(), checkIdle = managerTasksIdle }: {
  dataRoot: string; apply?: boolean; now?: number; checkIdle?: (dataRoot: string) => Promise<number | false>
}) {
  const report: PruneReport = { schema_version: 1, status: 'succeeded', applied: apply, candidates: [], deleted: [], skipped: [], failed: [] }
  const root = managerTasksRoot(dataRoot)
  if (!lstatSync(root, { throwIfNoEntry: false })) return report
  const busy = () => { report.skipped.push({ reason: 'workspace_busy' }) }
  const candidates = withTaskLock(directory(root), true, () => { busy(); return [] }, () => pruneCandidates(root, now, report.skipped))
  report.candidates = candidates.map(candidate => candidate.item)
  if (!apply || candidates.length === 0) return report

  let platformPid: number | false
  try { platformPid = await checkIdle(dataRoot) }
  catch { report.skipped.push({ reason: 'activity_unverified' }); return report }
  if (!platformPid) { report.skipped.push({ reason: 'platform_busy' }); return report }
  if (!lstatSync(root, { throwIfNoEntry: false })) return report
  withTaskLock(root, false, busy, verifyRoot => applyCandidates(root, candidates, now, platformPid, report, verifyRoot))
  if (report.failed.length) report.status = 'partial'
  return report
}

function runCommand(action: 'open' | 'inspect' | 'close' | 'prune', values: {
  'data-root'?: string; apply?: boolean; 'task-id'?: string; state?: string; 'retain-reason'?: string
}) {
  if (values['data-root'] !== undefined && !isAbsolute(values['data-root'])) throw new Error('--data-root 须为绝对路径')
  const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
  if (action === 'prune') {
    if (['task-id', 'state', 'retain-reason'].some(option => Object.hasOwn(values, option))) throw new Error('prune 按整个临时目录盘点')
    return pruneManagerTasks({ dataRoot, apply: values.apply })
  }
  if (values.apply !== undefined) throw new Error('--apply 仅用于 prune')
  return taskFiles(action, { dataRoot, taskId: values['task-id'], state: values.state, retainReason: values['retain-reason'] })
}

async function main(argv: string[]) {
  const json = argv.includes('--json')
  try {
    const { values, positionals: [action, ...extra] } = parseArgs({ args: argv, allowPositionals: true, options: {
      'data-root': { type: 'string' }, 'task-id': { type: 'string' }, state: { type: 'string' }, 'retain-reason': { type: 'string' }, apply: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    } })
    if (values.help || action === undefined) {
      console.log('用法：hep data task-files open|inspect|close [--data-root PATH] [--task-id UUID] [--state completed|paused|failed|unknown] [--retain-reason TEXT] [--json]')
      console.log('      hep data task-files prune [--data-root PATH] [--apply] [--json]')
      return
    }
    if (extra.length || (action !== 'open' && action !== 'inspect' && action !== 'close' && action !== 'prune')) throw new Error('未知的任务文件操作')
    console.log(JSON.stringify(await runCommand(action, values), null, 2))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) console.log(JSON.stringify({ schema_version: 1, status: 'failed', error: { message } }))
    else console.error(`hep data task-files: ${message}`)
    process.exitCode = 1
  }
}

if (import.meta.main) await main(process.argv.slice(2))
