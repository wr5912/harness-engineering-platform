import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, renameSync, rmSync, type Stats, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { assistantWorkspaceScope } from './workspace.ts'
import { tryConfigLock } from './config-lock.ts'
import { assertTemporaryFile, directoryAt, ensureDirectory, requireLayoutIdentity, workspaceDirectoryLayout } from './directory-layout.ts'
import { publishStagedFile } from './migration-file.ts'

export const managerTasksRelativePath = '.tmp'
const taskLayout = 'manager-workspace/.tmp'
const managerTaskSections = ['tmp', 'out'] as const
export const managerTaskActivityFile = '.task.json'
const activityMaxBytes = 4096
const day = 86_400_000

export function isManagerTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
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

const states = ['completed', 'paused', 'failed', 'unknown'] as const
type TaskState = 'open' | typeof states[number]
type TaskActivity = { schema_version: 1; state: TaskState; last_used_at: number; retain_reason?: string }

export function managerTaskDirectory(path: string, create = false) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) {
    throw new Error(`任务位置必须是已存在的真实目录：${path}`)
  }
  return path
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

export function managerTasksRoot(dataRoot: string, create = false) {
  const scope = assistantWorkspaceScope(dataRoot)
  const root = scope.manager_workspace_root
  if (scope.default_repository_id !== 'manager-workspace' || root === scope.roots.data
    || !lstatSync(join(root, '.manager-workspace'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('任务文件需要独立的管理工作区，请核对当前工作区和会话')
  }
  const workspace = requireLayoutIdentity(dirname(root))
  if (scope.roots.data !== join(workspace, workspaceDirectoryLayout(workspace).repositories.data)) {
    throw new Error('任务文件数据根与安装清单声明的布局不一致')
  }
  return create ? ensureDirectory(workspace, taskLayout) : directoryAt(workspace, taskLayout)
}

function locate(root: string, taskId: string, create: boolean) {
  const workspace = dirname(dirname(root))
  const relativeRoot = `${taskLayout}/${taskId}`
  const taskRoot = create ? ensureDirectory(workspace, relativeRoot) : directoryAt(workspace, relativeRoot)
  if (!taskRoot) throw new Error('管理任务目录不存在')
  assertManagerTaskEntries(taskRoot, create)
  const [tmp, out] = managerTaskSections.map(name => {
    const path = `${relativeRoot}/${name}`
    const directory = create ? ensureDirectory(workspace, path) : directoryAt(workspace, path)
    if (!directory) throw new Error(`管理任务缺少 ${name} 目录`)
    return directory
  })
  return { schema_version: 1, status: 'succeeded', task_id: taskId, task_root: taskRoot, tmp, out }
}

export function withManagerTaskLock<T>(root: string, shared: boolean, busy: () => T, action: (verify: () => void) => T) {
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryConfigLock(fd, shared)) return busy()
    const previous = fstatSync(fd)
    const verify = () => {
      const current = lstatSync(managerTaskDirectory(root))
      if (current.dev !== previous.dev || current.ino !== previous.ino) throw new Error('任务根目录已变化，请重试')
    }
    verify()
    return action(verify)
  } finally { closeSync(fd) }
}

export type ManagerTaskWriter = (section: typeof managerTaskSections[number], name: string, text: string) => string

function syncTaskDirectory(file: string) {
  const fd = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

/** 数据仓与管理工作区可独立挂载。任务暂存只新建，交付物可原子替换。 */
export function withManagerTaskWriter<T>(dataRoot: string, taskId: string, action: (write: ManagerTaskWriter) => T) {
  if (!isManagerTaskId(taskId)) throw new Error('任务 ID 必须为小写 UUIDv4')
  const root = managerTasksRoot(dataRoot)
  if (!root) throw new Error('管理任务目录不存在')
  const workspace = dirname(dirname(root))
  return withManagerTaskLock(root, false, () => { throw new Error('任务暂存正在使用，请重试') }, verify => {
    const task = locate(root, taskId, false)
    let active = true
    const write: ManagerTaskWriter = (section, name, text) => {
      if (!active || !managerTaskSections.includes(section) || !name || name !== basename(name) || name === '.' || name === '..') {
        throw new Error('任务写入需要当前任务下的单个文件名')
      }
      const path = assertTemporaryFile(workspace, relative(workspace, join(task[section], name)))
      publishStagedFile(task.tmp, path, temporary => writeFileSync(temporary, text, { mode: 0o600, flag: 'wx', flush: true }),
        (temporary, target) => {
          verify()
          if (section === 'tmp') {
            linkSync(temporary, target)
            unlinkSync(temporary)
          } else renameSync(temporary, target)
          syncTaskDirectory(target)
          if (section === 'out') syncTaskDirectory(temporary)
        })
      return path
    }
    try { return action(write) } finally { active = false }
  })
}

export function readManagerTaskActivity(root: string): TaskActivity | undefined {
  const path = join(root, managerTaskActivityFile)
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > activityMaxBytes) throw new Error('任务活动记录类型或大小无效')
    const activity = JSON.parse(readFileSync(fd, 'utf8'))
    if (activity?.schema_version !== 1 || !['open', ...states].includes(activity.state)
      || !Number.isSafeInteger(activity.last_used_at) || activity.last_used_at < 0 || activity.last_used_at > 8.64e15 - 30 * day
      || (activity.retain_reason !== undefined && typeof activity.retain_reason !== 'string')) throw new Error('任务活动记录格式无效')
    return activity
  } finally { closeSync(fd) }
}

