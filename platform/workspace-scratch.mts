import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

type Operation = 'agent-export' | 'agent-export-state' | 'agent-prepare' | 'workspace-seed'
  | 'check-records' | 'check-quality' | 'check-baseline' | 'check-distribution' | 'platform-state' | 'business-source' | 'managed-artifacts'
  | 'docker-resources' | 'docker-buildx' | 'node-base-image' | 'web-build' | 'variant-draft' | 'write' | 'dsh-dev'
  | 'runtime-archive' | 'runtime-python' | 'standard-node' | 'lfx-runtime' | 'platform-resources' | 'directory-replace'
  | 'business-build' | 'business-build-pack' | 'business-build-install'
  | 'standalone-state' | 'model-policy' | 'asset-syntax' | 'mcp-migration'
  | 'installation-backup' | 'installation-restore' | 'platform-update'
  | 'verify-build' | 'export-history' | 'apply-update' | 'prepare-update' | 'update-wire'
  | 'business-access' | 'agent-access-tests'
  | 'dsh-typecheck' | 'dsh-api-compile' | 'dsh-api-business' | 'dsh-release-source'
  | 'evaluation-state' | `evaluation-policy-${string}`
  | `component-${'pack' | 'apply' | 'state' | 'generation' | 'extension'}`

function ownedDirectory(root: string, parts: string[], purpose: string): string {
  let directory = realpathSync(root)
  for (const part of parts) {
    directory = join(directory, part)
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
      throw new Error(`工作区${purpose}路径须为实体目录：${directory}`)
    }
  }
  return directory
}

export function workspaceScratchDirectory(root: string): string {
  return ownedDirectory(root, ['.tmp', 'work'], '暂存')
}

export function platformUpdateRecordDirectory(root: string): string {
  return ownedDirectory(root, ['.hep', 'state', 'platform-updates'], '状态')
}

export function createWorkspaceOperation(root: string, operation: Operation, destination?: string): string {
  if (!/^[a-z0-9-]+$/.test(operation)) throw new Error('操作暂存标识无效')
  const directory = workspaceScratchDirectory(root)
  if (destination && statSync(destination).dev !== statSync(directory).dev) {
    throw new Error(`发布目录与工作区 .tmp 须在同一文件系统：${destination}`)
  }
  return mkdtempSync(join(directory, `operation-${operation}-`))
}

export function workspaceOperationSource() {
  return [ownedDirectory, workspaceScratchDirectory, createWorkspaceOperation].map(helper => helper.toString()).join('\n')
}

export function writeWorkspaceFile(root: string, file: string, content: string | Uint8Array, desiredMode?: number) {
  const previous = lstatSync(file, { throwIfNoEntry: false })
  const mode = desiredMode ?? (previous?.isFile() ? previous.mode & 0o777 : undefined)
  const stage = createWorkspaceOperation(root, 'write', dirname(file))
  const temporary = join(stage, 'content')
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode })
    if (mode !== undefined) chmodSync(temporary, mode)
    renameSync(temporary, file)
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function replaceWorkspaceDirectory(root: string, source: string, destination: string) {
  const current = lstatSync(destination, { throwIfNoEntry: false })
  if (current && !current.isDirectory()) throw new Error(`资源目标须为实体目录：${destination}`)
  if (!current) { renameSync(source, destination); return }
  const recovery = createWorkspaceOperation(root, 'directory-replace', dirname(destination))
  const previous = join(recovery, 'previous')
  let keepBackup = false
  try {
    renameSync(destination, previous)
    try { renameSync(source, destination) }
    catch (error) {
      try { renameSync(previous, destination) }
      catch (rollback) {
        keepBackup = true
        throw new AggregateError([error, rollback], `资源恢复失败，原目录保留于 ${previous}`)
      }
      throw error
    }
  } finally {
    if (!keepBackup) rmSync(recovery, { recursive: true, force: true })
  }
}
