import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { access, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { managerHome } from '../../manager-home.mts'

const directory = dirname(fileURLToPath(import.meta.url))
const programRoot = resolve(directory, '../../..')
const assetRoot = process.env.HARNESS_ASSET_ROOT
if (!assetRoot) throw new Error('构建扩展需要 HARNESS_ASSET_ROOT')
if (process.argv.includes('--path')) {
  const sources = JSON.parse(await readFile(join(managerHome(assetRoot), 'profiles/harness-platform/harness-platform.sources.json'), 'utf8'))
  const records = (sources.extensions ?? []).filter(item => item?.id === 'security-operations-compositions')
  if (records.length !== 1 || typeof records[0].output !== 'string') throw new Error('组合扩展没有已构建制品记录；请先运行平台 prepare')
  const output = resolve(assetRoot, records[0].output), path = relative(assetRoot, output)
  if (!['.local/build-cache/', 'mcp/.local/build-cache/'].some(prefix => path.startsWith(prefix))) throw new Error('组合扩展制品不属于当前数据工作区')
  await access(join(output, 'plugin.js'))
  process.stdout.write(output + '\n')
  process.exit(0)
}
const data = join(assetRoot, 'mcp')
const { ASSET_ALERTS_IMPORT, COMPOSITION_TEMPLATES_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, REPORT_DOCUMENT_IMPORT, THREAT_REPLAY_IMPORT, THREAT_SOURCE_IMPORT, THREAT_STAGE_PROGRAM_IMPORT, THREAT_TOOL_RECEIPT_IMPORT, assertReportModuleImports,
  businessModule, reportModuleBindings } = await import('../../extensions/business-module.mts')
const { copyFixedSource, readBusinessFixedSource } = await import('../../extensions/fixed-source.mts')
const workflowImportsFile = join(programRoot, 'platform/plugin/src/mcp/workflow-imports.ts')
const { workflowImports, workflowSourceDirectory } = await import(workflowImportsFile)
const { modules, unresolved, aliases: reportAliases } = reportModuleBindings(assetRoot)
const extensionLeaves = [
  [ASSET_ALERTS_IMPORT, '资产告警'], [COMPOSITION_TEMPLATES_IMPORT, '编排模板'],
  [THREAT_REPLAY_IMPORT, '研判复播制品'], [THREAT_STAGE_PROGRAM_IMPORT, '研判阶段程序'],
  [THREAT_TOOL_RECEIPT_IMPORT, '研判工具回执'],
  [DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, '诊断提议提示词'],
]
  .map(([specifier, label]) => ({ specifier, label, ...businessModule(assetRoot, specifier) }))
if (unresolved.has(REPORT_DOCUMENT_IMPORT)) throw unresolved.get(REPORT_DOCUMENT_IMPORT)
const threatSource = readBusinessFixedSource(assetRoot, THREAT_SOURCE_IMPORT)
const { threatSourceEntrypoints } = await import('./src/threat/source.ts')
threatSourceEntrypoints(threatSource)
const fixedSources = new Map([...modules.values(), ...extensionLeaves].map(entry => [entry.file, 'business/' + entry.path]))
fixedSources.set(threatSource.file, 'business/' + threatSource.path)
const fixedRoots = Object.fromEntries([...fixedSources].map(([file, name]) => [name, file]))
const imports = workflowImports(programRoot)
const aliases = { ...imports.aliases, ...reportAliases }
const workflowFiles = new Set([...modules.values()].map(entry => entry.file))
const workflowCompilerInputs = [workflowImportsFile, ...imports.declarations]
const programRequire = createRequire(join(programRoot, 'platform/plugin/package.json'))
const { sourceTreeDigest } = await import(join(programRoot, 'platform/plugin/src/mcp/source-digest.ts'))
const { readCompositions } = await import(join(programRoot, 'platform/plugin/src/mcp/compositions.ts'))
async function digest(paths) {
  const hash = createHash('sha256')
  async function visit(path, name) {
    const entries = await readdir(path, { withFileTypes: true }).catch(error => error.code === 'ENOTDIR' ? null : Promise.reject(error))
    if (!entries) { hash.update(name).update('\0').update(await readFile(path)); return }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) await visit(join(path, entry.name), `${name}/${entry.name}`)
  }
  for (const path of paths) {
    const source = fixedSources.get(path) ?? (path.startsWith(programRoot + '/') ? 'program/' + path.slice(programRoot.length + 1)
      : 'data/' + path.slice(assetRoot.length + 1))
    await visit(path, source)
  }
  return hash.digest('hex')
}
const { catalog } = readCompositions(join(data, 'compositions.json'))
const workflowEntry = id => join(data, 'compositions', id, 'src', 'index.ts')
// 有现行源码的工作流仍可建立草稿。仅有冻结包时按归档装载。
const ids = [...new Set(catalog.compositions.flatMap(entry => [entry.draft, entry.published, ...(entry.versions ?? []).map(version => version.config)])
  .filter(config => config?.workflow && (!config.flowDigest || existsSync(workflowEntry(config.workflow)))).map(config => config.workflow))].sort()
