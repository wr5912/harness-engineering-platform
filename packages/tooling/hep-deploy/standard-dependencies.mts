import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Arch } from './manifest.mts'

export { standardDependencies } from '../../runtime/hep-business-runtime/adapter/standard-dependencies.mts'
export { pythonDependencyQuery, readRuntimeDependencyProbeReceipt, runtimeProbeCommand, verifyPythonDependencyObservations } from '../../runtime/hep-business-runtime/adapter/python-dependency-probe.mts'

/** 业务编译仅使用当前标准 Runtime 的依赖，不能回退到平台或 DSH 的同名包。 */
export function standardNodeModulesRoot(programRoot: string, arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64'): string {
  const installed = join(programRoot, '.hep/toolchain/installed/standard-node/node_modules')
  return existsSync(installed) ? installed : workspaceLocalPath(programRoot, 'deploy-platform-assets', arch, 'standard-node/node_modules')
}
