import { build as esbuild, type BuildOptions, type BuildResult, type OutputFile, type Plugin } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { assertBusinessMcpBoundary, runtimeImports } from './business-boundary.mts'
import { readRuntimeRole, type RuntimeRole } from '../../runtime/adapters/dsh-container/runtime-role.mts'

export const managerSource = fileURLToPath(new URL('../../plugins/mcp-manager', import.meta.url))
const managerEntries = new Map([
  ['harness-mcp-client-core', 'mcp-client-core.ts'],
  ['harness-mcp-group-server', 'mcp-group-server.ts'],
  ['harness-mcp-platform-gateway', 'mcp-platform-gateway.ts'],
  ['harness-mcp-manager-core', 'mcp-client-core.ts'],
  ['harness-mcp-manager-server', 'mcp-platform-gateway.ts'],
  ['harness-mcp-manager-openapi', 'openapi.ts'],
  ['harness-mcp-manager-client', 'client.tsx'],
])
export const managerSources: Plugin = {
  name: 'mcp-manager-sources',
  setup(build) {
    build.onResolve({ filter: /^harness-mcp-/ }, args => {
      const path = managerEntries.get(args.path)
      if (path) return { path, namespace: 'manager-source' }
    })
    build.onResolve({ filter: /^\.\/(?:mcp-client-core|mcp-group-server|openapi)\.ts$/, namespace: 'manager-source' }, ({ path }) =>
      ({ path: path.slice(2), namespace: 'manager-source' }))
    build.onLoad({ filter: /.*/, namespace: 'manager-source' }, async ({ path }) => {
      let contents = await readFile(resolve(managerSource, path), 'utf8')
      if (path === 'client.tsx') {
        const original = contents
        const start = original.indexOf('    const formName =')
        const end = original.indexOf('    function apply(ctx)')
        if (start < 0 || end <= start) throw new Error('MCP 管理客户端装载合同已变化')
        const client = original.slice(start, end)
        contents = `import * as React from 'react'; const { useEffect, useState, useRef } = React;
import { connectionIssue } from './connection.ts';
import { copyText } from './clipboard.ts';
import { matchResourceAddress } from './resource-address.ts';
import { createParameterEditor, initialArguments, parameterErrors, templateParameterSchema } from './debug-parameters.tsx';
const ParameterEditor = createParameterEditor(React);
${client}
export { Manager };`
      } else if (path === 'mcp-client-core.ts') {
        contents = contents
          .replace("transport: 'streamable-http',\n              serverName:", "transport: 'streamable-http',\n              ...(server.platformComposition ? { toolCallTimeoutMs: 36 * 60_000 } : {}),\n              serverName:")
          .replace('Boolean(server.specUrl || resolvedUrl(server))', 'Boolean(server.platformComposition || server.specUrl || resolvedUrl(server))')
          .replace('!(server.specUrl || resolvedUrl(server))', '!(server.platformComposition || server.specUrl || resolvedUrl(server))')
          .replace('source.tools.map(({ name, description }: any) => ({ name, description }))', 'source.tools.map(({ name, description, inputSchema }: any) => ({ name, description, inputSchema }))')
        // 从同一个原生 HTTP 处理函数提取业务 dispatch，供 AI 工具复用。
        const adminStart = contents.indexOf("  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/mcp-manager'")
        const dispatchStart = contents.indexOf('      const server = current.servers.find', adminStart)
        const dispatchEnd = contents.indexOf('    } catch (error)', dispatchStart)
        if (adminStart < 0 || dispatchStart < 0 || dispatchEnd < 0) throw new Error('MCP 管理 dispatch 合同已变化')
        const dispatchBody = contents.slice(dispatchStart, dispatchEnd).replaceAll('send(res, ', 'reply(')
        const dispatcher = `  const runPlatformDispatch = async (request: any, signal?: AbortSignal) => {
          signal?.throwIfAborted()
          const current = snapshot(config)
          const timeoutMs = Number.isSafeInteger(request.timeoutMs) && request.timeoutMs > 0 && request.timeoutMs <= 36 * 60_000 ? request.timeoutMs : undefined
          current.servers = current.servers.map((server: any) => ({ ...server, platformSignal: signal, platformTimeoutMs: timeoutMs, platformWorkspaceId: config.workspaceId }))
          const reply = (status: number, value: any) => ({ status, value })
          try { ${dispatchBody} } catch (error) { return reply(400, errorResponse(error)) }
        }
        const platformDispatch = (request: any, signal?: AbortSignal) => config.withManagement
          ? config.withManagement(() => runPlatformDispatch(request, signal)) : runPlatformDispatch(request, signal)
        config.platformDispatch?.(platformDispatch)
`
        contents = contents.slice(0, dispatchStart) + `      const outcome = await platformDispatch(request, signal)
      if (!signal.aborted && !res.destroyed) return send(res, outcome.status, outcome.value)
` + contents.slice(dispatchEnd)
        contents = contents.slice(0, adminStart) + dispatcher + contents.slice(adminStart)
      }
      return { contents, loader: path === 'client.tsx' ? 'tsx' : 'ts', resolveDir: managerSource }
    })
  },
}

const pluginDirectory = fileURLToPath(new URL('./', import.meta.url))
const managedEntries: [artifact: string, source: string][] = [['mcp-manager.js', 'src/mcp/manager.ts'], ['business-runtime.js', 'src/business-control/runtime.ts']]
const boundaryOptions = { bundle: true, metafile: true, platform: 'node', target: 'node24', format: 'esm',
  legalComments: 'none', plugins: [managerSources] } satisfies BuildOptions
