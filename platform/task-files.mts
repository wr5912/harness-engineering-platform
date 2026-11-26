import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { digestManagerTaskFile, isManagerTaskId, managerTaskSections, managerTasksRelativePath } from './manager-task-paths.mts'
import { defaultAssetRoot } from './paths.mts'
import { assistantWorkspaceScope } from './plugin/src/workspace.ts'

const states = ['completed', 'paused', 'failed', 'unknown'] as const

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

function locate(dataRoot: string, taskId: string, create: boolean) {
  if (!isManagerTaskId(taskId)) throw new Error('任务 ID 必须为小写 UUIDv4')
  const scope = assistantWorkspaceScope(dataRoot)
  const root = scope.manager_workspace_root
  if (scope.default_repository_id !== 'manager-workspace' || root === scope.roots.data
    || !lstatSync(join(root, '.manager-workspace'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('任务文件需要独立的管理工作区，请核对当前工作区和会话')
  }
  directory(root)
  let taskRoot = root
  for (const part of [...managerTasksRelativePath.split('/'), taskId]) {
    taskRoot = directory(join(taskRoot, part), create)
  }
  const [tmp, out] = managerTaskSections.map(section => directory(join(taskRoot, section), create))
  return { schema_version: 1, status: 'succeeded', task_id: taskId, task_root: taskRoot, tmp, out }
}

type TaskFile = { path: string; type: 'file' | 'directory' | 'unsupported'; bytes?: number; sha256?: string }

function fileEntries(root: string, current: string, result: TaskFile[]) {
  for (const name of readdirSync(directory(current)).sort()) {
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
  const task = locate(options.dataRoot, options.taskId ?? randomUUID(), action === 'open')
  if (action === 'open') return task
  const files: TaskFile[] = []
  fileEntries(task.task_root, task.task_root, files)
  const deliverables = files.filter(file => file.path.startsWith('out/') && file.type === 'file')
  if (action === 'inspect') return { ...task, files, deliverables }
  const retainReason = options.retainReason?.trim() || undefined
  const cleanupCandidates = state === 'completed' && !retainReason
    ? files.filter(file => file.path.startsWith('tmp/') && file.type === 'file').map(file => file.path) : []
  return { ...task, state, files, deliverables, cleanup_candidates: cleanupCandidates, retain_reason: retainReason ?? null }
}

function main(argv: string[]) {
  const json = argv.includes('--json')
  try {
    const { values, positionals: [action, ...extra] } = parseArgs({ args: argv, allowPositionals: true, options: {
      'data-root': { type: 'string' }, 'task-id': { type: 'string' }, state: { type: 'string' }, 'retain-reason': { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
    } })
    if (values.help || action === undefined) {
      console.log('用法：hep data task-files open|inspect|close [--data-root PATH] [--task-id UUID] [--state completed|paused|failed|unknown] [--retain-reason TEXT] [--json]')
      return
    }
    if (extra.length || (action !== 'open' && action !== 'inspect' && action !== 'close')) throw new Error('未知的任务文件操作')
    if (values['data-root'] !== undefined && !isAbsolute(values['data-root'])) throw new Error('--data-root 须为绝对路径')
    const receipt = taskFiles(action, { dataRoot: resolve(values['data-root'] ?? defaultAssetRoot()), taskId: values['task-id'], state: values.state, retainReason: values['retain-reason'] })
    console.log(JSON.stringify(receipt, null, 2))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json) console.log(JSON.stringify({ schema_version: 1, status: 'failed', error: { message } }))
    else console.error(`hep data task-files: ${message}`)
    process.exitCode = 1
  }
}

if (import.meta.main) main(process.argv.slice(2))
