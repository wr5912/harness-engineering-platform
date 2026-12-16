import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

type Operation = 'agent-export' | 'agent-export-state' | 'agent-prepare' | 'workspace-seed'
  | 'check-records' | 'check-quality' | 'check-baseline' | 'platform-state' | 'business-source' | 'managed-artifacts'
  | 'docker-resources' | 'docker-buildx' | 'node-base-image' | 'web-build' | 'variant-draft' | 'write' | 'dsh-dev'
  | 'standalone-state' | 'model-policy' | 'asset-syntax'
  | 'evaluation-state' | `evaluation-policy-${string}`
  | `component-${'pack' | 'apply' | 'state' | 'generation' | 'extension'}`

export function createWorkspaceOperation(root: string, operation: Operation, destination?: string): string {
  if (!/^[a-z0-9-]+$/.test(operation)) throw new Error('操作暂存标识无效')
  let directory = realpathSync(root)
  for (const part of ['.tmp', 'work']) {
    directory = join(directory, part)
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
      throw new Error(`工作区暂存路径须为实体目录：${directory}`)
    }
  }
  if (destination && statSync(destination).dev !== statSync(directory).dev) {
    throw new Error(`发布目录与工作区 .tmp 须在同一文件系统：${destination}`)
  }
  return mkdtempSync(join(directory, `operation-${operation}-`))
}

export function writeWorkspaceFile(root: string, file: string, content: string | Uint8Array) {
  const previous = lstatSync(file, { throwIfNoEntry: false })
  const mode = previous?.isFile() ? previous.mode & 0o777 : undefined
  const stage = createWorkspaceOperation(root, 'write', dirname(file))
  const temporary = join(stage, 'content')
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode })
    if (mode !== undefined) chmodSync(temporary, mode)
    renameSync(temporary, file)
  } finally { rmSync(stage, { recursive: true, force: true }) }
}
