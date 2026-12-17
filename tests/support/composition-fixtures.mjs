import { registerHooks } from 'node:module'
import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { businessModule, reportModuleImports } from '../../packages/host/hep-assets/contracts/business-module.ts'
import { workflowImports } from '@harness-engineering-platform/hep-mcp/workflow-imports'
import { standardNodeModulesRoot } from '@harness-engineering-platform/hep-deploy/standard-dependencies'
import { nativeManagementPackages, platformSupportSources, programPluginCatalogFile } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'

const configuredProgramRoot = process.env.HARNESS_PROGRAM_ROOT
const moduleProgramRoot = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '../..'))
const programRoot = configuredProgramRoot && programPluginCatalogFile(configuredProgramRoot) ? configuredProgramRoot : moduleProgramRoot
const parentURL = pathToFileURL(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')).href
const workflowAliases = workflowImports(programRoot, process.env.HARNESS_ASSET_ROOT).aliases
const standardModules = process.env.HEP_TEST_STANDARD_NODE === '1' ? standardNodeModulesRoot(programRoot) : undefined
const standardParentURL = standardModules ? pathToFileURL(join(dirname(standardModules), 'package.json')).href : undefined
if (standardModules) process.env.HEP_TEST_STANDARD_NODE_MODULES = standardModules
const management = nativeManagementPackages(moduleProgramRoot)
const mcp = management.find(node => node.id === 'H03')
const mcpFixtureEntries = new Set(['./client-http', './composition-source', './contract-probe', './discovery', './draft-bindings',
  './http', './lfx-authoring', './lfx-workflow-module', './openapi-client', './openapi-http', './openapi-manager', './signed-read'])
const mcpSources = new Map(mcp && [...mcp.entries.filter(entry => mcpFixtureEntries.has(entry.key)), ...mcp.sourceContracts]
  .map(entry => [mcp.package + entry.key.slice(1), pathToFileURL(join(moduleProgramRoot, entry.source)).href]))
const compositionSupport = new Set(['support-host-context', 'support-persistence', 'support-business-control-services',
  'support-composition-assets', 'support-mcp-workspace'])
for (const { entry, specifier, source } of platformSupportSources(moduleProgramRoot)) {
  if (source && compositionSupport.has(entry)) mcpSources.set(specifier, pathToFileURL(source).href)
}
const persistence = management.find(node => node.id === 'H14')
const contractStore = persistence?.sourceContracts.find(entry => entry.key === './mcp-contracts')
if (contractStore) mcpSources.set(persistence.package + contractStore.key.slice(1), pathToFileURL(join(moduleProgramRoot, contractStore.source)).href)

function resolvePackage(specifier, context, next) {
  const candidates = standardParentURL ? [context.parentURL, standardParentURL] : [context.parentURL]
  for (const base of candidates) {
    try { return next(specifier, { ...context, parentURL: base }) }
    catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' && error.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
  return next(specifier, { ...context, parentURL })
}

registerHooks({ resolve(specifier, context, next) {
  const source = mcpSources.get(specifier)
  if (source) return next(context.conditions.includes('require') ? fileURLToPath(source) : source, context)
  if (reportModuleImports.includes(specifier)) {
    const { file } = businessModule(process.env.HARNESS_ASSET_ROOT, specifier)
    return next(pathToFileURL(file).href, context)
  }
  if (specifier.startsWith('../compositions/')) return next(pathToFileURL(join(process.env.HARNESS_ASSET_ROOT, 'mcp/compositions', specifier.slice('../compositions/'.length))).href, context)
  if (specifier.startsWith('@hep-data/')) return next(pathToFileURL(join(process.env.HARNESS_ASSET_ROOT, specifier.slice('@hep-data/'.length))).href, context)
  if (Object.hasOwn(workflowAliases, specifier)) return next(pathToFileURL(workflowAliases[specifier]).href, context)
  if (workflowAliases['@harness-platform/mcp'] && specifier.startsWith('@harness-platform/mcp/')) {
    const relative = specifier.slice('@harness-platform/mcp/'.length)
    const target = relative.endsWith('.ts') ? relative : relative + '.ts'
    return next(pathToFileURL(join(workflowAliases['@harness-platform/mcp'], target)).href, context)
  }
  if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.includes(':')) {
    return resolvePackage(specifier, context, next)
  }
  return next(specifier, context)
} })
