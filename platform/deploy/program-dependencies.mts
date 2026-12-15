import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { pnpmInstalledLockMatches } from '../build-env.mts'
import { isSubpath } from './fsutil.mts'

export const programDependencyProjects = ['platform/plugin', 'runtime/adapters/dsh-web'] as const
export const programDependencyContracts = ['package.json', 'pnpm-lock.yaml'] as const

type ProgramPackage = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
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

/** 用冻结程序依赖合同核对实际缓存。只读检查链接和包声明，可用于异架构资源。 */
export function assertOfflineProgramDependencies(programRoot: string, preparedProgram: string): void {
  const require = createRequire(join(preparedProgram, 'platform/plugin/package.json'))
  for (const directory of programDependencyProjects) {
    const source = join(programRoot, directory), prepared = join(preparedProgram, directory)
    try {
      for (const name of programDependencyContracts) {
        if (!readFileSync(join(source, name)).equals(readFileSync(join(prepared, name)))) throw new Error(`${name} 与冻结程序快照不同`)
      }
      const lock = readFileSync(join(source, 'pnpm-lock.yaml'), 'utf8')
      const modulesPath = join(prepared, 'node_modules'), modules = realpathSync(modulesPath)
      const modulesEntry = lstatSync(modulesPath)
      if (!isSubpath(realpathSync(prepared), modules) || modulesEntry.isSymbolicLink() && isAbsolute(readlinkSync(modulesPath))) {
        throw new Error('node_modules 目录指向离线项目之外或使用绝对路径链接')
      }
      const installed = readFileSync(join(modules, '.pnpm/lock.yaml'), 'utf8')
      if (!pnpmInstalledLockMatches(lock, installed, text => require('js-yaml').load(text))) {
        throw new Error('node_modules/.pnpm/lock.yaml 与 pnpm-lock.yaml 不同')
      }
      const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as ProgramPackage
      const peers = Object.fromEntries(Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => !manifest.peerDependenciesMeta?.[name]?.optional))
      for (const [name, version] of Object.entries({ ...peers, ...manifest.devDependencies, ...manifest.dependencies })) checkDirectPackage(modules, name, version)
    } catch (cause) {
      throw new Error(`离线程序依赖与冻结源码不一致（${directory}）：${(cause as Error).message}。请在对应架构运行 platform/dsh-deploy release-prepare 后重新打包`, { cause })
    }
  }
}
