import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { gcDirectory, requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { trackGcDirectory } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { workspaceDescriptor, workspaceLocalPath } from './evaluation-workspace.mts'
import { RUN_ID } from './run-record-files.mts'

function registeredRelocation(path: string, actual: string, repo: string, runRoots: string[]) {
  const legacyRoots: string[] = workspaceDescriptor(repo)?.legacyRoots ?? []
  for (const legacy of legacyRoots) {
    const offset = relative(legacy, path)
    if (!offset || offset === '..' || offset.startsWith('..' + sep) || isAbsolute(offset)) continue
    const current = join(repo, offset)
    if (!runRoots.includes(dirname(current))) continue
    try {
      const original = statSync(legacy, { bigint: true }), target = statSync(repo, { bigint: true })
      const found = statSync(actual, { bigint: true }), expected = statSync(current, { bigint: true })
      if (original.dev === target.dev && original.ino === target.ino && found.dev === expected.dev && found.ino === expected.ino
          && realpathSync.native(current) === current && actual === join(realpathSync.native(legacy), offset)) return true
    } catch { continue }
  }
  return false
}

function hasSymlink(root: string) {
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) return true
      if (entry.isDirectory()) pending.push(join(directory, entry.name))
    }
  }
  return false
}

export function validateAnalysisWorkspace(value: string | null | undefined, dataRoot: string, registeredRuns?: string): string | null {
  if (value == null) return null
  let actual: string
  try { actual = realpathSync.native(value) }
  catch { throw new Error('--analysis-workspace 必须是已存在的 Run 目录') }
  if (!isAbsolute(value) || !statSync(actual).isDirectory()) throw new Error('--analysis-workspace 必须是规范化的绝对 Run 目录')
  const path = resolve(value), root = realpathSync.native(dataRoot), run = basename(path)
  const runRoots = registeredRuns ? [realpathSync.native(registeredRuns)] : [join(root, 'evolution/runs'), workspaceLocalPath(root, 'evaluation-staging')]
  const direct = path === actual && runRoots.includes(dirname(path))
  if (registeredRuns && (!direct || !lstatSync(join(actual, 'run.yaml'), { throwIfNoEntry: false })?.isFile())) {
    throw new Error('归因工作区必须是本工作区评测 Run 的实体目录')
  }
  if (!RUN_ID.test(run) || run !== run.toLowerCase() || !direct && !registeredRelocation(path, actual, root, runRoots)) {
    throw new Error('--analysis-workspace 必须指向当前工作区评测目录直属的 run-UUID')
  }
  let symlink: boolean
  try { symlink = hasSymlink(actual) }
  catch { throw new Error('无法完整检查 --analysis-workspace') }
  if (symlink) throw new Error('--analysis-workspace 内不得包含符号链接')
  return path
}

export function selectManagedHome({ directory, recorded, existing, migrate }: {
  directory: string; recorded?: string | null; existing: boolean; migrate: boolean;
}) {
  if (recorded) {
    if (recorded.split(sep).includes('..') || normalize(recorded).replace(/\/+$/, '') !== directory
      || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('实例 HOME 目录缺失或与登记目录不一致；拒绝创建空 HOME 替代')
    }
    return directory
  }
  if (existing && !migrate) return null
  const info = lstatSync(directory, { throwIfNoEntry: false })
  if (migrate && (!info?.isDirectory() || !readdirSync(directory).length)) {
    throw new Error('迁移 HOME 前必须先完整复制原数据至实例 dsh-home/；拒绝使用空 HOME')
  }
  if (info?.isSymbolicLink()) throw new Error('实例 HOME 必须是实体目录')
  return directory
}

export function retireManagedLaunchTemporary(program: string, dataRoot: string, instanceDirectory: string, path: unknown) {
  if (path === undefined) return
  if (typeof path !== 'string' || dirname(path) !== join(instanceDirectory, 'project-workspace/.tmp')) {
    throw new Error('托管实例暂存与已登记项目工作区不一致')
  }
  const root = requirePlatformLayout(program, dataRoot)
  const location = relative(root, path)
  if (gcDirectory(root, location).path) trackGcDirectory(root, location, { state: 'terminal', references: [] })
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'))
    console.log(JSON.stringify(input.home ? selectManagedHome(input.home) : validateAnalysisWorkspace(input.value, input.dataRoot)))
  } catch (error) {
    console.error('DSH_LAUNCH_WORKSPACE_ERROR:' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
