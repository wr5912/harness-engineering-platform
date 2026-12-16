import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeManagementPackages, platformSupportSources, programToolPackages } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'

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
  project('apps', [], ['cli'])
  project('apps/cli', ['package.json', 'hep', 'hep.mts', 'agent.mts', 'agent-management.mts',
    'manager-start.mts', 'manager-process.mts', 'manager-initialize.mts', 'mcp.mts', 'paths.mts', 'platform.mts', 'task-files.mts',
    'instance-io.mts', 'evaluation-io.mts'])
  project('platform', [], ['deploy'])
  const managedPackages = nativeManagementPackages(sourceRoot)
  const declaredSources = [
    ...managedPackages.flatMap(({ sourceContracts }) => sourceContracts.map(({ source }) => source)),
    ...platformSupportSources(sourceRoot).flatMap(entry =>
      (entry.forward ?? []).map(forward => relative(sourceRoot, forward.source))),
  ]
  const packageGroups = new Map<string, string[]>()
  for (const { directory } of [...managedPackages, ...programToolPackages(sourceRoot)]) {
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
      const copy = ['package.json', ...(deploy ? ['cli.mts', 'manager-launch.mts', 'native-profile-references.mts', 'platform-lifecycle.mts', 'platform-readiness.mts'] : [])]
      const requiredSources = declaredSources.filter(path => path.startsWith(directory + '/'))
        .map(path => path.slice(directory.length + 1).split('/')[0])
      const localSources = [...new Set([...(deploy ? ['profile', 'build'] : mcp || context ? ['resources'] : []), ...requiredSources])]
      project(directory, copy, ['node_modules', ...localSources])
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
    if (existsSync(file)) symlinkSync(file, join(program, path))
  }
  if (existsSync(join(sourceRoot, 'scripts/check/types'))) project('scripts/check/types', [])
  if (existsSync(join(sourceRoot, 'plugins'))) project('plugins', [])
  project('runtime', [], ['adapters'])
  project('runtime/adapters', [], ['dsh-container'])
  const adapter = 'packages/runtime/hep-business-runtime/adapter'
  // 容器以此目录作为挂载闭包，Node CLI 也按入口自身的位置执行。
  cpSync(join(sourceRoot, adapter), join(program, adapter), { recursive: true, force: false, errorOnExist: true })
  const prepared = join(sourceRoot, '.hep/state/deploy-platform-assets')
  if (existsSync(prepared)) {
    mkdirSync(join(program, '.hep/state'), { recursive: true })
    symlinkSync(prepared, join(program, '.hep/state/deploy-platform-assets'))
  }
}
