import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeManagementPackages, nativePlugins, platformSupportSources, programToolPackages } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { contract as directoryContract, workspaceDirectoryLayout } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import { platformInstallationGeneration } from '../../packages/host/hep-context/contracts/installed-workspace-identity.ts'
import { webComposeStartTimeoutMs } from '../../packages/runtime/hep-business-runtime/adapter/instance-compose.mts'
import { foregroundReadyTimeoutMs, platformStartPreflightTimeoutMs } from '../../packages/tooling/hep-deploy/platform-readiness.mts'
import { managedState, stopPlatformProcess } from '../../packages/tooling/hep-deploy/platform-service-state.mts'

const source = fileURLToPath(new URL('../../', import.meta.url))
// 离线准备包含 DSH 与 LFX 冷装载，以及最长 120 秒的镜像同步。
export const offlinePrepareTimeoutMs = 240_000
// 控制命令须先完成 Node.js 冷装载，再执行实际的实例或 systemd 操作。
export const resilienceControlCommandTimeoutMs = 60_000
// 首次启动沿用正式入口的预检和前台就绪时限，并计入冷装载。
export const initialPlatformReadyTimeoutMs = resilienceControlCommandTimeoutMs + platformStartPreflightTimeoutMs + foregroundReadyTimeoutMs
export const nativeRetryScenarioTimeoutMs = offlinePrepareTimeoutMs + initialPlatformReadyTimeoutMs
  + 2 * resilienceControlCommandTimeoutMs + 90_000
export const postgresResilienceScenarioTimeoutMs = offlinePrepareTimeoutMs + 2 * initialPlatformReadyTimeoutMs + 240_000
export const supervisorResilienceScenarioTimeoutMs = offlinePrepareTimeoutMs + resilienceControlCommandTimeoutMs
  + initialPlatformReadyTimeoutMs + 240_000 + 90_000 + webComposeStartTimeoutMs
export const resilienceFixtureCleanupTimeoutMs = 6 * resilienceControlCommandTimeoutMs
export const optionalPluginScenarioTimeoutMs = 1_500_000
// 两次实例删除、镜像引用核对和独立 PostgreSQL 清理各有自己的操作上限。
export const optionalPluginCleanupTimeoutMs = 2 * resilienceFixtureCleanupTimeoutMs
export const resilienceFixtureCancellationGraceMs = offlinePrepareTimeoutMs + resilienceFixtureCleanupTimeoutMs
export const optionalPluginCancellationGraceMs = optionalPluginScenarioTimeoutMs + optionalPluginCleanupTimeoutMs
// 打包外层等待最重的夹具完成在途操作和清理，再等执行器写出终态。
export const resilienceCancellationGraceMs = Math.max(resilienceFixtureCancellationGraceMs, optionalPluginCancellationGraceMs)
  + resilienceControlCommandTimeoutMs

