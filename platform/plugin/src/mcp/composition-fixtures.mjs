import { registerHooks } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { businessModule, reportModuleImports } from '../../../extensions/business-module.mts'
import { standardNodeModulesRoot } from '../../../deploy/standard-dependencies.mts'

const configuredProgramRoot = process.env.HARNESS_PROGRAM_ROOT
const moduleProgramRoot = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '../../../..'))
const programRoot = configuredProgramRoot && existsSync(join(configuredProgramRoot, 'platform/plugin/src/mcp')) ? configuredProgramRoot : moduleProgramRoot
const parentURL = pathToFileURL(join(programRoot, 'platform/plugin/package.json')).href
const standardModules = process.env.HEP_TEST_STANDARD_NODE === '1' ? standardNodeModulesRoot(programRoot) : undefined
const standardParentURL = standardModules ? pathToFileURL(join(dirname(standardModules), 'package.json')).href : undefined
// 将同一目录交给业务测试的 esbuild nodePaths；Node 依赖由下面的 hook 解析。
if (standardModules) process.env.HEP_TEST_STANDARD_NODE_MODULES = standardModules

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

// 测试运行时使用程序锁定的依赖；业务仓库不复制 node_modules 或平台源码。
registerHooks({ resolve(specifier, context, next) {
  if (reportModuleImports.includes(specifier)) {
    const { file } = businessModule(process.env.HARNESS_ASSET_ROOT, specifier)
    return next(pathToFileURL(file).href, context)
  }
  if (specifier.startsWith('../compositions/')) return next(pathToFileURL(join(process.env.HARNESS_ASSET_ROOT, 'mcp/compositions', specifier.slice('../compositions/'.length))).href, context)
  if (specifier.startsWith('@hep-data/')) return next(pathToFileURL(join(process.env.HARNESS_ASSET_ROOT, specifier.slice('@hep-data/'.length))).href, context)
  if (specifier === '@harness-platform/mcp/business-module') return next(pathToFileURL(join(programRoot, 'platform/extensions/business-module.mts')).href, context)
  if (specifier === '@harness-platform/mcp/fixed-source') return next(pathToFileURL(join(programRoot, 'platform/extensions/fixed-source.mts')).href, context)
  for (const [prefix, targetRoot] of [['../../../plugin/', 'platform/plugin/'], ['../../../extensions/', 'platform/extensions/'], ['../../../testkit/', 'platform/testkit/']]) {
    if (specifier.startsWith(prefix)) return next(pathToFileURL(join(programRoot, targetRoot, specifier.slice(prefix.length))).href, context)
  }
  if (specifier.startsWith('@harness-platform/mcp/')) {
    const relative = specifier.slice('@harness-platform/mcp/'.length)
    const target = relative.endsWith('.ts') ? relative : relative + '.ts'
    return next(pathToFileURL(join(programRoot, 'platform/plugin/src/mcp', target)).href, context)
  }
  if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.includes(':')) {
    return resolvePackage(specifier, context, next)
  }
  return next(specifier, context)
} })
