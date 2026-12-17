import { allocateCommandTemporaryDirectory } from './temporary-gc.mts'

try {
  const [root, owner, pid] = process.argv.slice(2)
  if (!root || !owner || !pid) throw new Error('须指定命令暂存的工作区、所属仓和进程')
  console.log(allocateCommandTemporaryDirectory(root, owner, Number(pid)))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