const standaloneOptions = { ...boundaryOptions, absWorkingDir: pluginDirectory, entryPoints: {
  'standalone-bootstrap': 'src/standalone/bootstrap.ts', 'standalone-plugin': 'src/standalone/plugin.ts',
  'standalone-connection': 'src/standalone/connection.ts',
  'standalone-bridge': 'src/standalone/bridge.ts', 'standalone-knowledge': 'src/standalone-knowledge/index.ts',
}, outdir: 'lib', packages: 'bundle',
  external: ['@deepseek-ai/*'],
  banner: { js: "import { createRequire as __standaloneCreateRequire } from 'node:module'; const require = __standaloneCreateRequire(import.meta.url);" } } satisfies BuildOptions
const managedOptions = ([artifact, source]: [string, string], directory = 'lib') => ({
  ...boundaryOptions, entryPoints: [source], outfile: join(directory, artifact), packages: 'external',
} satisfies BuildOptions)
export const nativeMcpOptions = { ...standaloneOptions, entryPoints: ['src/standalone/native-mcp.ts'],
  outdir: undefined, outfile: 'lib/native-mcp/index.mjs' } satisfies BuildOptions

/** 构建前校验复用实际入口，纯内存读取 esbuild 依赖图。 */
export async function checkBusinessMcpDependencies() {
  const build = (options: BuildOptions & { metafile: true }) => esbuild({ ...bundleDefaults, ...options, write: false, logLevel: 'silent' })
  for (const entry of managedEntries) assertBusinessMcpBoundary(await build(managedOptions(entry)), { role: 'managed', cwd: pluginDirectory })
  assertBusinessMcpBoundary(await build(standaloneOptions), { role: 'standalone', cwd: pluginDirectory })
  assertBusinessMcpBoundary(await build(nativeMcpOptions), { role: 'native-mcp', cwd: pluginDirectory })
}

function stableDependencyComments(ts: typeof import('typescript'), file: OutputFile, labels: ReadonlyMap<string, string>) {
  const text = file.text
  const source = ts.createSourceFile(file.path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const comments = source.statements.flatMap(statement => ts.getLeadingCommentRanges(text, statement.pos) ?? [])
  const chunks: string[] = []
  let start = 0
  for (const { pos, end } of comments) {
    const label = labels.get(text.slice(pos, end))
    if (label === undefined) continue
    chunks.push(text.slice(start, pos), label)
    start = end
  }
  return chunks.length ? chunks.join('') + text.slice(start) : file.contents
}

/** 保持 pnpm 的真实模块解析，只重写指向链接外部依赖树的 esbuild 模块注释。 */
export async function writeStandaloneBundles(result: BuildResult<{ write: false, metafile: true }>, cwd = pluginDirectory) {
  const dependencyRoot = relative(cwd, realpathSync(join(cwd, 'node_modules')))
  const prefix = dependencyRoot + '/'
  const labels = new Map(dependencyRoot === 'node_modules' ? [] : Object.keys(result.metafile.inputs)
    .filter(path => path.startsWith(prefix))
    .map(path => [`// ${path}`, `// node_modules/${path.slice(prefix.length)}`]))
  const ts = labels.size ? (await import('typescript')).default : undefined
  await Promise.all(result.outputFiles.map(file => writeFile(file.path, ts ? stableDependencyComments(ts, file, labels) : file.contents)))
}

const bundleDefaults = { absWorkingDir: pluginDirectory, nodePaths: [join(pluginDirectory, 'node_modules')] }

export function buildRuntimeWeb(outputDirectory?: string) {
  execFileSync(process.execPath, [fileURLToPath(new URL('../../runtime/adapters/dsh-web/build.mjs', import.meta.url)),
    ...(outputDirectory ? ['--out-dir', resolve(outputDirectory, 'dsh-web')] : [])], { stdio: 'inherit' })
}

export async function buildRuntimeBundles(outputDirectory: string, role: RuntimeRole) {
  // 宿主机镜像预检使用实际业务制品的依赖投影，校验制品摘要和所需外部模块。
  const artifacts = await Promise.all(managedEntries.map(async entry => {
    const [artifact] = entry
    const options = managedOptions(entry, outputDirectory)
    const result = assertBusinessMcpBoundary(await esbuild({ ...bundleDefaults, ...options }), { role: 'managed', cwd: pluginDirectory })
    const bytes = await readFile(options.outfile)
    return { artifact, sha256: createHash('sha256').update(bytes).digest('hex'), imports: runtimeImports(result) }
  }))
  await writeFile(join(outputDirectory, 'business-runtime-dependencies.json'), JSON.stringify({ schemaVersion: 1, artifacts }, null, 2) + '\n')
  await esbuild({ ...bundleDefaults, entryPoints: ['src/models/binding-runtime.ts'], outfile: join(outputDirectory, 'model-binding-runtime.js'), bundle: true,
    platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
  if (role === 'standalone') {
    const standalone = assertBusinessMcpBoundary(await esbuild({ ...bundleDefaults, ...standaloneOptions, outdir: outputDirectory, write: false }), { cwd: pluginDirectory })
    await writeStandaloneBundles(standalone)
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'out-dir': { type: 'string' } } })
  const [role] = positionals
  if (!role || positionals.length !== 1 || values['out-dir'] === '') throw new Error('用法：node build-runtime.mts managed|standalone [--out-dir DIRECTORY]')
  const runtimeRole = readRuntimeRole(role)
  buildRuntimeWeb(values['out-dir'])
  await buildRuntimeBundles(values['out-dir'] ? resolve(values['out-dir']) : join(pluginDirectory, 'lib'), runtimeRole)
}
