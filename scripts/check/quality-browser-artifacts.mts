import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { workspaceDirectoryLayout } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import { isHepLabRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { readBusinessArtifactLocks, type BusinessArtifact } from '../../packages/tooling/hep-deploy/agent/artifact-groups.mts'
import { readPluginSourcePackages } from './plugin-sources.mts'
import { isQualitySource } from './quality-tools.mts'
import type { Context } from './types.mts'

type Snapshot = Pick<Context, 'root' | 'read' | 'allFiles'>
type Blob = { object: string; path: string }
type OwnedSources = { repository: string; files: Blob[] }
const cachedSources = new WeakMap<Snapshot, OwnedSources | undefined>()
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function git(repository: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  return execFileSync('git', ['--no-optional-locks', '-C', repository, ...args], {
    env, timeout: 10_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function discoverSources(context: Snapshot): OwnedSources | undefined {
  const workspace = dirname(dirname(context.root))
  if (!isHepLabRoot(workspace)) return
  const layout = workspaceDirectoryLayout(workspace)
  if (!layout.plugins || context.root !== join(workspace, layout.repositories.business)) return
  const source = JSON.parse(readFileSync(join(workspace, '.hep/workspace.lock.yaml'), 'utf8')).pluginSources?.business
  const { packages } = readPluginSourcePackages(workspace, 'business', source)
  const repository = join(workspace, source.path), directories = packages.map(item => item.directory)
  const tree = git(repository, ['ls-tree', '-r', '-z', source.commit, '--', ...directories]).toString('utf8')
  const files = tree.split('\0').flatMap(line => {
    const entry = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/u.exec(line)
    return entry ? [{ object: entry[1], path: entry[2] }] : []
  })
  return { repository, files }
}

function matchingSource({ repository, files }: OwnedSources, path: string, expected: string) {
  const matches = files.filter(file => basename(file.path) === basename(path)).flatMap(file => {
    const bytes = git(repository, ['cat-file', 'blob', file.object])
    return isQualitySource(file.path, () => bytes.length) && digest(bytes) === expected ? [bytes] : []
  })
  if (matches.length === 1) return matches[0]
}

function verifiedDeclarations(context: Snapshot, agent: string, declaration: string) {
  const metadata = new Map<string, BusinessArtifact>(), candidate = join(context.root, agent)
  const artifacts = readBusinessArtifactLocks(candidate, metadata)
  if (!metadata.has(declaration)) return []
  for (const [path, expected] of metadata) {
    const file = join(agent, path)
    const bytes = context.allFiles.includes(file) ? context.read(file) : undefined
    if (!bytes || digest(bytes) !== expected.sha256) return []
  }
  return artifacts
}

/** 物化到业务仓的共享制品必须对应所属插件仓锁定提交中的受检源码。 */
export function verifiedBrowserArtifacts(context: Snapshot, agent: string, directory: string) {
  const verified = new Map<string, Buffer>()
  const plugins = directory.match(/^.*\/harness-bundle\/plugins(?=\/|$)/u)?.[0]
  if (!plugins || !context.allFiles.includes(join(plugins, 'artifacts.json'))) return verified
  try {
    const artifacts = verifiedDeclarations(context, agent, plugins.slice(agent.length + 1) + '/artifacts.json')
      .filter(artifact => dirname(join(agent, artifact.path)) === directory)
    if (!artifacts.length) return verified
    if (!cachedSources.has(context)) cachedSources.set(context, discoverSources(context))
    const sources = cachedSources.get(context)
    if (!sources) return verified
    for (const artifact of artifacts) {
      const path = join(agent, artifact.path), projected = context.read(path)
      if (projected && digest(projected) !== artifact.sha256) continue
      const bytes = matchingSource(sources, path, artifact.sha256)
      if (bytes) verified.set(path, bytes)
    }
  } catch { return new Map<string, Buffer>() }
  return verified
}
