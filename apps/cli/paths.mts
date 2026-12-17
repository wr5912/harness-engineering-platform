import { defaultProgramRoot, paths, workspaceLocalPath } from '../../packages/host/hep-context/contracts/paths.ts'

try {
  const flags = process.argv.slice(2)
  if (flags.length === 1 && flags[0] === '--program-local') {
    console.log(workspaceLocalPath(defaultProgramRoot()))
  } else {
    if (flags.some(flag => !['--json', '--program-only'].includes(flag))) throw new Error('使用 hep paths --json')
    const result = flags.includes('--program-only') ? { programLocal: workspaceLocalPath(defaultProgramRoot()) } : paths()
    console.log(JSON.stringify(result, null, 2))
  }
} catch (error) {
  console.error(`hep paths: ${(error as Error).message}`)
  process.exitCode = 2
}