const { build } = programRequire('esbuild')
const workflowDigests = Object.fromEntries(await Promise.all(ids.map(async id => {
  const own = workflowSourceDirectory(data, id)
  const compiled = await build({ absWorkingDir: data, entryPoints: [workflowEntry(id)], bundle: true,
    write: false, platform: 'node', target: 'node24', format: 'esm', packages: 'external', metafile: true, logLevel: 'silent',
    alias: aliases, external: [...unresolved.keys()] })
  assertReportModuleImports(compiled.metafile, unresolved)
  const paths = Object.keys(compiled.metafile.inputs).map(path => resolve(data, path)).sort()
  for (const path of paths) {
    const file = realpathSync(path)
    if (!workflowFiles.has(file) && !imports.permits(file, own, true)) {
      throw new Error('LFX TypeScript 依赖超出本编排或平台 MCP 框架，业务模块只允许已登记业务导出')
    }
  }
  return [id, sourceTreeDigest({ program: programRoot, data: assetRoot, ...fixedRoots },
    [...paths, ...workflowCompilerInputs, join(programRoot, 'platform/plugin/src/mcp/soc.ts'), fileURLToPath(import.meta.url)])]
})))
const frameworkInputs = ['pnpm-lock.yaml', 'src/mcp/source-digest.ts', 'src/mcp/workflow-graph.ts',
  'src/mcp/compositions.ts', 'src/mcp/definition.ts', 'src/mcp/extension.ts', 'src/mcp/lfx-assets.ts',
  'src/mcp/lfx-runtime.ts', 'src/mcp/lfx-source-lock.ts', 'src/evaluation/model-attempts.ts']
const sourceDigest = await digest([...fixedSources.keys(), join(programRoot, 'platform/extensions/business-module.mts'), join(directory, 'src'), join(programRoot, 'platform/extensions/fixed-source.mts'), ...ids.map(id => join(data, `compositions/${id}/src`)), fileURLToPath(import.meta.url), ...workflowCompilerInputs, join(directory, 'package.json'), ...frameworkInputs.map(path => join(programRoot, 'platform/plugin', path))])
const output = join(data, '.local/build-cache', sourceDigest)
const pluginFile = join(output, 'plugin.js')
const compiled = await build({ absWorkingDir: programRoot, entryPoints: [join(directory, 'src/index.ts')], outfile: pluginFile,
  bundle: true, write: false, metafile: true, platform: 'node', target: 'node24', format: 'esm', packages: 'external', logLevel: 'silent',
  alias: { ...aliases, ...Object.fromEntries(extensionLeaves.map(({ specifier, file }) => [specifier, file])) },
  define: { __MCP_BUILD_DIGEST__: JSON.stringify(sourceDigest), __WORKFLOW_DIGESTS__: JSON.stringify(workflowDigests),
    __THREAT_SOURCE_MANIFEST_SHA256__: JSON.stringify(threatSource.lock.sha256),
    __THREAT_SOURCE_MANIFEST_BYTES__: JSON.stringify(threatSource.lock.bytes) },
  plugins: [{ name: 'mcp-contract', setup(builder) {
    builder.onResolve({ filter: /^@mcp\/workflows$/ }, () => ({ path: 'workflows', namespace: 'registered-workflows' }))
    builder.onLoad({ filter: /.*/, namespace: 'registered-workflows' }, () => ({ contents:
      ids.map((id, index) => `import { create as workflow${index} } from ${JSON.stringify(workflowEntry(id))}`).join('\n')
      + `\nexport default {${ids.map((id, index) => `${JSON.stringify(id)}:workflow${index}`).join(',')}}`, resolveDir: directory }))
  } }],
})
const compiledInputs = new Map(Object.entries(compiled.metafile.inputs).map(([path, input]) => [resolve(programRoot, path), input]))
// esbuild 将对象常量记为虚拟导入，静态业务导出无额外模块依赖。
for (const { file, label } of extensionLeaves) {
  const input = compiledInputs.get(file)
  if (!input || input.imports.some(entry => entry.path !== '<define:__WORKFLOW_DIGESTS__>')) {
    throw new Error(`${label}业务模块必须为无依赖的固定导出`)
  }
}
await mkdir(output, { recursive: true })
await copyFixedSource(join(output, 'fixed-source'), threatSource)
await writeFile(pluginFile, compiled.outputFiles[0].contents)
const { name, version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
await writeFile(join(output, 'package.json'), JSON.stringify({ type: 'module', name, version }))
try { await symlink(join(programRoot, 'platform/plugin/node_modules'), join(output, 'node_modules'), 'dir') } catch (error) { if (error.code !== 'EEXIST') throw error }
process.stdout.write(output + '\n')