export async function cancelPendingResiliencePlatform(child: ChildProcess, program: string, data: string) {
  const state = managedState(data, program)
  if (state?.phase === 'running') return
  if (state) await stopPlatformProcess(state)
  else if (child.pid && child.exitCode === null && child.signalCode === null) {
    // 预检尚未发布平台进程登记，只终止夹具创建的独立前台进程组。
    try { process.kill(-child.pid, 'SIGTERM') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  // 前台入口退出后才释放启动持有的锁，随后由正式 stop 收尾。
  if (child.exitCode === null && child.signalCode === null) {
    await once(child, 'exit', { signal: AbortSignal.timeout(resilienceControlCommandTimeoutMs) })
  }
}

function projectPackageDependencies(program: string, sourceRoot: string, packages: Set<string>) {
  const privatePackages = new Map([...packages].map(path => [realpathSync(join(sourceRoot, path)), join(program, path)]))
  for (const directory of new Set(['', 'apps/cli', ...packages])) {
    const input = join(sourceRoot, directory, 'node_modules')
    if (!existsSync(input)) continue
    const installedLock = join(input, '.pnpm/lock.yaml')
    if (existsSync(installedLock)) {
      const output = join(program, directory, 'node_modules/.pnpm/lock.yaml')
      mkdirSync(dirname(output), { recursive: true })
      copyFileSync(installedLock, output)
    }
    for (const entry of readdirSync(input)) {
      if (entry.startsWith('.')) continue
      const names = entry.startsWith('@') ? readdirSync(join(input, entry)).map(name => join(entry, name)) : [entry]
      for (const name of names) {
        const installed = join(input, name)
        if (!existsSync(installed)) continue
        const resolved = realpathSync(installed)
        const target = join(program, directory, 'node_modules', name)
        const relativePackage = relative(sourceRoot, resolved)
        const copiedPackage = !isAbsolute(relativePackage) && !relativePackage.startsWith('..') && join(program, relativePackage)
        mkdirSync(dirname(target), { recursive: true })
        symlinkSync(privatePackages.get(resolved) ?? (copiedPackage && existsSync(copiedPackage) ? copiedPackage : resolved), target)
      }
    }
  }
}

export function prepareResilienceProgram(program: string, sourceRoot = source, { workspaceDependencies = false } = {}) {
  function project(directory: string, copy: string[], exclude: string[] = []) {
    mkdirSync(join(program, directory), { recursive: true })
    for (const name of readdirSync(join(sourceRoot, directory))) {
      if (exclude.includes(name)) continue
      const path = join(sourceRoot, directory, name)
      const target = join(program, directory, name)
      if (copy.includes(name)) copyFileSync(path, target)
      else symlinkSync(path, target)
    }
  }
  // 入口按自身路径定位程序配置。私有程序根隔离正式配置，仅复用源码和已构建制品。
  project('apps', [], ['cli', 'web'])
  project('apps/cli', ['package.json', 'hep', 'hep.mts', 'agent.mts', 'agent-management.mts',
    'manager-start.mts', 'manager-initialize.mts', 'mcp.mts', 'paths.mts', 'platform.mts', 'task-files.mts',
    'instance-io.mts', 'evaluation-io.mts'], workspaceDependencies ? ['node_modules'] : [])
  project('apps/web', [])
  const managedPackages = nativeManagementPackages(sourceRoot)
  const declaredSources = [
    ...managedPackages.flatMap(({ sourceContracts }) => sourceContracts.map(({ source }) => source)),
    ...platformSupportSources(sourceRoot).flatMap(entry =>
      (entry.forward ?? []).map(forward => relative(sourceRoot, forward.source))),
  ]
  const packageGroups = new Map<string, string[]>()
  const projectedPackages = new Set([
    'packages/tooling/hep-deploy', 'packages/runtime/hep-business-runtime',
    ...[...nativePlugins(sourceRoot), ...programToolPackages(sourceRoot)].map(item => item.directory),
  ])
  for (const directory of projectedPackages) {
    const group = dirname(directory)
    const members = packageGroups.get(group) ?? []
    members.push(basename(directory))
    packageGroups.set(group, members)
  }
  project('packages', [], [...packageGroups.keys()].map(group => basename(group)))
  for (const [group, members] of packageGroups) {
    project(group, [], members)
    for (const name of members) {
      const directory = join(group, name)
      const deploy = directory === 'packages/tooling/hep-deploy'
      const mcp = directory === 'packages/host/hep-mcp'
      const context = directory === 'packages/host/hep-context'
      const runtime = directory === 'packages/runtime/hep-business-runtime'
      const copy = ['package.json', ...(deploy ? ['cli.mts', 'manager-launch.mts', 'native-profile-references.mts', 'platform-lifecycle.mts', 'platform-readiness.mts'] : [])]
      const requiredSources = declaredSources.filter(path => path.startsWith(directory + '/'))
        .map(path => path.slice(directory.length + 1).split('/')[0])
      const localSources = [...new Set([
        ...(deploy ? ['profile', 'build'] : []),
        ...(mcp || context ? ['resources'] : []),
        // 容器挂载此目录，需与其他公开入口一样投影为实体目录。
        ...(runtime ? ['adapter'] : []),
        ...requiredSources,
      ])].filter(name => !deploy || name !== 'platform-support')
      project(directory, copy, ['node_modules', ...(deploy ? ['platform-support'] : []), ...localSources])
      if (deploy) {
        project(join(directory, 'platform-support'), ['dsh-platform', 'dsh-deploy', 'tool-env.sh', 'runtime-env.sh', 'interpreters.sh'])
      }
      for (const subtree of localSources) {
        const path = join(directory, subtree)
        if (existsSync(join(sourceRoot, path))) {
          cpSync(join(sourceRoot, path), join(program, path), { recursive: true, force: false, errorOnExist: true })
        }
      }
    }
  }
  // 工作区包解析到私有程序，第三方依赖复用准备好的模块。
  if (workspaceDependencies) projectPackageDependencies(program, sourceRoot, projectedPackages)
  for (const path of ['package.json', 'tsconfig.base.json', 'tsconfig.types.json', 'tsconfig.platform.json']) {
    const file = join(sourceRoot, path)
    if (existsSync(file)) copyFileSync(file, join(program, path))
  }
  if (existsSync(join(sourceRoot, 'scripts/check/types'))) project('scripts/check/types', [])
  if (existsSync(join(sourceRoot, 'plugins'))) project('plugins', [])
  const prepared = join(sourceRoot, '.hep/state/deploy-platform-assets')
  if (existsSync(prepared)) {
    mkdirSync(join(program, '.hep/state'), { recursive: true })
    symlinkSync(prepared, join(program, '.hep/state/deploy-platform-assets'))
  }
}

export function resilienceWorkspacePaths(root: string, layoutRoot = root) {
  const { program, data, managerHome, business } = workspaceDirectoryLayout(layoutRoot).repositories
  return {
    program: join(root, program), data: join(root, data),
    home: join(root, managerHome), business: join(root, business),
    managerWorkspace: join(root, 'manager-workspace'),
  }
}

export function initializeTestWorkspace(root: string, { split = false } = {}) {
  if (split) {
    mkdirSync(join(root, '.hep'), { recursive: true })
    writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: directoryContract.splitWorkspace.version }), { flag: 'wx' })
  }
  for (const path of Object.values(workspaceDirectoryLayout(root).repositories)) {
    const directory = join(root, path)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    execFileSync('git', ['-C', directory, '-c', 'init.templateDir=', 'init', '--quiet', '-b', 'main'])
  }
  const paths = resilienceWorkspacePaths(root)
  writeFileSync(join(paths.managerWorkspace, '.manager-workspace'), '')
  return paths
}

