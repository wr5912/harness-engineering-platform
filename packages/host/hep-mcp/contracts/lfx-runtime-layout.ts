import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { programPackageExports } from '../../hep-context/contracts/program-io.ts'

const owner = 'packages/host/hep-mcp'
const entry = './contracts/lfx-runtime-layout.ts'
export const lfxRuntimeResourcePath = `${owner}/resources/lfx`
export const lfxHistoricalRuntimePath = 'packages/tooling/hep-deploy/platform-support/mcp/lfx'
export const lfxPythonModuleValidator = 'validate_modules.py'

export function lfxRuntimeDirectory(root: string) {
  const declaration = programPackageExports(root, owner, 'LFX ')?.['./lfx-runtime-layout']
  if (declaration !== undefined && declaration !== entry) throw new Error('LFX 原生资源入口声明无效')
  if (declaration === undefined && lstatSync(join(root, owner, entry), { throwIfNoEntry: false })) {
    throw new Error('LFX 原生资源入口未声明')
  }
  const owned = lstatSync(join(root, lfxRuntimeResourcePath), { throwIfNoEntry: false })
  const relative = declaration === entry || owned ? lfxRuntimeResourcePath : lfxHistoricalRuntimePath
  const directory = join(root, relative)
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (stat && (!stat.isDirectory() || realpathSync(directory) !== join(realpathSync(root), relative))) {
    throw new Error('LFX 原生资源目录必须来自所选程序根：' + relative)
  }
  return directory
}
