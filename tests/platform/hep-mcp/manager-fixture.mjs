import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { managerSources } from '../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { platformPluginTypeSources } from '../../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { linkPlatformFixtureModules } from '../../support/testkit.mts'
import { platformTestDependency } from './platform-dependencies.mjs'

const { build } = await platformTestDependency('esbuild')

export const programRoot = fileURLToPath(new URL('../../../', import.meta.url))
export const pluginRoot = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')

export async function buildMcpFixture(directory, contents, { define, alias } = {}) {
  await linkPlatformFixtureModules(directory)
  const outfile = join(directory, 'manager.mjs')
  await build({
    stdin: { contents, resolveDir: pluginRoot, loader: 'ts' },
    outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external',
    plugins: [managerSources], define, alias,
  })
  return outfile
}

export function buildMcpHostFixture(directory, contents, define) {
  const managedRpc = '@harness-engineering-platform/hep-business-control/managed-rpc'
  const source = platformPluginTypeSources(programRoot)[managedRpc]?.[0]
  if (!source) throw new Error('缺少 H04 的管理 RPC 源码出口')
  return buildMcpFixture(directory, contents, { define, alias: { [managedRpc]: source } })
}
