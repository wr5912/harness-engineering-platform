import { defaultProgramRoot, paths, workspaceLocalPath } from './paths.mts'
import { isAbsolute } from 'node:path'

try {
  const flags = process.argv.slice(2)
  if (flags.length === 1 && flags[0] === '--program-local') {
    console.log(workspaceLocalPath(defaultProgramRoot()))
  } else if (flags[0] === '--instance-scratch') {
    const [, root, target] = flags
    if (!root || !isAbsolute(root) || target !== undefined && !isAbsolute(target) || flags.length > 3) {
      throw new Error('实例暂存需要绝对数据根和可选的绝对发布目录')
    }
    const { createWorkspaceOperation } = await import('./workspace-scratch.mts')
    console.log(JSON.stringify(createWorkspaceOperation(root, 'dsh-dev', target)))
  } else {
    if (flags.some(flag => !['--json', '--program-only'].includes(flag))) throw new Error('使用 hep paths --json')
    const result = flags.includes('--program-only') ? { programLocal: workspaceLocalPath(defaultProgramRoot()) } : paths()
    console.log(JSON.stringify(result, null, 2))
  }
} catch (error) {
  console.error(`hep paths: ${(error as Error).message}`)
  process.exitCode = 2
}
