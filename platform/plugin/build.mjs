import { build as esbuild } from 'esbuild'
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { resolve, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

export const managerSource = fileURLToPath(new URL('../../plugins/mcp-manager', import.meta.url))
export const managerSources = {
  name: 'existing-mcp-manager',
  setup(build) {
    build.onResolve({ filter: /^harness-mcp-manager-/ }, args => ({ path: args.path, namespace: 'manager-source' }))
    build.onLoad({ filter: /.*/, namespace: 'manager-source' }, async ({ path }) => {
      let contents
      if (path.endsWith('client')) {
        const original = await readFile(resolve(managerSource, 'client.tsx'), 'utf8')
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
      } else if (path.endsWith('openapi')) {
        const original = await readFile(resolve(managerSource, 'openapi.ts'), 'utf8')
        contents = `import { appendQueryParameter } from ${JSON.stringify(fileURLToPath(new URL('./src/mcp/openapi.ts', import.meta.url)))};\nfunction platformTimeout(server: any) { const timeout = AbortSignal.timeout(server.platformTimeoutMs ?? 20_000); return server.platformSignal ? AbortSignal.any([server.platformSignal, timeout]) : timeout }\n${original.replaceAll('AbortSignal.timeout(20_000)', 'platformTimeout(server)').replace('const { response, credential } = await authorizedFetch(source.server', 'const server = source.server\n  const { response, credential } = await authorizedFetch(source.server').replace("if (parameter.in === 'query') for (const entry of Array.isArray(value) ? value : [value]) url.searchParams.append(parameter.name, String(entry))", "if (parameter.in === 'query') appendQueryParameter(url.searchParams, parameter, value)")}\nexport { execute };`
      } else {
        contents = (await readFile(resolve(managerSource, 'index.ts'), 'utf8'))
          .replace("from './openapi.mjs'", "from 'harness-mcp-manager-openapi'")
          .replace('if (server.specUrl) {', 'if (server.platformComposition) {\n      if (!config.platformClient) throw new Error("已发布编排服务未装载")\n      server.platformClient = config.platformClient\n      continue\n    }\n    if (server.specUrl) {')
          .replace('const url = resolvedUrl(server)\n', 'if (server.platformComposition) return run(server.platformClient)\n  const url = resolvedUrl(server)\n')
          .replace("transport: 'streamable-http',\n              serverName:", "transport: 'streamable-http',\n              ...(server.platformComposition ? { toolCallTimeoutMs: 36 * 60_000 } : {}),\n              serverName:")
          .replace('Boolean(server.specUrl || resolvedUrl(server))', 'Boolean(server.platformComposition || server.specUrl || resolvedUrl(server))')
          .replace('!(server.specUrl || resolvedUrl(server))', '!(server.platformComposition || server.specUrl || resolvedUrl(server))')
          .replace('source.tools.map(({ name, description }: any) => ({ name, description }))', 'source.tools.map(({ name, description, inputSchema }: any) => ({ name, description, inputSchema }))')
        if (!["async (request: any, extra: any) => runRequest('tools/call'",
          "async (request: any, extra: any) => runRequest('resources/read'",
          'readGroupResource(target, request.params.uri, extra?.mcpReq?.signal ?? extra?.signal, () => assertTarget(request))',
          'readManagedResource({ ...server, platformSignal: signal ?? server.platformSignal }, upstreamUri, args)'
        ].every(anchor => contents.includes(anchor))) throw new Error('MCP 分组请求取消信号装载合同已变化')
      }
      if (!path.endsWith('client') && !path.endsWith('openapi')) {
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
          try { ${dispatchBody} } catch (error) { return reply(400, { error: error instanceof Error ? error.message : String(error) }) }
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
      return { contents, loader: path.endsWith('client') ? 'tsx' : 'ts', resolveDir: managerSource }
    })
  },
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
const implementationFiles = ['definition.ts', 'compositions.ts', 'connections.ts', 'executor.ts', 'source-digest.ts', 'workflow-graph.ts', 'workflow-runs.ts', 'execution-receipts.ts', 'index.ts', 'openapi.ts', 'native.ts', 'nested.ts', 'extension.ts', 'control.ts', 'manager.ts', 'platform-manager.ts', 'draft-bindings.ts']
  .map(file => `platform/plugin/src/mcp/${file}`)
  .concat(['runtime/adapters/dsh-web/src/resolve-runtime.ts', 'platform/plugin/build.mjs', 'platform/plugin/package.json', 'platform/plugin/pnpm-lock.yaml', 'platform/plugin/src/index.ts',
    'platform/plugin/src/evaluation/model-attempts.ts', 'platform/plugin/src/workflows/graph.ts',
    ...['contracts.ts', 'core.ts', 'gateway.ts', 'group-link.ts', 'providers.ts', 'replica.ts', 'reports.ts', 'runtime.ts'].map(file => `platform/plugin/src/business-control/${file}`),
    ...['index.ts', 'openapi.ts', 'connection.ts', 'resource-address.ts', 'limits.ts', 'discovery.ts'].map(file => `plugins/mcp-manager/${file}`),
    'platform/plugin/src/mcp/store.ts', 'platform/plugin/src/mcp/credential-path.ts',
    'platform/plugin/assets/mcp-credential-layout.json'])
for (const directory of ['agent-access', 'instances/external']) {
  const base = `platform/plugin/src/${directory}`
  for (const file of (await readdir(new URL('../../' + base + '/', import.meta.url))).filter(file => file.endsWith('.ts')).sort()) implementationFiles.push(`${base}/${file}`)
}
const implementationHash = createHash('sha256')
implementationFiles.push('platform/plugin/src/redact.ts', 'platform/plugin/src/mcp/lfx-runtime.ts', 'platform/plugin/src/mcp/lfx-http.ts', 'platform/plugin/src/mcp/lfx-assets.ts', ...['hep_lfx.py', 'server.py', 'requirements.txt'].map(file => `platform/mcp/lfx/${file}`))
const implementationSources = []
for (const file of implementationFiles) {
  const bytes = await readFile(new URL('../../' + file, import.meta.url))
  implementationHash.update(file).update('\0').update(bytes)
  implementationSources.push({ path: file, sha256: createHash('sha256').update(bytes).digest('hex') })
}
const implementationDigest = implementationHash.digest('hex')
const implementationDefine = { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify(implementationDigest) }
await build({
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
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
  artifacts: [{ path: relative(resolve('../..'), resolve(outputPath('lib/index.js'))), sha256: createHash('sha256').update(await readFile(outputPath('lib/index.js'))).digest('hex') }] }, null, 2) + '\n')
await build({ entryPoints: ['src/branding-config.ts'], outfile: 'lib/branding-config.js', bundle: true,
  platform: 'node', target: 'node20', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/mcp/manager.ts'], outfile: 'lib/mcp-manager.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', plugins: [managerSources], legalComments: 'none', define: implementationDefine })
await build({ entryPoints: ['src/mcp/platform-manager.ts'], outfile: 'lib/platform-mcp-manager.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', plugins: [managerSources], legalComments: 'none', define: implementationDefine })
await build({ entryPoints: ['src/agent-access/connector.ts'], outfile: 'lib/agent-access-connector.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/business-control/runtime.ts'], outfile: 'lib/business-runtime.js', bundle: true,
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
await build({ entryPoints: {
  'standalone-bootstrap': 'src/standalone/bootstrap.ts', 'standalone-plugin': 'src/standalone/plugin.ts',
  'standalone-connection': 'src/standalone/connection.ts',
  'standalone-bridge': 'src/standalone/bridge.ts', 'standalone-knowledge': 'src/standalone-knowledge/index.ts',
}, outdir: 'lib', bundle: true, platform: 'node', target: 'node24', format: 'esm', packages: 'bundle',
  external: ['@deepseek-ai/*'], legalComments: 'none', define: implementationDefine, plugins: [managerSources],
  banner: { js: "import { createRequire as __standaloneCreateRequire } from 'node:module'; const require = __standaloneCreateRequire(import.meta.url);" } })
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

const filesOutput = outputArgument >= 0 ? resolve(outputDirectory, 'workspace-files/lib') : resolve('../../runtime/adapters/dsh-container/workspace-files/lib')
await esbuild({ entryPoints: ['src/workspace-files/index.ts'], outfile: join(filesOutput, 'index.js'),
  bundle: true, platform: 'node', target: 'node24', format: 'esm', legalComments: 'none' })
await esbuild({ entryPoints: ['src/workspace-files/client.tsx'], outfile: join(filesOutput, 'client.js'),
  bundle: true, platform: 'browser', target: 'es2022', format: 'cjs', legalComments: 'none',
  external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: { js: 'window.__ModuleLoader__.load({id:"hep-workspace-files",factory:(require)=>{const module={exports:{}};const exports=module.exports;' },
  footer: { js: 'return module.exports;}});' },
})

}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
