import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { postgresRunReferences } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-references'

export { postgresRunReferences }

const runMetadata = /^(?:run|manifest|summary|artifacts|execution|inputs\.lock)\.(?:json|ya?ml)$/
const isDirectory = (path: string) => existsSync(path) && realpathSync(path) === path && lstatSync(path).isDirectory()

function files(root: string, references: string[]) {
  const directories = [root], visited = new Set<string>()
  for (const path of directories) {
    if (!isDirectory(path)) continue
    const stat = lstatSync(path), key = `${stat.dev}:${stat.ino}`
    if (visited.has(key)) continue
    visited.add(key)
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name)
      if (entry.isSymbolicLink()) references.push(resolve(dirname(file), readlinkSync(file)))
      else if (entry.isDirectory()) directories.push(file)
      else if (entry.isFile() && runMetadata.test(entry.name)) references.push(readFileSync(file, 'utf8'))
    }
  }
}

export function runReferences(dataRoot: string) {
  const references: string[] = []
  for (const path of [join(dataRoot, 'evolution/runs'), workspaceLocalPath(dataRoot, 'evaluation-staging'), workspaceLocalPath(dataRoot, 'mcp', 'runs')]) {
    files(path, references)
  }
  return references
}

function lockText(path: string) {
  if (!existsSync(path)) return undefined
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error(`锁定文件须为实体文件：${path}`)
  return readFileSync(path, 'utf8')
}

function protectedReleasePaths(root: string) {
  if (!isDirectory(root)) return []
  const releases = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    const path = join(root, entry.name), manifest = lockText(join(path, 'release.manifest.yaml'))
    if (!manifest) return []
    const receipt = JSON.parse(manifest)
    const config = JSON.parse(lockText(join(path, 'config.snapshot.json')) ?? 'null')
    return [{ path, status: receipt.status, environment: config?.environment, ended: Date.parse(receipt.finishedAt),
      pinned: receipt.pinned === true || existsSync(join(path, '.pin')) }]
  }).sort((left, right) => right.ended - left.ended)
  const count = new Map<string, number>()
  return releases.filter(release => {
    if (release.status === 'building') return true
    if (release.status !== 'completed' || typeof release.environment !== 'string' || !Number.isFinite(release.ended)) return release.pinned
    const rank = count.get(release.environment) ?? 0
    count.set(release.environment, rank + 1)
    return release.pinned || rank < 3
  }).flatMap(release => ['workspace.lock.yaml', 'release.manifest.yaml'].map(name => join(release.path, name)))
}

export function releaseLocks(programRoot: string, controlRoot?: string) {
  const paths = [workspaceLocalPath(programRoot, 'installation.json'), join(programRoot, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')]
  if (controlRoot) {
    for (const layout of ['.hep', '.hep-lab']) {
      paths.push(join(controlRoot, layout, 'workspace.lock.yaml'), join(controlRoot, layout, 'workspace.lock.previous.yaml'))
      paths.push(...protectedReleasePaths(join(controlRoot, layout, 'releases')))
    }
  }
  return paths.map(lockText).filter((source): source is string => source !== undefined)
}

export async function releaseAndRunReferences(programRoot: string, dataRoot: string, controlRoot?: string) {
  return [...releaseLocks(programRoot, controlRoot), ...runReferences(dataRoot), ...await postgresRunReferences(programRoot, dataRoot)]
}

export function runtimeSelections(dataRoot: string) {
  const text = lockText(workspaceLocalPath(dataRoot, 'artifacts', 'runtime-images', 'registry.json'))
  if (!text) return []
  type Image = { id?: string; tag?: string }
  const state = JSON.parse(text) as { selected?: Image; previousByInstance?: Record<string, Image> }
  const records = [state.selected, ...Object.values(state.previousByInstance ?? {})]
  return records.flatMap(record => [record?.id, record?.tag].filter((value): value is string => typeof value === 'string'))
}

export function mentions(documents: string[], identifiers: string[]) {
  return identifiers.some(id => id && documents.some(document => document.includes(id) || document.includes(encodeURI(id))))
}

export function mentionsImage(documents: string[], id: string, tags: string[] = [], digests: string[] = []) {
  return mentions(documents, [id, id.replace(/^sha256:/, ''), ...tags, ...digests])
}
