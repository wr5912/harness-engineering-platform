import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { run } from './fsutil.mts'
import type { Manifest } from './manifest.mts'
import { bundlePaths } from './bundle-layout.mts'
import { extensionArtifact, workspaceExtensionPaths } from './extensions/entries.mts'
import { nativePlugins, platformSupportSources } from '../../host/hep-context/contracts/plugin-catalog.ts'
import { businessMcpManagerArtifact, nativeMcpArtifactDirectory, nativeMcpArtifactFiles } from '../../host/hep-mcp/contracts/native-manager-artifact.ts'
import { assertRetiredPluginArtifactsAbsent } from '../../../packages/host/hep-context/contracts/plugin-retirement.ts'
import { businessRuntimeEntry } from '../../runtime/hep-business-runtime/adapter/runtime-bundle.mts'
import { platformBuildEntry } from './build/platform-build-entry.mts'

export function verifyBundledRuntimeEntrypoints(programRoot: string) {
  const probe = `import { registerHooks } from 'node:module'
    import { isAbsolute, join, relative, sep } from 'node:path'
    import { fileURLToPath, pathToFileURL } from 'node:url'
    const root = process.argv[1]
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context)
      if (result.url.startsWith('file:')) {
        const path = relative(root, fileURLToPath(result.url))
        if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) {
          throw new Error('安装包运行依赖超出发行目录：' + specifier)
        }
      }
      return result
    } })
    for (const entry of ['runtime-image.mts', 'platform-lifecycle.mts', 'agent/pack.mts']) {
      try { await import(pathToFileURL(join(root, 'packages/tooling/hep-deploy', entry)).href) }
      catch (error) { console.error(entry + ' ' + error.message); process.exitCode = 1; break }
    }`
  const check = spawnSync(process.execPath, ['--input-type=module', '-e', probe, realpathSync(programRoot)],
    { cwd: programRoot, encoding: 'utf8', timeout: 60_000 })
  if (check.error) throw check.error
  if (check.status !== 0) throw new Error('安装包宿主入口校验失败：' + check.stderr.trim())
}

/** 从安装包已冻结的源码和依赖构建；目标机只装载这些制品。 */
export function compileProgramArtifacts(programRoot: string, dataRoot?: string): NonNullable<Manifest['extensions']> {
  // Node 与 esbuild 会解析目录链接；所有构建环境路径必须采用同一真实根。
  programRoot = realpathSync(programRoot)
  if (dataRoot) dataRoot = realpathSync(dataRoot)
  const { file: entry, cwd: plugin } = platformBuildEntry(programRoot)
  const nativePackages = nativePlugins(programRoot)
  const staging = dirname(programRoot), dsh = join(staging, bundlePaths.offline, 'dsh/apps/cli/lib/bin.js')
  const environment = { ...process.env, HARNESS_PROGRAM_ROOT: programRoot, HEP_PROGRAM_ROOT: programRoot,
    HARNESS_ASSET_ROOT: dataRoot, HEP_ASSET_ROOT: dataRoot,
    HARNESS_MANAGER_DSH_HOME: dataRoot ? join(staging, bundlePaths.managerHome) : undefined,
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
  assertRetiredPluginArtifactsAbsent(programRoot)
  for (const file of ['packages/tooling/hep-deploy/platform-support/plugin/lib/composition-source-index.json',
    ...nativeMcpArtifactFiles.map(file => `packages/tooling/hep-deploy/platform-support/plugin/${nativeMcpArtifactDirectory}/${file}`),
    `packages/tooling/hep-deploy/platform-support/plugin/${businessMcpManagerArtifact}`, 'apps/web/dsh-adapter/lib/platform-webserver.mjs',
    ...platformSupportSources(programRoot).map(entry => `packages/tooling/hep-deploy/platform-support/plugin/lib/${entry.entry}.js`)]) {
    if (!lstatSync(join(programRoot, file), { throwIfNoEntry: false })?.isFile()) throw new Error(`打包端构建未生成运行制品：${file}`)
  }
  for (const plugin of nativePackages) for (const file of [...plugin.artifacts.map(artifact => artifact.output), `${plugin.directory}/package.json`]) {
    const path = join(programRoot, file)
    if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`打包端构建未生成运行制品：${file}`)
  }
  if (nativePackages.some(node => node.id === 'R01')) {
    businessRuntimeEntry(plugin)
    verifyBundledRuntimeEntrypoints(programRoot)
  }
  // 这些目录由安装后的非 root 进程读取，构建端的 umask 只应约束暂存区。
  run('/bin/chmod', ['-R', 'a+rX', '--', join(plugin, 'lib'), join(plugin, 'business'), join(programRoot, 'apps/web/dsh-adapter/lib'),
    ...nativePackages.flatMap(plugin => [join(programRoot, dirname(plugin.output)), join(programRoot, plugin.directory, 'package.json')])])
  if (!dataRoot || !existsSync(join(dataRoot, 'workspace.json'))) return []
  const { extensions = [] } = JSON.parse(readFileSync(join(dataRoot, 'workspace.json'), 'utf8'))
  return workspaceExtensionPaths(programRoot, dataRoot, extensions).map(extension => {
    const output = resolve(run(process.execPath, [extension.entry], { cwd: programRoot, env: environment }).trim())
    const artifact = extensionArtifact(dataRoot, output, { requireCacheChild: true })
    if (!artifact.available) {
      throw new Error(`扩展 ${extension.id} 没有生成数据根内的运行制品：${output}`)
    }
    // 运行依赖由目标 prepare 指向随包插件，不携带准备机的绝对链接。
    rmSync(join(artifact.path, 'node_modules'), { recursive: true, force: true })
    return { id: extension.id, output: relative(dataRoot, artifact.path) }
  })
}
