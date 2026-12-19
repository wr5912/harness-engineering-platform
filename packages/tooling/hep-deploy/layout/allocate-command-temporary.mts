import { join } from 'node:path'
import { ensureDirectory, workspaceDirectoryLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { allocateCommandTemporaryDirectory } from './temporary-gc.mts'

function storageRepository(root: string, requested: string) {
  const repositories = workspaceDirectoryLayout(root).repositories
  const role = Object.entries(repositories).find(([, path]) => join(root, path) === requested)?.[0]
  if (role === 'control') return repositories.control
  if (role === 'data' || role === 'business' || role === 'businessPlugins') return repositories.data
  if (role === 'program' || role === 'managerHome' || role === 'platformPlugins') return repositories.program
  // 选用其他工作树中的业务或管理资产时，命令仍使用调用方程序仓的暂存。
  if (/(?:\/manager-workspace\/business-agents|\/platform-manager-dsh-home)$/u.test(requested)) return repositories.program
  throw new Error('须核实命令暂存所属的工作区仓库')
}

try {
  const [root, owner, pid] = process.argv.slice(2)
  if (!root || !owner || !pid) throw new Error('须指定命令暂存的工作区、所属仓和进程')
  const repository = storageRepository(root, owner)
  const cache = join(repository, '.tmp/cache/dependencies')
  for (const directory of ['xdg', 'npm', 'pnpm', 'uv', 'pip']) ensureDirectory(root, join(cache, directory))
  const temporary = allocateCommandTemporaryDirectory(root, join(root, repository), Number(pid))
  process.stdout.write(`${temporary}\0${join(root, cache)}\0`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
