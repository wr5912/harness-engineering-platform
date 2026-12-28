import { existsSync, globSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parse } from './platform-support/plugin/node_modules/yaml/dist/index.js'
import { pnpmInstalledLockMatches } from './build/pnpm-lock.mts'
import { isSubpath } from './fsutil.mts'

export const programDependencyProjects = ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter'] as const
export const programDependencyContracts = ['package.json', 'pnpm-lock.yaml'] as const
export const managerProfileProject = 'profiles/harness-platform'
export const managerProfileAssets = 'platform-manager-dsh-home/' + managerProfileProject
export const managerSkillProject = 'skills/reviewing-agent-skills/scripts'
export const managerSkillAssets = 'platform-manager-dsh-home/' + managerSkillProject

type ProgramPackage = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

export function projectDependencyFiles(source: string): string[] {
  return [...programDependencyContracts, 'pnpm-workspace.yaml', '.npmrc', ...globSync('patches/**/*.patch', { cwd: source }).sort()]
}

function checkDirectPackage(modules: string, name: string, version: string): void {
  const path = join(modules, name), label = `node_modules/${name}`
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry || entry.isSymbolicLink() && isAbsolute(readlinkSync(path))) throw new Error(`${label} 缺失或使用绝对路径链接`)
  const declaration = realpathSync(join(path, 'package.json'))
  if (!isSubpath(modules, declaration)) throw new Error(`${label} 指向离线依赖目录之外`)
  const installed = JSON.parse(readFileSync(declaration, 'utf8')) as { name?: string; version?: string }
  const packageName = /^npm:(@?[^@]+)@/.exec(version)?.[1] ?? name
  const exact = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)
  if (installed.name !== packageName || !installed.version || exact && installed.version !== version) {
    throw new Error(`${label} 的包身份与声明不匹配：${installed.name}@${installed.version}，需要 ${packageName}@${version}`)
  }
}

function assertProjectDependencies(source: string, prepared: string, mode: 'program' | 'profile' = 'program'): void {
  const contracts = mode === 'profile' ? projectDependencyFiles(source).filter(name => existsSync(join(source, name))) : programDependencyContracts
  for (const name of contracts) {
    if (!readFileSync(join(source, name)).equals(readFileSync(join(prepared, name)))) throw new Error(`${name} 与冻结项目快照不同`)
  }
  const lock = readFileSync(join(source, 'pnpm-lock.yaml'), 'utf8')
  const modulesPath = join(prepared, 'node_modules')
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as ProgramPackage
  const peers = Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => !manifest.peerDependenciesMeta?.[name]?.optional))
  const direct = { ...peers, ...manifest.devDependencies, ...manifest.dependencies }
  if (mode === 'profile') {
    for (const [name, version] of Object.entries(manifest.optionalDependencies ?? {})) {
      if (lstatSync(join(modulesPath, name), { throwIfNoEntry: false })) direct[name] = version
      else delete direct[name]
    }
    if (!Object.keys(direct).length && !existsSync(join(modulesPath, '.pnpm/lock.yaml'))) return
  }
  const modules = realpathSync(modulesPath)
  const modulesEntry = lstatSync(modulesPath)
  if (!isSubpath(realpathSync(prepared), modules) || modulesEntry.isSymbolicLink() && isAbsolute(readlinkSync(modulesPath))) {
    throw new Error('node_modules 目录指向离线项目之外或使用绝对路径链接')
  }
  if (!pnpmInstalledLockMatches(lock, readFileSync(join(modules, '.pnpm/lock.yaml'), 'utf8'), parse)) throw new Error('node_modules/.pnpm/lock.yaml 与 pnpm-lock.yaml 不同')
  for (const [name, version] of Object.entries(direct)) checkDirectPackage(modules, name, version)
}

export function assertOfflineProgramDependencies(programRoot: string, preparedProgram: string): void {
  for (const directory of programDependencyProjects) {
    try { assertProjectDependencies(join(programRoot, directory), join(preparedProgram, directory)) }
    catch (cause) {
      throw new Error(`离线程序依赖与冻结源码不一致（${directory}）：${(cause as Error).message}。请在对应架构运行 packages/tooling/hep-deploy/platform-support/dsh-deploy release-prepare 后重新打包`, { cause })
    }
  }
}

export function assertOfflineManagerProfileDependencies(home: string, assetsDir: string): void {
  const source = join(home, managerProfileProject)
  if (!existsSync(join(source, 'pnpm-lock.yaml'))) return
  try { assertProjectDependencies(source, join(assetsDir, managerProfileAssets), 'profile') }
  catch (cause) {
    throw new Error(`管理助手 Profile 离线依赖与冻结源码不一致：${(cause as Error).message}。请用 release-prepare 更新离线资源`, { cause })
  }
}

export function managerSkillDependencySource(home: string): string | undefined {
  const source = join(home, managerSkillProject)
  return programDependencyContracts.some(path => existsSync(join(source, path))) ? source : undefined
}

export function offlineManagerSkillModules(home: string, assetsDir: string): string | undefined {
  const source = managerSkillDependencySource(home)
  if (!source) return
  const prepared = join(assetsDir, managerSkillAssets)
  try { assertProjectDependencies(source, prepared) }
  catch (cause) {
    throw new Error(`管理助手 Skill 离线依赖与冻结源码不一致：${(cause as Error).message}。请用 release-prepare 更新离线资源`, { cause })
  }
  return realpathSync(join(prepared, 'node_modules'))
}
