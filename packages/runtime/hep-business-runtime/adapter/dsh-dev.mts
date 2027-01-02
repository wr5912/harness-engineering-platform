import { resolve } from 'node:path'
import { ExecutionError, verifyRuntimeDshVersion } from './instance-execution.mts'
import { initializeManagedWorkspace } from './instance-workspace.mts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import { defaultAssetRoot } from '../../../host/hep-context/contracts/paths.ts'

const [mode, root, ...args] = process.argv.slice(2)
try {
  if (mode === '--standalone-root' && root) {
    const { runStandaloneInstance } = await import('./standalone-instance.mts')
    process.exitCode = await runStandaloneInstance(resolve(root), args)
  } else if (mode === '--standalone-runtime-identity' && root === undefined) {
    const { standaloneDshSourceLock } = await import('./standalone/runtime-image.mts')
    const { standaloneRuntimeUpdateProtocol } = await import('./standalone/runtime-replacement.mts')
    console.log(JSON.stringify({ sourceLock: standaloneDshSourceLock, protocol: standaloneRuntimeUpdateProtocol }))
  } else if (mode === '--check-runtime-image' && root && args.length === 2
    && (args[1] === 'cli' || args[1] === 'managed' || args[1] === 'standalone' || args[1] === 'standard')) {
    verifyRuntimeDshVersion(root, args[0], undefined, args[1])
  } else if (mode === '--managed-workspace' && root && args.length === 2) {
    initializeManagedWorkspace(root, args[0] || null, args[1] || null, defaultAssetRoot())
  } else {
    throw new Error('请使用平台 hep instance 或独立包目录中的 ./dsh-dev')
  }
} catch (error) {
  console.error('dsh-dev: ' + redactText((error as Error).message))
  process.exitCode = error instanceof ExecutionError ? error.exitCode : 1
}
