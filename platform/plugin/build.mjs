import { build as esbuild } from 'esbuild'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { assertBusinessMcpBoundary, runtimeImports } from './business-boundary.mts'
import { mcpImplementationFiles } from './src/mcp/implementation-files.mts'

export { assertBusinessMcpBoundary } from './business-boundary.mts'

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
export const managerSources = {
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
const managedEntries = [['mcp-manager.js', 'src/mcp/manager.ts'], ['business-runtime.js', 'src/business-control/runtime.ts']]
const boundaryOptions = { bundle: true, metafile: true, platform: 'node', target: 'node24', format: 'esm',
  legalComments: 'none', plugins: [managerSources] }
const standaloneOptions = { ...boundaryOptions, absWorkingDir: pluginDirectory, entryPoints: {
  'standalone-bootstrap': 'src/standalone/bootstrap.ts', 'standalone-plugin': 'src/standalone/plugin.ts',
  'standalone-connection': 'src/standalone/connection.ts',
  'standalone-bridge': 'src/standalone/bridge.ts', 'standalone-knowledge': 'src/standalone-knowledge/index.ts',
}, outdir: 'lib', packages: 'bundle',
  external: ['@deepseek-ai/*'],
  banner: { js: "import { createRequire as __standaloneCreateRequire } from 'node:module'; const require = __standaloneCreateRequire(import.meta.url);" } }
const managedOptions = ([artifact, source]) => ({ ...boundaryOptions, entryPoints: [source], outfile: `lib/${artifact}`, packages: 'external' })
const nativeMcpOptions = { ...standaloneOptions, entryPoints: ['src/standalone/native-mcp.ts'],
  outdir: undefined, outfile: 'lib/native-mcp/index.mjs' }

/** 构建前校验复用实际入口，纯内存读取 esbuild 依赖图。 */
export async function checkBusinessMcpDependencies() {
  const build = options => esbuild({ ...options, absWorkingDir: pluginDirectory, nodePaths: [join(pluginDirectory, 'node_modules')],
    write: false, logLevel: 'silent' })
  for (const entry of managedEntries) assertBusinessMcpBoundary(await build(managedOptions(entry)), { role: 'managed', cwd: pluginDirectory })
  assertBusinessMcpBoundary(await build(standaloneOptions), { role: 'standalone', cwd: pluginDirectory })
  assertBusinessMcpBoundary(await build(nativeMcpOptions), { role: 'standalone', cwd: pluginDirectory })
}

function stableDependencyComments(ts, file, labels) {
  const text = file.text
  const source = ts.createSourceFile(file.path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const comments = source.statements.flatMap(statement => ts.getLeadingCommentRanges(text, statement.pos) ?? [])
  const chunks = []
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
export async function writeStandaloneBundles(result, cwd = pluginDirectory) {
  const dependencyRoot = relative(cwd, realpathSync(join(cwd, 'node_modules')))
  const prefix = dependencyRoot + '/'
  const labels = new Map(dependencyRoot === 'node_modules' ? [] : Object.keys(result.metafile.inputs)
    .filter(path => path.startsWith(prefix))
    .map(path => [`// ${path}`, `// node_modules/${path.slice(prefix.length)}`]))
  const ts = labels.size ? (await import('typescript')).default : undefined
  await Promise.all(result.outputFiles.map(file => writeFile(file.path, ts ? stableDependencyComments(ts, file, labels) : file.contents)))
}

async function main() {
// 验收可显式指定产物目录，避免覆盖运行中平台正在观察的 lib。
const outputArgument = process.argv.indexOf('--out-dir')
const outputDirectory = outputArgument < 0 ? 'lib' : process.argv[outputArgument + 1]
if (!outputDirectory || (process.argv.length !== 2 && (process.argv.length !== 4 || outputArgument !== 2))) throw new Error('用法：node build.mjs [--out-dir DIRECTORY]')
const outputPath = path => path === 'lib' ? outputDirectory : path.startsWith('lib/') ? join(outputDirectory, path.slice(4)) : path === 'business' && outputArgument >= 0 ? join(outputDirectory, 'business') : path
const build = options => esbuild({ nodePaths: [fileURLToPath(new URL('./node_modules', import.meta.url))], ...options, ...(options.outfile ? { outfile: outputPath(options.outfile) } : {}), ...(options.outdir ? { outdir: outputPath(options.outdir) } : {}) })
execFileSync(process.execPath, [fileURLToPath(new URL('../../runtime/adapters/dsh-web/build.mjs', import.meta.url)), ...(outputArgument >= 0 ? ['--out-dir', resolve(outputDirectory, 'dsh-web')] : [])], { stdio: 'inherit' })

const { name } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
// 固定已打包执行代码的身份，不能用运行时工作树替代实际装载制品。
const implementationFiles = mcpImplementationFiles(fileURLToPath(new URL('../../', import.meta.url)))
const implementationHash = createHash('sha256')
const implementationSources = []
for (const file of implementationFiles) {
  const bytes = await readFile(new URL('../../' + file, import.meta.url))
  implementationHash.update(file).update('\0').update(bytes)
  implementationSources.push({ path: file, sha256: createHash('sha256').update(bytes).digest('hex') })
}
const implementationDigest = implementationHash.digest('hex')
const implementationDefine = { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify(implementationDigest) }
// 服务端模块独立装载，跨入口共享业务上下文、连接池及控制服务。
const platformBuild = await build({
  entryPoints: {
    index: 'src/index.ts',
    'hep-gateway': 'src/modules/gateway.ts',
    'hep-business-control': 'src/modules/business.ts',
    'hep-evaluation': 'src/modules/evaluation.ts',
    'hep-assistant-tools': 'src/modules/assistant.ts',
    'platform-mcp-manager': 'src/mcp/platform-manager.ts',
  },
  outdir: 'lib',
  bundle: true,
  splitting: true,
  metafile: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  packages: 'external',
  loader: { '.svg': 'dataurl' },
  legalComments: 'none',
  define: implementationDefine,
  plugins: [managerSources],
})
// 构建投影仅记录实际参与实现摘要的文件，不作为可编辑来源。
await writeFile(outputPath('lib/composition-source-index.json'), JSON.stringify({ schema_version: 1, source_digest: implementationDigest, files: implementationSources,
  artifacts: await Promise.all(Object.keys(platformBuild.metafile.outputs).sort().map(async path => ({
    path: relative(resolve('../..'), resolve(path)), sha256: createHash('sha256').update(await readFile(path)).digest('hex'),
  }))) }, null, 2) + '\n')
await build({ entryPoints: ['src/branding-config.ts'], outfile: 'lib/branding-config.js', bundle: true,
  platform: 'node', target: 'node20', format: 'esm', packages: 'external', legalComments: 'none' })
// 标准运行镜像的输入由受管业务产物的构建图生成。独立包的分组服务有自己的闭包。
const managedArtifacts = await Promise.all(managedEntries.map(async entry => {
  const [artifact] = entry
  const result = assertBusinessMcpBoundary(await build({ ...managedOptions(entry), define: implementationDefine }), { role: 'managed' })
  const bytes = await readFile(outputPath(`lib/${artifact}`))
  return { artifact, sha256: createHash('sha256').update(bytes).digest('hex'), imports: runtimeImports(result) }
}))
await writeFile(outputPath('lib/business-runtime-dependencies.json'), JSON.stringify({ schemaVersion: 1, artifacts: managedArtifacts }, null, 2) + '\n')
await build({ entryPoints: ['src/agent-access/connector.ts'], outfile: 'lib/agent-access-connector.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/business-control/index.ts'], outfile: 'lib/business-gateway.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/business-control/core.ts'], outfile: 'lib/business-control.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/models/runtime.ts'], outfile: 'lib/model-runtime.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/models/binding-runtime.ts'], outfile: 'lib/model-binding-runtime.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: {
  'evaluation-wait': '../../runtime/adapters/dsh-container/evaluation-wait.mts',
  'dsh-eval-common': '../../runtime/adapters/dsh-container/dsh-eval-common.mjs',
}, outdir: 'lib', outExtension: { '.js': '.mjs' }, bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
// Worker 与主插件同目录，源码运行则直接使用相邻的 worker.ts。
await build({ entryPoints: { 'document-parser': 'src/documents/index.ts', 'document-parser-worker': 'src/documents/worker.ts' }, outdir: 'lib', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/deployment/worker.ts'], outfile: 'lib/agent-deployment-worker.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/sdk/worker.ts'], outfile: 'lib/sdk-worker.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
// 独立包复用镜像锁定的 DSH SDK；其余运行依赖随薄入口打入制品。
const standalone = assertBusinessMcpBoundary(await build({ ...standaloneOptions, define: implementationDefine, write: false }), { cwd: pluginDirectory })
await writeStandaloneBundles(standalone)
// 原生 Web Profile 由程序挂载这组制品；独立 Runtime 镜像中的引导入口保持固定。
const nativeMcp = assertBusinessMcpBoundary(await build({ ...nativeMcpOptions, write: false }))
await build({ entryPoints: ['../../plugins/mcp-manager/client.tsx'], outfile: 'lib/native-mcp/client.js', bundle: true,
  platform: 'browser', target: 'es2022', format: 'iife', legalComments: 'none' })
await writeStandaloneBundles(nativeMcp)
await writeFile(outputPath('lib/native-mcp/package.json'), await readFile(new URL('./native-mcp/package.json', import.meta.url)))
await chmod(outputPath('lib/native-mcp'), 0o755)
await Promise.all(['index.mjs', 'client.js', 'package.json'].map(file => chmod(outputPath(`lib/native-mcp/${file}`), 0o644)))
// 独立业务 Host 包不声明管理客户端；薄入口继续复用同一份已构建实现。
await build({ entryPoints: ['business/runtime.ts', 'business/mcp-manager.ts'], outdir: 'business', bundle: false,
  platform: 'node', target: 'node24', format: 'esm', legalComments: 'none' })
if (outputArgument >= 0) for (const file of ['runtime.js', 'mcp-manager.js']) {
  const path = join(outputDirectory, 'business', file)
  await writeFile(path, (await readFile(path, 'utf8')).replaceAll('../lib/', '../'))
}
await build({
  entryPoints: ['src/client.tsx'],
  outfile: 'lib/client.js',
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'cjs',
  loader: { '.svg': 'dataurl', '.woff2': 'dataurl' },
  external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  legalComments: 'none',
  plugins: [managerSources],
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:(require)=>{const module={exports:{}};const exports=module.exports;`,
  },
  footer: { js: 'return module.exports;}});' },
})

}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
