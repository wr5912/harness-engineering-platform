import { workspaceLocalPath } from '../paths.mts'
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { run } from './fsutil.mts'
import type { Manifest } from './manifest.mts'
import { bundlePaths } from './bundle-layout.mts'
import { resolveWorkspaceExtensionEntry } from '../extensions/entries.mts'

/** 从安装包已冻结的源码和依赖构建；目标机只装载这些制品。 */
export function compileProgramArtifacts(programRoot: string, dataRoot?: string): NonNullable<Manifest['extensions']> {
  // Node 与 esbuild 会解析目录链接；所有构建环境路径必须采用同一真实根。
  programRoot = realpathSync(programRoot)
  if (dataRoot) dataRoot = realpathSync(dataRoot)
  const plugin = join(programRoot, 'platform/plugin'), entry = join(plugin, 'build.mjs')
  if (!existsSync(entry)) throw new Error(`程序快照缺少构建入口：${entry}`)
  const staging = dirname(programRoot), dsh = join(staging, bundlePaths.offline, 'dsh/apps/cli/lib/bin.js')
  const environment = { ...process.env, HARNESS_PROGRAM_ROOT: programRoot, HEP_PROGRAM_ROOT: programRoot,
    HARNESS_ASSET_ROOT: dataRoot, HEP_ASSET_ROOT: dataRoot,
    HARNESS_MANAGER_DSH_HOME: dataRoot ? (existsSync(join(staging, bundlePaths.managerHome))
      ? join(staging, bundlePaths.managerHome) : workspaceLocalPath(dataRoot, 'platform-home')) : undefined,
    HARNESS_BUSINESS_AGENTS_ROOT: existsSync(join(staging, bundlePaths.business))
      ? join(staging, bundlePaths.business) : undefined,
    HARNESS_MANAGER_WORKSPACE_ROOT: existsSync(join(staging, 'manager-workspace')) ? join(staging, 'manager-workspace') : dataRoot,
    ...(existsSync(dsh) ? { HARNESS_DSH_ENTRY: dsh, HEP_DSH: dsh } : {}),
  }
  try {
    run(process.execPath, [entry], { cwd: plugin, env: environment })
  } catch (error) {
    throw new Error(`打包端编译程序快照失败：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  for (const file of ['platform/plugin/lib/index.js', 'platform/plugin/lib/context.js', 'platform/plugin/lib/assets.js', 'platform/plugin/lib/instances.js', 'platform/plugin/lib/delivery.js', 'platform/plugin/lib/sdk.js', 'platform/plugin/lib/feedback.js', 'platform/plugin/lib/persistence-postgres.js', 'platform/plugin/lib/compute-variants.js', 'platform/plugin/lib/engineering.js', 'platform/plugin/lib/client.js', 'platform/plugin/lib/mcp.js',
    'platform/plugin/lib/gateway.js', 'platform/plugin/lib/business-control.js', 'platform/plugin/lib/identity-local.js', 'platform/plugin/lib/assessment-local.js', 'platform/plugin/lib/policy-local.js', 'platform/plugin/lib/identity-http.js', 'platform/plugin/lib/assessment-http.js', 'platform/plugin/lib/policy-http.js',
    'platform/plugin/lib/evaluation.js', 'platform/plugin/lib/assistant-tools.js', 'platform/plugin/lib/branding.js', 'platform/plugin/lib/database-browser.js',
    'platform/plugin/lib/native-mcp/index.mjs', 'platform/plugin/lib/native-mcp/client.js', 'platform/plugin/lib/native-mcp/package.json',
    'platform/plugin/business/runtime.js', 'platform/plugin/business/mcp-manager.js',
    'platform/plugin/business/host/package.json', 'platform/plugin/business/host/dist/runtime.js',
    'platform/plugin/business/feedback/package.json', 'platform/plugin/business/feedback/dist/runtime.js',
    'platform/plugin/business/feedback/dist/client.js', 'platform/plugin/business/control/package.json',
    'platform/plugin/business/control/dist/runtime.js', 'platform/plugin/business/control/dist/dsh-adapter.js',
    'platform/plugin/business/control/dist/contracts.js', 'platform/plugin/business/control/dist/core.js',
    'runtime/adapters/dsh-web/lib/platform-webserver.mjs']) {
    if (!existsSync(join(programRoot, file))) throw new Error(`打包端构建未生成运行制品：${file}`)
  }
  // 这些目录由安装后的非 root 进程读取，构建端的 umask 只应约束暂存区。
  run('/bin/chmod', ['-R', 'a+rX', '--', join(plugin, 'lib'), join(plugin, 'business'), join(programRoot, 'runtime/adapters/dsh-web/lib')])
  if (!dataRoot || !existsSync(join(dataRoot, 'workspace.json'))) return []
  const declared = JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8')).extensions ?? []
  if (!Array.isArray(declared)) throw new Error('workspace.json extensions 必须是列表')
  return declared.map(extension => {
    if (!extension || typeof extension.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(extension.id)) throw new Error('工作区扩展 ID 无效')
    const entry = resolveWorkspaceExtensionEntry(programRoot, dataRoot, extension)
    const output = resolve(run(process.execPath, [entry], { cwd: programRoot, env: environment }).trim())
    const outputPath = relative(dataRoot, output)
    if (!['.local/build-cache/', 'mcp/.local/build-cache/'].some(root => outputPath.startsWith(root))
      || !existsSync(join(output, 'plugin.js'))) throw new Error(`扩展 ${extension.id} 没有生成数据根内的运行制品：${output}`)
    // 运行依赖由目标 prepare 指向随包插件，不携带准备机的绝对链接。
    rmSync(join(output, 'node_modules'), { recursive: true, force: true })
    return { id: extension.id, output: outputPath }
  })
}
