import { build as esbuild } from 'esbuild'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { assertBusinessMcpBoundary } from './business-boundary.mts'
import { mcpImplementationFiles } from './src/mcp/implementation-files.mts'

import { buildRuntimeBundles, buildRuntimeWeb, managerSources, nativeMcpOptions, writeStandaloneBundles } from './build-runtime.mts'

export { assertBusinessMcpBoundary } from './business-boundary.mts'
export { managerSource, managerSources, writeStandaloneBundles } from './build-runtime.mts'

async function main() {
// 验收可显式指定产物目录，避免覆盖运行中平台正在观察的 lib。
const { values: { 'out-dir': stageDirectory, 'client-only': clientOnly, 'management-only': managementOnly } } = parseArgs({
  options: { 'out-dir': { type: 'string' }, 'client-only': { type: 'boolean' }, 'management-only': { type: 'boolean' } },
})
if (stageDirectory === '' || managementOnly && (!stageDirectory || clientOnly)) {
  throw new Error('用法：node build.mjs [--out-dir DIRECTORY] [--client-only]；--management-only 需要独立的 --out-dir，不能与 --client-only 组合')
}
if (managementOnly) {
  const realDirectory = path => existsSync(path) ? realpathSync(path) : resolve(path)
  if (realDirectory(stageDirectory) === realDirectory(fileURLToPath(new URL('./lib', import.meta.url)))) {
    throw new Error('--management-only 的输出目录不能是当前平台的 lib')
  }
}
const outputDirectory = stageDirectory ?? 'lib'
const outputPath = path => path === 'lib' ? outputDirectory : path.startsWith('lib/') ? join(outputDirectory, path.slice(4))
  : stageDirectory && (path === 'business' || path.startsWith('business/')) ? join(outputDirectory, path) : path
const build = options => esbuild({ nodePaths: [fileURLToPath(new URL('./node_modules', import.meta.url))], ...options, ...(options.outfile ? { outfile: outputPath(options.outfile) } : {}), ...(options.outdir ? { outdir: outputPath(options.outdir) } : {}) })
const { name } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
const buildClient = () => build({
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
if (clientOnly) { await buildClient(); return }
if (!managementOnly) buildRuntimeWeb(stageDirectory)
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
    context: 'src/plugins/context.ts',
    'persistence-postgres': 'src/plugins/persistence-postgres.ts',
    'hep-gateway': 'src/modules/gateway.ts',
    'hep-business-control': 'src/modules/business.ts',
    'hep-evaluation': 'src/modules/evaluation.ts',
    'hep-assistant-tools': 'src/modules/assistant.ts',
    'platform-mcp-manager': 'src/mcp/platform-manager.ts',
    'platform-database-browser': 'src/database/config.ts',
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
if (managementOnly) { await buildClient(); return }
await build({ entryPoints: ['src/branding-config.ts'], outfile: 'lib/branding-config.js', bundle: true,
  platform: 'node', target: 'node20', format: 'esm', packages: 'external', legalComments: 'none' })
await buildRuntimeBundles(resolve(outputDirectory), 'standalone')
await build({ entryPoints: ['src/agent-access/connector.ts'], outfile: 'lib/agent-access-connector.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/business-control/index.ts'], outfile: 'lib/business-gateway.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/business-control/core.ts'], outfile: 'lib/business-control.js', bundle: true,
  platform: 'node', target: 'node24', format: 'esm', packages: 'external', legalComments: 'none' })
await build({ entryPoints: ['src/models/runtime.ts'], outfile: 'lib/model-runtime.js', bundle: true,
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
// 原生 Web Profile 由程序挂载这组制品；独立 Runtime 镜像中的引导入口保持固定。
const nativeMcp = assertBusinessMcpBoundary(await build({ ...nativeMcpOptions, write: false }), {
  role: 'native-mcp', cwd: nativeMcpOptions.absWorkingDir,
})
await build({ entryPoints: ['../../plugins/mcp-manager/client.tsx'], outfile: 'lib/native-mcp/client.js', bundle: true,
  platform: 'browser', target: 'es2022', format: 'iife', legalComments: 'none' })
await writeStandaloneBundles(nativeMcp)
await writeFile(outputPath('lib/native-mcp/package.json'), await readFile(new URL('./native-mcp/package.json', import.meta.url)))
await chmod(outputPath('lib/native-mcp'), 0o755)
await Promise.all(['index.mjs', 'client.js', 'package.json'].map(file => chmod(outputPath(`lib/native-mcp/${file}`), 0o644)))
// 独立业务 Host 包不声明管理客户端；薄入口继续复用同一份已构建实现。
await build({ entryPoints: ['business/runtime.ts', 'business/mcp-manager.ts'], outdir: 'business', bundle: false,
  platform: 'node', target: 'node24', format: 'esm', legalComments: 'none' })
if (stageDirectory) for (const file of ['runtime.js', 'mcp-manager.js']) {
  const path = join(outputDirectory, 'business', file)
  await writeFile(path, (await readFile(path, 'utf8')).replaceAll('../lib/', '../'))
}
const feedbackPackage = '@harness-engineering-platform/business-feedback'
await build({ entryPoints: ['business/feedback/index.ts'], outfile: 'business/feedback/index.mjs', bundle: false,
  platform: 'node', target: 'node24', format: 'esm', legalComments: 'none' })
if (stageDirectory) await writeFile(outputPath('business/feedback/package.json'), await readFile(new URL('./business/feedback/package.json', import.meta.url)))
await build({ entryPoints: ['src/business-control/feedback-client.tsx'], outfile: 'business/feedback/client.js', bundle: true,
  platform: 'browser', target: 'es2022', format: 'cjs', legalComments: 'none', external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(feedbackPackage)},factory:(require)=>{const module={exports:{}};const exports=module.exports;` },
  footer: { js: 'return module.exports;}});' },
})
await buildClient()
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
