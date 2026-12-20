import { existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { contract, requireLayoutIdentity, splitWorkspaceForData, workspaceDirectoryLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { createWorkspaceOperation, workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'
import { allocateCommandTemporaryDirectory } from '../layout/temporary-gc.mts'

export function allocateDshWork(root: string, owner: 'program' | 'data', purpose: string,
  { destination, references }: { destination?: string; references?: string[] } = {}) {
  const repository = resolve(root)
  const workspace = owner === 'program' ? dirname(repository)
    : splitWorkspaceForData(repository)?.root ?? resolve(repository, '../..')
  const hasWorkspace = existsSync(join(workspace, 'manager-workspace')) || existsSync(join(workspace, '.hep/sources.json'))
    || existsSync(join(workspace, contract.repositories.program, '.hep/state/installation.json'))
  if (hasWorkspace && repository === join(workspace, workspaceDirectoryLayout(workspace).repositories[owner])) {
    if (destination) {
      requireLayoutIdentity(workspace)
      const temporaryRoot = workspaceScratchDirectory(repository, 'work')
      if (statSync(temporaryRoot).dev !== statSync(destination).dev) throw new Error('发布目录与 .tmp 必须位于同一文件系统')
    }
    return allocateCommandTemporaryDirectory(workspace, repository, process.pid, references)
  }
  // 独立检出的工具与测试仍使用本仓的暂存，不写入其它工作区。
  return createWorkspaceOperation(repository, purpose, destination)
}
