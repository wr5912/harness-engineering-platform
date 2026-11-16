import { versionSources } from '../plugin/src/agents/version-source.ts'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { copyTree, removeTree, run, safeRelative } from './fsutil.mts'

/** 依赖来自目标架构资源；不把开发机的原生模块混进跨架构包。 */
export function copyDataDependencies(root: string, assets: string): void {
  const { sources, errors } = versionSources(root)
  if (Object.keys(errors).length) console.warn(`pack warning: 部分业务来源声明不可读取：${JSON.stringify(errors)}`)
  for (const candidate of new Set<string>(Object.values(sources).map((source: any) => safeRelative(source.candidate_root)))) {
    const managed = join(root, candidate, 'managed')
    if (!existsSync(managed)) continue
    for (const name of readdirSync(managed)) {
      const manifest = join(managed, name, 'package.json')
      if (!existsSync(manifest)) continue
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      const dependencies = new Set([...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.peerDependencies || {}).filter(name => !pkg.peerDependenciesMeta?.[name]?.optional)])
      if (!dependencies.size) continue
      const relative = join(candidate, 'managed', name, 'node_modules')
      const prepared = join(assets, 'data', relative)
      for (const dependency of dependencies) {
        if (!existsSync(join(prepared, safeRelative(dependency)))) console.warn(`pack warning: 离线资源未登记业务插件依赖：${join(prepared, dependency)}`)
      }
      if (!existsSync(prepared)) continue
      // 依赖以目标架构资源为准，不能叠加快照中遗留的目录或链接。
      removeTree(join(root, relative))
      copyTree(prepared, join(root, relative))
      run('chmod', ['-R', 'a+rX', join(root, relative)])
    }
  }
}

export interface DataRootCheck {
  workspaceId?: string
  skills: number
  missing: string[]
}

function countSkills(root: string): number {
  const directory = join(root, '.agents', 'skills')
  if (!existsSync(directory) || !statSync(directory).isDirectory()) return 0
  return readdirSync(directory).filter(name => existsSync(join(directory, name, 'SKILL.md'))).length
}

/** 读取工作区元信息；缺失的说明或配置只进入诊断。 */
export function inspectDataRoot(root: string): DataRootCheck {
  const missing: string[] = []
  for (const name of ['workspace.json', 'AGENTS.md', 'config']) {
    if (!existsSync(join(root, name))) missing.push(name)
  }
  const skills = countSkills(root)
  let workspaceId: string | undefined
  try {
    const value = JSON.parse(readFileSync(join(root, 'workspace.json'), 'utf8'))
    if (typeof value?.id === 'string') workspaceId = value.id
  } catch {
    if (!missing.includes('workspace.json')) missing.push('workspace.json（无效）')
  }
  return { workspaceId, skills, missing }
}
