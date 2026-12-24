import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyTree, run } from '../fsutil.mts'
import type { RuntimeEntry } from '../manifest.mts'
import { inspectKnowledge, type KnowledgeRoot } from './index.mts'
import { managerHome } from '../../../host/hep-context/contracts/manager-home.ts'
import { bundlePaths, platformKnowledgeDirectory } from '../bundle-layout.mts'

/** 完整平台只收集冻结快照中的管理身份与已声明扩展，不另扫业务 Candidate。 */
export function managementKnowledgeRoots(dataRoot: string, homeRoot?: string): KnowledgeRoot[] {
  const root = homeRoot ?? managerHome(resolve(dataRoot))
  const skills = existsSync(join(root, 'skills')) ? 'skills' : '.agents/skills'
  const include = ['AGENTS.md', skills, 'docs'].filter(path => existsSync(join(root, path)))
  return include.length ? [{ root, label: 'management', include }] : []
}

export function collectPlatformKnowledge(staging: string, cacheDir?: string): RuntimeEntry | undefined {
  const data = join(staging, bundlePaths.data)
  const workspaceHome = join(staging, bundlePaths.managerHome)
  const home = existsSync(workspaceHome) ? workspaceHome : managerHome(data)
  const roots = managementKnowledgeRoots(data, home)
  if (!roots.length) return undefined
  const program = join(staging, bundlePaths.program)
  // 用介质中冻结的来源登记匹配完整分支名，保留无来源登记的历史介质语义。
  const sourcesFile = join(staging, '.hep/sources.json')
  const sources = existsSync(sourcesFile) ? JSON.parse(readFileSync(sourcesFile, 'utf8')).repositories : undefined
  const lockFile = join(staging, '.hep/workspace.lock.yaml')
  const workspaceRef = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, 'utf8')).repositories?.workspace?.ref : undefined
  const bindings = [
    ['platform', 'harness-engineering-platform', program],
    ['data', 'harness-engineering-platform-data', data],
    ['platform_manager_dsh_home', 'platform-manager-dsh-home', home],
  ] as const
  const localSources = inspectKnowledge({ roots, mode: 'offline' }).references.flatMap(reference => {
    const url = new URL(reference.url)
    if (url.origin !== 'https://github.com') return []
    let pathname: string
    try { pathname = decodeURIComponent(url.pathname) } catch { return [] }
    // 控制仓只提供公开审查原则，不能按任意 URL 读取介质根下的文件。
    if (workspaceRef && pathname === `/wr5912/hep-lab/blob/${workspaceRef}/REVIEW.md`) {
      const path = join(staging, 'REVIEW.md')
      return existsSync(path) ? [{ url: reference.url, path, required: false }] : []
    }
    for (const [key, repository, root] of bindings) {
      const ref = sources?.[key]?.ref ?? 'main'
      const prefix = `/wr5912/${repository}/blob/${ref}/`
      if (!pathname.startsWith(prefix)) continue
      const suffix = pathname.slice(prefix.length)
      if (suffix.split('/').some(part => !part || part === '.' || part === '..')) return []
      const path = resolve(root, suffix)
      return path.startsWith(resolve(root) + sep) && existsSync(path) ? [{ url: reference.url, path, required: false }] : []
    }
    return []
  })
  for (const [root, label] of [[program, 'program'], [data, 'data']]) {
    if (localSources.some(source => source.path.startsWith(resolve(root) + sep))) roots.push({ root, label, include: [] })
  }
  if (localSources.some(source => source.path === join(staging, 'REVIEW.md'))) roots.push({ root: staging, label: 'control', include: [] })
  if (cacheDir && existsSync(cacheDir)) roots.push({ root: resolve(cacheDir), label: 'prepared-knowledge', include: [] })
  const input = join(staging, '.knowledge-input.json'), output = join(staging, '.knowledge-result.json')
  const outDir = join(data, platformKnowledgeDirectory)
  writeFileSync(input, JSON.stringify({ roots, localSources, mode: 'offline', outDir }))
  try {
    run(process.execPath, [fileURLToPath(new URL('./cli.mts', import.meta.url)), input, output], { timeout: 0 })
    if (cacheDir && !existsSync(cacheDir)) copyTree(outDir, cacheDir)
    return { path: `${bundlePaths.data}/${platformKnowledgeDirectory}/index.json`, version: '1', source: 'management-skills' }
  } finally {
    rmSync(input, { force: true }); rmSync(output, { force: true })
  }
}
