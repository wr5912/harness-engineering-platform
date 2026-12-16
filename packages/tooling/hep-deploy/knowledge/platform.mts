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
  const localSources = inspectKnowledge({ roots, mode: 'offline' }).references.flatMap(reference => {
    const url = new URL(reference.url)
    if (url.hostname !== 'github.com') return []
    for (const [repository, root] of [['harness-engineering-platform', program], ['harness-engineering-platform-data', data], ['platform-manager-dsh-home', home]]) {
      const prefix = `/wr5912/${repository}/blob/main/`
      if (!url.pathname.startsWith(prefix)) continue
      const path = resolve(root, decodeURIComponent(url.pathname.slice(prefix.length)))
      return path.startsWith(resolve(root) + sep) && existsSync(path) ? [{ url: reference.url, path, required: false }] : []
    }
    return []
  })
  for (const [root, label] of [[program, 'program'], [data, 'data']]) {
    if (localSources.some(source => source.path.startsWith(resolve(root) + sep))) roots.push({ root, label, include: [] })
  }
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
