import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeManagementPackages, nativePlugins, platformSupportSources, programToolPackages } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { contract as directoryContract } from '../../packages/host/hep-context/contracts/directory-layout.ts'

const source = fileURLToPath(new URL('../../', import.meta.url))
// 离线 prepare 内部的镜像同步有 120 秒预算，测试的准备阶段要等到实际回执。
export const offlinePrepareTimeoutMs = 150_000
export const nativeRetryScenarioTimeoutMs = offlinePrepareTimeoutMs + 90_000

export function prepareResilienceProgram(program: string, sourceRoot = source) {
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
    'manager-start.mts', 'manager-process.mts', 'manager-initialize.mts', 'mcp.mts', 'paths.mts', 'platform.mts', 'task-files.mts',
    'instance-io.mts', 'evaluation-io.mts'])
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

export function resilienceWorkspacePaths(root: string) {
  const { program, data, managerHome, business } = directoryContract.repositories
  return {
    program: join(root, program), data: join(root, data),
    home: join(root, managerHome), business: join(root, business),
    managerWorkspace: join(root, 'manager-workspace'),
  }
}

export function initializeTestWorkspace(root: string) {
  const paths = resilienceWorkspacePaths(root)
  for (const directory of [root, paths.program, paths.data, paths.home, paths.business]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    execFileSync('git', ['-C', directory, '-c', 'init.templateDir=', 'init', '--quiet', '-b', 'main'])
  }
  writeFileSync(join(paths.managerWorkspace, '.manager-workspace'), '')
  return paths
}

/** 安装夹具以五仓来源清单替代开发态的 Git 工作树身份。 */
export function useInstallationFixtureIdentity(root: string) {
  const { repositories } = directoryContract
  const commit = 'a'.repeat(40), origin = 'file:///workspace-fixture'
  const path = join(root, repositories.program, '.hep/state/installation.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, package: { commit }, data: { commit },
    source: { programOrigin: origin, dataOrigin: origin }, workspace: { repositories: [
      { name: 'control', path: repositories.control, commit, origin },
      { name: 'manager-home', path: repositories.managerHome, commit, origin },
      { name: 'business', path: repositories.business, commit, origin },
    ] } }))
  for (const directory of Object.values(repositories)) rmSync(join(root, directory, '.git'), { recursive: true })
  return path
}

/** 实际启动需要五个实体 Git 根。程序投影仅供单项装配测试使用。 */
export function prepareResilienceWorkspace(root: string, sourceRoot = source) {
  const paths = initializeTestWorkspace(root)
  for (const directory of [root, paths.program, paths.data, paths.home, paths.business]) {
    execFileSync('git', ['-C', directory, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
      '-c', 'user.name=Resilience Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', '建立隔离验收根'])
  }
  const control = dirname(sourceRoot.replace(/\/$/, ''))
  for (const file of ['manager-workspace/.manager-workspace', 'tools/hep-lab', '.hep/sources.json']) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(control, file), join(root, file))
  }
  const copy = (relative: string) => {
    const input = join(sourceRoot, relative), output = join(paths.program, relative)
    if (!existsSync(input)) return
    mkdirSync(dirname(output), { recursive: true })
    execFileSync('/bin/cp', ['-a', '--reflink=auto', '--', input, output])
  }
  for (const entry of readdirSync(sourceRoot)) {
    if (!['.git', '.hep', '.tmp', '.env', '.local'].includes(entry)) copy(entry)
  }
  for (const entry of ['.hep/state/deploy-platform-assets', '.hep/state/lfx-runtime']) copy(entry)
}
