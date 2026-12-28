import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeManagementPackages } from '@harness-engineering-platform/hep-context/plugin-catalog'
import { platformClientBuildOptions } from '../../../packages/client/hep-platform-client/build.mjs'

export const programRoot = fileURLToPath(new URL('../../../', import.meta.url))
export const pluginRoot = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
const plugins = nativeManagementPackages(programRoot)
export const client = plugins.find(node => node.id === 'C01')

export const clientSourceOptions = {
  ...platformClientBuildOptions(programRoot, client, plugins),
  absWorkingDir: pluginRoot,
  nodePaths: [join(pluginRoot, 'node_modules')],
  write: false,
  logLevel: 'silent',
}
