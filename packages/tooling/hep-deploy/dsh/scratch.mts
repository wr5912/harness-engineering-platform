import { dirname, join, resolve } from 'node:path'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { createWorkspaceOperation } from '../../../host/hep-context/contracts/paths.ts'
import { allocateCommandTemporaryDirectory } from '../layout/temporary-gc.mts'

export function allocateDshWork(root: string, owner: 'program' | 'data', purpose: string) {
  const repository = resolve(root)
  const workspace = owner === 'program' ? dirname(repository) : resolve(repository, '../..')
  if (repository === join(workspace, contract.repositories[owner])) {
    return allocateCommandTemporaryDirectory(workspace, repository, process.pid)
  }
  // 对显式指定的独立检查根，暂存仍归该根所有。
  return createWorkspaceOperation(repository, purpose)
}