function saveActivity(root: string, state: TaskState, retain_reason?: string): TaskActivity {
  const previous = readManagerTaskActivity(root)
  if (state === 'completed' && previous?.state === state && previous.retain_reason === retain_reason) return previous
  const last_used_at = state === 'completed' && previous?.state === 'completed' ? previous.last_used_at : Date.now()
  const activity = { schema_version: 1 as const, state, last_used_at, retain_reason }
  const text = JSON.stringify(activity) + '\n'
  if (Buffer.byteLength(text) > activityMaxBytes) throw new Error('任务活动记录过大，请缩短留存原因')
  const target = join(root, managerTaskActivityFile)
  const workspace = dirname(dirname(dirname(root)))
  const temporary = assertTemporaryFile(workspace, relative(workspace, join(root, 'tmp', `.activity-${randomUUID()}.json`)))
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(fd, text); fsyncSync(fd) }
    finally { closeSync(fd) }
    renameSync(temporary, target)
  } finally { rmSync(temporary, { force: true }) }
  return activity
}

export function managerTaskLastFileChange(root: string): number {
  const stat = lstatSync(root)
  const entries = stat.isDirectory() ? readdirSync(managerTaskDirectory(root)) : []
  const changes = entries.map(name => managerTaskLastFileChange(join(root, name)))
  return Math.floor(changes.reduce((latest, time) => Math.max(latest, time), stat.mtimeMs))
}

export function managerTaskExpiry(root: string, activity = readManagerTaskActivity(root), lastFileChange?: number): number {
  if (activity?.state === 'completed') return Math.max(activity.last_used_at, lastFileChange ?? managerTaskLastFileChange(root)) + 7 * day
  return Math.max(activity?.last_used_at ?? 0, lastFileChange ?? managerTaskLastFileChange(root)) + 30 * day
}

type TaskFile = { path: string; type: 'file' | 'directory' | 'unsupported'; bytes?: number; sha256?: string }

function fileEntries(root: string, current: string, result: TaskFile[], prefix = '') {
  for (const name of readdirSync(managerTaskDirectory(current)).sort()) {
    if (current === root && name === managerTaskActivityFile) continue
    const absolute = join(current, name), path = prefix + relative(root, absolute), stat = lstatSync(absolute)
    if (stat.isDirectory()) {
      result.push({ path, type: 'directory' })
      fileEntries(root, absolute, result, prefix)
    } else if (stat.isFile()) {
      result.push({ path, type: 'file', bytes: stat.size, sha256: digestManagerTaskFile(absolute, stat) })
    } else result.push({ path, type: 'unsupported' })
  }
}

function readTask(task: ReturnType<typeof locate>, state: TaskState, action: 'inspect' | 'close', retainReason?: string) {
  const files: TaskFile[] = []
  fileEntries(task.task_root, task.task_root, files)
  const deliverables = files.filter(file => file.path.startsWith('out/') && file.type === 'file')
  const activity = action === 'inspect' ? readManagerTaskActivity(task.task_root) : saveActivity(task.task_root, state, retainReason)
  const report = { ...task, state: activity?.state ?? 'open', files, deliverables,
    retain_reason: activity?.retain_reason ?? null, expires_at: new Date(managerTaskExpiry(task.task_root, activity)).toISOString() }
  if (action === 'inspect') return report
  const cleanup_candidates = state === 'completed' && !retainReason
    ? files.filter(file => file.path.startsWith('tmp/') && file.type === 'file').map(file => file.path) : []
  return { ...report, cleanup_candidates }
}

export function taskFiles(action: 'open' | 'inspect' | 'close', options: { dataRoot: string; taskId?: string; state?: string; retainReason?: string }) {
  const state = options.state ?? 'completed'
  if (action !== 'close' && (options.state !== undefined || options.retainReason !== undefined)) throw new Error('留存选项仅用于 close')
  if (!states.some(value => value === state)) throw new Error('任务状态须为 completed、paused、failed 或 unknown')
  if (action !== 'open' && !options.taskId) throw new Error('inspect 和 close 需要 --task-id')
  const taskId = options.taskId ?? randomUUID()
  if (!isManagerTaskId(taskId)) throw new Error('任务 ID 必须为小写 UUIDv4')
  const root = managerTasksRoot(options.dataRoot, action === 'open')
  if (!root) throw new Error('还没有管理任务目录，请用 open 创建')
  return withManagerTaskLock(root, action === 'inspect', () => { throw new Error('任务目录正在处理，请重试') }, () => {
    const task = locate(root, taskId, action === 'open')
    if (action !== 'open') return readTask(task, state as TaskState, action, options.retainReason?.trim() || undefined)
    saveActivity(task.task_root, 'open')
    return task
  })
}