/** 安装夹具以随包仓库来源清单替代开发态的 Git 工作树身份。 */
export function useInstallationFixtureIdentity(root: string) {
  const { repositories, version } = workspaceDirectoryLayout(root)
  const commit = 'a'.repeat(40), origin = 'file:///workspace-fixture'
  const path = join(root, repositories.program, '.hep/state/installation.json')
  const current = version === directoryContract.splitWorkspace.version
  const layout = current ? { directoryLayoutVersion: version } : {}
  const workspaceId = current ? JSON.parse(readFileSync(join(root, repositories.data, 'workspace.json'), 'utf8')).id : undefined
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, ...(current && { installationGeneration: platformInstallationGeneration }),
    package: { commit }, data: { commit, workspaceId },
    source: { programOrigin: origin, dataOrigin: origin }, workspace: { ...layout, repositories: [
      { name: 'control', path: repositories.control, commit, origin },
      { name: 'manager-home', path: repositories.managerHome, commit, origin },
      { name: 'business', path: repositories.business, commit, origin },
    ] } }))
  for (const directory of Object.values(repositories)) rmSync(join(root, directory, '.git'), { recursive: true })
  return path
}

export function writeFixtureDshExecutionPackages(bin: string, version: string) {
  for (const id of ['exec-host', 'exec-host-policy', 'session-store']) {
    const name = '@deepseek-ai/dsh-' + id, directory = join(bin, 'node_modules', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version, main: 'index.cjs' }))
    writeFileSync(join(directory, 'index.cjs'), 'module.exports = {}\n')
  }
}

function linkPreparedRuntimeTools(program: string, sourceRoot: string) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const prepared = join('.hep/state/deploy-platform-assets', arch)
  const names = ['dsh', 'node', 'pnpm', 'python', 'standard-node']
  const tools = [
    ...names.filter(name => !existsSync(join(sourceRoot, prepared, name))).map(name => join('.hep/toolchain/installed', name)),
    ...[...names, 'prepared.json'].map(name => join(prepared, name)),
    join('.hep/state/lfx-runtime', arch, 'python'),
  ]
  // 离线场景复用已校验的解释器与依赖，平台状态和制品写入仍留在本次验收根。
  for (const path of tools) {
    const input = join(sourceRoot, path)
    if (!existsSync(input)) continue
    const output = join(program, path)
    mkdirSync(dirname(output), { recursive: true })
    symlinkSync(input, output)
  }
}

/** 按来源工作区的目录合同创建相互独立的 Git 根。 */
export function prepareResilienceWorkspace(root: string, sourceRoot = source) {
  sourceRoot = resolve(sourceRoot)
  const control = dirname(sourceRoot)
  const sources = '.hep/sources.json'
  mkdirSync(join(root, '.hep'), { recursive: true })
  copyFileSync(join(control, sources), join(root, sources))
  const paths = initializeTestWorkspace(root)
  for (const path of Object.values(workspaceDirectoryLayout(root).repositories)) {
    execFileSync('git', ['-C', join(root, path), '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Resilience Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', '建立隔离验收根'])
  }
  for (const file of ['manager-workspace/.manager-workspace', 'tools/hep-lab']) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(control, file), join(root, file))
  }
  const packageOwners = new Set<string>()
  const copy = (relativePath: string) => {
    const input = join(sourceRoot, relativePath), output = join(paths.program, relativePath)
    if (!existsSync(input)) return
    mkdirSync(dirname(output), { recursive: true })
    cpSync(input, output, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter(path) {
      if (basename(path) !== 'node_modules') return true
      packageOwners.add(relative(sourceRoot, dirname(path)))
      return false
    } })
  }
  for (const entry of readdirSync(sourceRoot)) {
    if (!['.git', '.hep', '.tmp', '.env', '.local'].includes(entry)) copy(entry)
  }
  projectPackageDependencies(paths.program, sourceRoot, packageOwners)
  linkPreparedRuntimeTools(paths.program, sourceRoot)
}
