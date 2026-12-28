import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { requireWorkspaceBootstrapSeed, withPhysicalDirectory, workspaceDirectoryLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { workspaceLocalPath, workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'
import { managedState, type PlatformServiceState } from '../platform-service-state.mts'
import { sourceWorkspaceRoot } from '../workspace-layout-lock.mts'

export function sourceDataRoot(programRoot: string) {
  const root = sourceWorkspaceRoot(programRoot)
  if (root) return join(root, workspaceDirectoryLayout(root).repositories.data)
}

export function sourceBootstrapSeed(programRoot: string, dataRoot: string) {
  const root = sourceWorkspaceRoot(programRoot)
  if (!root) return
  const canonical = sourceDataRoot(programRoot)
  if (dataRoot !== canonical) throw new Error(`首次引导的数据仓路径须为 ${canonical}`)
  return requireWorkspaceBootstrapSeed(root)
}

export function pendingSourceBootstrap(programRoot: string) {
  const data = sourceDataRoot(programRoot)
  if (!data) return
  if (!lstatSync(join(data, 'workspace.json'), { throwIfNoEntry: false })
    || retainsBootstrapState(programRoot, data)) return sourceBootstrapSeed(programRoot, data)
}

function retainsBootstrapState(program: string, target: string) {
  const targetState = readSourceState(program, target)
  if (targetState?.phase === 'running') return false
  const record = targetState?.bootstrapTarget ? targetState : readSourceState(program, sourceBootstrapServicePath(program))
  return record?.phase === 'initializing' && record.bootstrapTarget === target
}

function readSourceState(program: string, root: string): PlatformServiceState | undefined {
  const file = workspaceLocalPath(root, 'platform-service', 'state.json')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || realpathSync(file) !== file) throw new Error('平台启动状态须位于实体路径')
  const state = JSON.parse(readFileSync(file, 'utf8'))
  return state.programRoot === program && state.dataRoot === root ? state : undefined
}

export function sourceBootstrapServicePath(programRoot: string) {
  return join(programRoot, '.tmp/work/operation-platform-bootstrap')
}

function prepareChild(parent: string, name: string) {
  withPhysicalDirectory(parent, anchor => {
    try { mkdirSync(join(anchor, name), { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  })
  const directory = join(parent, name)
  return withPhysicalDirectory(directory, () => directory)
}

export function prepareSourceBootstrapServicePath(programRoot: string) {
  return prepareChild(workspaceScratchDirectory(programRoot, 'work'), 'operation-platform-bootstrap')
}

export function sourcePlatformServiceDataRoot(program: string, requested: string, command: string, flags: Set<string>) {
  if (requested !== sourceDataRoot(program)) return requested
  const pending = command === 'start' && !flags.has('--recover') && pendingSourceBootstrap(program)
  if (flags.has('--dry-run') || !['start', 'status', 'stop'].includes(command)) return requested
  const provisional = sourceBootstrapServicePath(program)
  if (managedState(provisional, program) && !managedState(requested, program)) return provisional
  return pending ? prepareSourceBootstrapServicePath(program) : requested
}

export function managedSourcePlatformState(program: string, dataRoot: string) {
  const current = managedState(dataRoot, program)
  if (current || dataRoot !== sourceBootstrapServicePath(program)) return current
  const target = sourceDataRoot(program)
  const transferred = target ? managedState(target, program) : undefined
  if (transferred?.bootstrapTarget === target) return transferred
}

export function sourceBootstrapHandoff(state: PlatformServiceState, live: boolean) {
  const { programRoot, bootstrapTarget } = state
  if (!bootstrapTarget) return
  const candidate = live ? managedState(bootstrapTarget, programRoot) : readSourceState(programRoot, bootstrapTarget)
  if (candidate?.pid === state.pid && candidate.birth === state.birth) return candidate
}

export function platformReadyState(state: PlatformServiceState, phase: 'running' | 'initializing') {
  if (phase === 'initializing' || !state.bootstrapTarget) return state
  const ready = sourceBootstrapHandoff(state, true)
  if (!ready || ready.dataRoot !== state.bootstrapTarget) throw new Error('平台启动状态未接续到初始化的数据仓')
  return ready
}

function bootstrapCommandStorage(programRoot: string, command?: string) {
  if (!programRoot) throw new Error('须指定首次引导的程序仓路径')
  if (!pendingSourceBootstrap(programRoot)) return ''
  if (command === 'restart') throw new Error('平台首次引导尚未完成，请继续向导，或停止后重新启动')
  if (command === 'status' || command === 'stop') return 'read-only'
  const cache = prepareChild(workspaceScratchDirectory(programRoot, 'cache'), 'dependencies')
  for (const path of ['xdg', 'npm', 'pnpm', 'uv', 'pip']) prepareChild(cache, path)
  return prepareSourceBootstrapServicePath(programRoot)
}

// Shell 入口只在首次启动、查看状态或停止引导时调用，通用命令保持完整目录校验。
if (import.meta.main) {
  try {
    const [programRoot, command] = process.argv.slice(2)
    process.stdout.write(bootstrapCommandStorage(programRoot, command))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}
