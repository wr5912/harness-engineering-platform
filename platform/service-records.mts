import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defaultProgramRoot, workspaceLocalPath } from './paths.mts'
import { platformEntryProjectionPath, processBirth, validatePlatformEntryUrl } from './plugin/src/platform-entry.ts'
import { workspaceIdentity } from './plugin/src/workspace.ts'
import { createWorkspaceOperation } from './workspace-scratch.mts'

export function preparePlatformEntryProjection(assetRoot: string): string {
  const path = platformEntryProjectionPath(assetRoot)
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // 容器挂载该目录后，各运行身份都能读取已知的公开入口文件。
  chmodSync(directory, 0o711)
  return path
}

export function writePlatformServiceRecord(assetRoot: string, path: string, value: unknown, mode = 0o600): void {
  const temporary = createWorkspaceOperation(assetRoot, 'platform-state', dirname(path))
  const staged = join(temporary, 'record.json')
  try {
    writeFileSync(staged, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    chmodSync(staged, mode)
    renameSync(staged, path)
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

export function publishPlatformEntry(assetRoot: string, publicUrl: string): void {
  const path = preparePlatformEntryProjection(assetRoot)
  writePlatformServiceRecord(assetRoot, path, {
    schemaVersion: 1,
    workspaceId: workspaceIdentity(assetRoot).id,
    publicUrl: validatePlatformEntryUrl(assetRoot, publicUrl),
  }, 0o644)
}

/** 由完成原生 Web 装载的同一进程确认入口。 */
export function finishPlatformBootstrap(assetRoot: string, publicUrl: string): void {
  const path = workspaceLocalPath(assetRoot, 'platform-service', 'state.json')
  if (!existsSync(path)) return
  const state = JSON.parse(readFileSync(path, 'utf8'))
  if (state.phase !== 'initializing' || state.dataRoot !== resolve(assetRoot) || state.programRoot !== defaultProgramRoot()
    || state.pid !== process.pid || !state.birth || state.birth !== processBirth(process.pid)) return
  publishPlatformEntry(assetRoot, publicUrl)
  writePlatformServiceRecord(assetRoot, path, { ...state, phase: 'running', publicUrl })
}
