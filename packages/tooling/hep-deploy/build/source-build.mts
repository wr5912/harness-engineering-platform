import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extensionArtifact, workspaceExtensionPaths } from '../extensions/entries.mts'
import { managerHome } from '../../../host/hep-context/contracts/manager-home.ts'
import { defaultAssetRoot, defaultProgramRoot } from '../../../host/hep-context/contracts/paths.ts'
import { businessAgentsRoot } from '../../../host/hep-context/contracts/workspace.ts'

function managerWorkspace(dataRoot: string): string {
  if (process.env.HARNESS_MANAGER_WORKSPACE_ROOT) return resolve(process.env.HARNESS_MANAGER_WORKSPACE_ROOT)
  try {
    const { workspaceRoot } = JSON.parse(readFileSync(join(dataRoot, 'config/assistant-workspace.json'), 'utf8'))
    if (typeof workspaceRoot === 'string' && workspaceRoot && !isAbsolute(workspaceRoot)) return resolve(dataRoot, workspaceRoot)
  } catch { /* 独立数据工作区也能编译程序。 */ }
  const parent = dirname(dataRoot)
  return basename(parent) === 'manager-workspace' ? parent : dataRoot
}

function extensions(programRoot: string, dataRoot: string) {
  const descriptor = join(dataRoot, 'workspace.json')
  if (!existsSync(descriptor)) return []
  const document = JSON.parse(readFileSync(descriptor, 'utf8'))
  if (typeof document?.id !== 'string' || !/^workspace-[a-zA-Z0-9-]+$/.test(document.id)) throw new Error(`无法读取工作区身份：${descriptor}`)
  if (document.schemaVersion !== 1) console.error(`警告：工作区记录版本为 ${document.schemaVersion}，继续使用当前目录。`)
  return workspaceExtensionPaths(programRoot, dataRoot, document.extensions === undefined ? [] : document.extensions)
}

function buildCommand(label: string, command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}): string {
  const umask = process.umask(0o022)
  try {
    const result = spawnSync(command, args, { ...options, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (result.error) throw new Error(`${label}无法执行：${(result.error as NodeJS.ErrnoException).code ?? 'unknown'}；平台 Profile 未更新。`)
    if (result.status === 0) return result.stdout
    const reasons = [result.stderr, result.stdout].flatMap(output => output.trim().split('\n').reverse())
      .filter(line => /\[ERR_|error|failed|失败|无法/i.test(line) && !/password|token|secret|api.?key|sk-/i.test(line))
    const reason = reasons.find(line => !/\bELIFECYCLE\b/.test(line)) ?? reasons[0]
    const detail = reason ? `：${reason.trim().replace(/\s+/g, ' ').slice(0, 300)}` : ''
    throw new Error(`${label}失败（退出码 ${result.status ?? result.signal}）${detail}；平台 Profile 未更新。`)
  } finally {
    process.umask(umask)
  }
}

function workspaceBuildBindings(dataRoot: string) {
  return {
    DSH_HOME: managerHome(dataRoot), HARNESS_ASSET_ROOT: dataRoot, HARNESS_BUSINESS_AGENTS_ROOT: businessAgentsRoot(dataRoot),
    HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace(dataRoot), HARNESS_SITES_CONFIG: join(dataRoot, 'config/sites.json'),
  }
}

export function buildSourceArtifacts(programRoot: string, dataRoot: string, offline: boolean, options: { platformOnly?: boolean } = {}) {
  if (existsSync(dataRoot)) dataRoot = realpathSync(dataRoot)
  const declared = options.platformOnly ? [] : extensions(programRoot, dataRoot)
  const plugin = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
  const pnpm = process.env.HEP_PNPM || 'pnpm'
  const environment = { ...process.env, HARNESS_PROGRAM_ROOT: programRoot,
    ...(options.platformOnly ? {} : workspaceBuildBindings(dataRoot)),
    ...(offline ? { HEP_OFFLINE: '1', pnpm_config_verify_deps_before_run: 'false' } : {}),
  }
  if (!existsSync(join(plugin, 'pnpm-lock.yaml'))) console.error(`警告：缺少插件依赖锁：${join(plugin, 'pnpm-lock.yaml')}。`)
  if (offline) {
    for (const directory of [plugin, join(programRoot, 'apps/web/dsh-adapter')]) {
      const dependencies = join(directory, 'node_modules')
      if (!statSync(dependencies, { throwIfNoEntry: false })?.isDirectory()) console.error(`警告：离线依赖目录不存在：${dependencies}；继续执行实际构建。`)
    }
    console.error('离线模式：跳过 pnpm install，使用安装包内的 node_modules。')
  } else {
    console.error('安装插件依赖…')
    buildCommand('插件依赖安装', pnpm, ['install', '--no-frozen-lockfile'], { cwd: plugin })
  }
  console.error('构建平台插件与 Web 基址适配…')
  buildCommand('插件构建', pnpm, ['run', 'build'], { cwd: plugin, env: environment })
  return declared.map(extension => {
    const stdout = buildCommand(`扩展 ${extension.id} 构建`, process.execPath, [extension.entry], { env: environment, timeout: 120_000 })
    const output = extensionArtifact(dataRoot, resolve(stdout.trim()), { requireCacheChild: true })
    if (!output.available) {
      throw new Error(`扩展 ${extension.id} 没有生成数据根内的运行制品。`)
    }
    return { id: extension.id, output: relative(dataRoot, output.path) }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = buildSourceArtifacts(defaultProgramRoot(), defaultAssetRoot(), process.argv.includes('--offline') || process.env.HEP_OFFLINE === '1',
      { platformOnly: process.argv.includes('--platform-only') })
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch (error) {
    console.error(`dsh-platform: ${(error as Error).message}`)
    process.exitCode = 78
  }
}
