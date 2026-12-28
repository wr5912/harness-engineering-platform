import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { workspaceDirectoryLayout } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import { isHepLabRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { businessArtifactObject, readBusinessArtifactLocks, type LockedBusinessArtifact } from '../../packages/tooling/hep-deploy/agent/artifact-groups.mts'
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

function snapshotArtifacts(context: Snapshot, agent: string) {
  const paths = new Set(context.allFiles)
  return readBusinessArtifactLocks(join(context.root, agent), undefined, path => {
    const source = join(agent, path)
    return paths.has(source) ? context.read(source) : undefined
  })
}

function lockedArtifactBytes(context: Snapshot, artifact: LockedBusinessArtifact) {
  const workspace = dirname(dirname(context.root))
  if (!isHepLabRoot(workspace)) return
  const { repositories } = workspaceDirectoryLayout(workspace)
  if (context.root !== join(workspace, repositories.business)) return
  const file = businessArtifactObject(join(workspace, repositories.data), artifact)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size > 1_000_000) return
  const bytes = readFileSync(file)
  if (digest(bytes) === artifact.sha256) return bytes
}

/** 校验输入按检查快照、锁定原件和插件仓精确摘要解析。 */
export function managedBuildInputs(context: Snapshot, agent: string) {
  const artifacts = new Map(snapshotArtifacts(context, agent).map(item => [item.path, item]))
  const paths = new Set(context.allFiles)
  return (path: string) => {
    const checked = join(agent, path)
    if (paths.has(checked)) return context.read(checked)
    const artifact = artifacts.get(path)
    if (!artifact) return
    const original = lockedArtifactBytes(context, artifact)
    if (original) return original
    if (!cachedSources.has(context)) cachedSources.set(context, discoverSources(context))
    const sources = cachedSources.get(context)
    if (sources) return matchingSource(sources, path, artifact.sha256)
  }
}

/** 物化到业务仓的共享制品必须对应所属插件仓锁定提交中的受检源码。 */
export function verifiedBrowserArtifacts(context: Snapshot, agent: string, directory: string) {
  const verified = new Map<string, Buffer>()
  const plugins = directory.match(/^.*\/harness-bundle\/plugins(?=\/|$)/u)?.[0]
  if (!plugins || !context.allFiles.includes(join(plugins, 'artifacts.json'))) return verified
  try {
    const artifacts = snapshotArtifacts(context, agent)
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
