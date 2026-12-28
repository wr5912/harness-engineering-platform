import { createHash } from 'node:crypto'
import { access, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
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
const aliases = { '@mcp/inspection': join(directory, 'src/inspection/index.ts'), '@harness-platform/security-operations': join(directory, 'src'), '@harness-platform/mcp': join(programRoot, 'platform/plugin/src/mcp') }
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
  for (const path of paths) await visit(path, path.startsWith(programRoot + '/') ? 'program/' + path.slice(programRoot.length + 1) : 'data/' + path.slice(assetRoot.length + 1))
  return hash.digest('hex')
}
const { catalog } = readCompositions(join(data, 'compositions.json'))
const ids = [...new Set(catalog.compositions.flatMap(entry => [entry.draft, entry.published, ...(entry.versions ?? []).map(version => version.config)])
  .filter(config => config?.workflow).map(config => config.workflow))].sort()
const { build } = programRequire('esbuild')
const workflowDigests = Object.fromEntries(await Promise.all(ids.map(async id => {
  const compiled = await build({ absWorkingDir: data, entryPoints: [join(data, `compositions/${id}/src/index.ts`)], bundle: true,
    write: false, platform: 'node', target: 'node24', format: 'esm', packages: 'external', metafile: true, logLevel: 'silent',
    alias: aliases })
  const paths = Object.keys(compiled.metafile.inputs).map(path => resolve(data, path)).sort()
  return [id, sourceTreeDigest({ program: programRoot, data: assetRoot }, [...paths, join(directory, 'src/soc.ts'), fileURLToPath(import.meta.url)])]
})))
const sourceDigest = await digest([join(directory, 'src'), join(directory, 'algorithm'), ...ids.map(id => join(data, `compositions/${id}/src`)), fileURLToPath(import.meta.url), join(directory, 'package.json'), ...['pnpm-lock.yaml', 'src/mcp/source-digest.ts', 'src/mcp/workflow-graph.ts', 'src/mcp/lfx-assets.ts', 'src/mcp/lfx-runtime.ts', 'src/evaluation/model-attempts.ts'].map(path => join(programRoot, 'platform/plugin', path))])
const output = join(data, '.local/build-cache', sourceDigest)
const compiled = await build({ entryPoints: [join(directory, 'src/index.ts')], outfile: join(output, 'plugin.js'), bundle: true, platform: 'node', target: 'node24', format: 'esm', packages: 'external', logLevel: 'silent', write: false, metafile: true,
  define: { __MCP_BUILD_DIGEST__: JSON.stringify(sourceDigest), __WORKFLOW_DIGESTS__: JSON.stringify(workflowDigests) },
  plugins: [{ name: 'mcp-contract', setup(builder) {
    builder.onResolve({ filter: /^@harness-platform\/mcp\// }, args => ({ path: join(programRoot, 'platform/plugin/src/mcp', args.path.split('/').at(-1) + '.ts') }))
    builder.onResolve({ filter: /^@harness-platform\/security-operations\// }, args => ({ path: join(directory, 'src', args.path.slice('@harness-platform/security-operations/'.length)) }))
    builder.onResolve({ filter: /^@mcp\/inspection$/ }, () => ({ path: join(directory, 'src/inspection/index.ts') }))
    builder.onResolve({ filter: /^@mcp\/workflows$/ }, () => ({ path: 'workflows', namespace: 'registered-workflows' }))
    builder.onLoad({ filter: /.*/, namespace: 'registered-workflows' }, () => ({ contents:
      ids.map((id, index) => `import { create as workflow${index} } from ${JSON.stringify(join(data, `compositions/${id}/src/index.ts`))}`).join('\n')
      + `\nexport default {${ids.map((id, index) => `${JSON.stringify(id)}:workflow${index}`).join(',')}}`, resolveDir: directory }))
  } }],
})
// 外部模块只能来自平台已声明的依赖；组合内部模块必须随制品打包。
const manifest = programRequire('./package.json')
const allowed = new Set(['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']
  .flatMap(field => Object.keys(manifest[field] ?? {})))
for (const { path, external } of Object.values(compiled.metafile.outputs).flatMap(file => file.imports)) {
  if (!external || isBuiltin(path)) continue
  const packageName = path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/')
  if (!allowed.has(packageName)) throw new Error(`安全运营扩展引用了未声明的外部依赖：${path}；组合内部模块应随制品打包`)
}
const { name, version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
await mkdir(output, { recursive: true })
await writeFile(join(output, 'plugin.js'), compiled.outputFiles[0].contents)
await writeFile(join(output, 'package.json'), JSON.stringify({ type: 'module', name, version }))
try { await symlink(join(programRoot, 'platform/plugin/node_modules'), join(output, 'node_modules'), 'dir') } catch (error) { if (error.code !== 'EEXIST') throw error }
process.stdout.write(output + '\n')
