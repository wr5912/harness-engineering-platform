import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { nativePlugins, platformSupportSources, pluginCatalogSourcePath, programPluginCatalogFile } from '../../hep-context/contracts/plugin-catalog.ts'
import { lfxPythonModuleValidator, lfxRuntimeDirectory } from './lfx-runtime-layout.ts'
import { nativeMcpManifestSource } from './native-manager-artifact.ts'

const participatingNodes = new Set(['H01', 'H03', 'H04', 'H10', 'H12', 'H14', 'H15', 'H18', 'H19', 'H20', 'R01', 'R02', 'R03'])
const historicalSupport = new Set(['support-composition-assets', 'support-business-mcp-access', 'support-host-context'])

function sourceFiles(programRoot: string, directory: string): string[] {
  return readdirSync(join(programRoot, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en')).flatMap(entry => {
    const file = `${directory}/${entry.name}`
    return entry.isDirectory() ? sourceFiles(programRoot, file)
      : entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : []
  })
}

export function mcpImplementationFiles(programRoot: string): string[] {
  const lfx = lfxRuntimeDirectory(programRoot)
  const catalog = programPluginCatalogFile(programRoot)
  const catalogSource = catalog && relative(programRoot, catalog)
  const implementationFiles = ['packages/host/hep-context/contracts/dsh-runtime.ts',
      'packages/tooling/hep-deploy/build/platform-bundles.mts', 'packages/tooling/hep-deploy/platform-support/plugin/package.json', 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml',
      'packages/tooling/hep-deploy/build/runtime-bundles.mts', 'packages/tooling/hep-deploy/build/business-boundary.mts',
      'packages/host/hep-context/contracts/platform-entry.ts', 'packages/host/hep-assets/contracts/business-identity.ts',
      'packages/host/hep-context/resources/directory-layout.json',
      'packages/host/hep-instances/package.json', 'packages/host/hep-instances/contracts/registration-identity.ts',
      'packages/host/hep-instances/contracts/business-instance.ts', 'packages/host/hep-instances/contracts/business-access.ts',
      'packages/host/hep-instances/contracts/gateway-registration.ts',
      'packages/host/hep-instances/contracts/route-projection.ts', 'packages/host/hep-instances/contracts/instance-access.ts',
      'apps/cli/agent-access-connector.mts', 'packages/host/hep-instances/contracts/resource-connector.ts',
      'packages/host/hep-context/contracts/workspace.ts', 'packages/host/hep-context/contracts/paths.ts',
      'packages/host/hep-context/contracts/applied-platform.ts',
      'packages/host/hep-evaluation/contracts/model-attempt.ts', 'packages/host/hep-evaluation/contracts/model-attempts.ts',
      'packages/host/hep-evaluation/contracts/workflow-model-route.ts',
      'packages/host/hep-business-control/contracts/runtime-control-state.ts',
      'packages/host/hep-business-control/contracts/provider-factories.ts',
      'packages/tooling/hep-deploy/build/business-packages.mts', 'packages/runtime/hep-business-runtime/adapter/runtime-package-layout.mts',
      'packages/tooling/hep-deploy/mcp-store-prepare.mts',
      'packages/tooling/hep-deploy/package.json', 'packages/tooling/hep-deploy/mcp-registry-maintenance.mts',
      'packages/tooling/hep-deploy/mcp-schema-migration.mts',
      'packages/tooling/hep-deploy/mcp-migration-layout.json', nativeMcpManifestSource]
  if (catalogSource) implementationFiles.push(catalogSource)
  for (const directory of ['agent-access', 'external']) {
    implementationFiles.push(...sourceFiles(programRoot, `packages/host/hep-instances/src/${directory}`))
  }
  implementationFiles.push('packages/host/hep-context/contracts/redaction.ts',
    'packages/host/hep-assets/contracts/asset-files.ts', 'packages/host/hep-assets/contracts/business-module.ts',
    'packages/host/hep-assets/contracts/candidate-path.ts',
    ...['hep_lfx.py', 'server.py', 'requirements.txt', 'python-runtime.json']
      .map(file => relative(programRoot, join(lfx, file))))
  implementationFiles.push('packages/tooling/hep-deploy/profile/native-package-links.mts')
  const validator = join(lfx, lfxPythonModuleValidator)
  if (existsSync(validator)) implementationFiles.push(relative(programRoot, validator))
  for (const node of nativePlugins(programRoot)) {
    if (participatingNodes.has(node.id)) implementationFiles.push(`${node.directory}/package.json`, ...sourceFiles(programRoot, `${node.directory}/src`),
      ...(node.id === 'H03' ? sourceFiles(programRoot, `${node.directory}/contracts`) : node.sourceContracts.map(entry => entry.source)))
  }
  if (catalogSource !== pluginCatalogSourcePath) {
    const legacySources = platformSupportSources(programRoot).flatMap(entry =>
      entry.source && historicalSupport.has(entry.entry) ? [entry.source] : [])
    implementationFiles.push(...legacySources.map(source => relative(programRoot, source)))
  }
  return [...new Set(implementationFiles)]
}
