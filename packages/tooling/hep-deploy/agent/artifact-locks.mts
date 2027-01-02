import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { businessPluginDirectory } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { dataPath } from '../../../host/hep-assets/contracts/asset-files.ts'
import { assertAssetPath } from '../../../host/hep-assets/contracts/candidate-files.ts'
import { harnessRelativePath } from '../../../host/hep-assets/contracts/candidate-path.ts'

export interface LockedBusinessArtifact {
  path: string
  sha256: string
  inline: string
}

type GroupedBusinessArtifact = LockedBusinessArtifact & { checksums: string }

function managedPath(candidate: string, path: string, directory: string, read?: ArtifactReader): string {
  if (typeof path !== 'string' || !path.startsWith(directory + '/')) throw new Error(`业务制品必须位于 ${directory}`)
  const relative = harnessRelativePath(path)
  assertAssetPath(relative)
  return read ? resolve(candidate, relative) : dataPath(candidate, relative)
}

export function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile()) throw new Error(`业务制品路径必须是普通文件：${path}`)
  return true
}

type ArtifactReader = (relative: string) => Buffer | undefined

function lockedText(candidate: string, path: string, directory: string, metadata: Map<string, BusinessArtifact>, read?: ArtifactReader) {
  const sourcePath = managedPath(candidate, path, directory, read)
  const bytes = read ? read(path) : regularFile(sourcePath) ? readFileSync(sourcePath) : undefined
  if (!bytes) return
  metadata.set(path, { sourcePath, sha256: createHash('sha256').update(bytes).digest('hex') })
  return bytes.toString('utf8')
}

function readArtifactGroup(candidate: string, plugins: string, group: { checksums: string; directory?: unknown; files: unknown },
  locks: Map<string, BusinessArtifact>, read?: ArtifactReader) {
  const checksums = lockedText(candidate, group?.checksums, plugins, locks, read)
  if (checksums === undefined || !Array.isArray(group.files) || !group.files.length) throw new Error('业务制品组缺少校验清单或文件')
  const directory = group.directory === undefined ? posix.dirname(group.checksums) : group.directory
  if (typeof directory !== 'string') throw new Error('业务制品组目录必须是插件目录内的相对路径')
  const records = checksums.trimEnd().split(/\r?\n/).map(line => /^([a-f0-9]{64}) [ *]([^\r\n]+)$/.exec(line))
  return group.files.map((file: unknown): GroupedBusinessArtifact => {
    if (typeof file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file)) throw new Error('业务制品组只允许填写文件名')
    const relative = `${directory}/${file}`
    const matches = records.filter(record => record?.[2] === file)
    if (matches.length !== 1) throw new Error(`业务制品需要唯一的内容摘要：${relative}`)
    return { path: relative, checksums: group.checksums, sha256: matches[0]![1]!, inline: managedPath(candidate, relative, plugins, read) }
  })
}

export function readBusinessArtifactLocks(candidate: string, metadata?: Map<string, BusinessArtifact>, read?: ArtifactReader): GroupedBusinessArtifact[] {
  const locks = metadata ?? new Map<string, BusinessArtifact>()
  const plugins = businessPluginDirectory(candidate, read)
  const content = lockedText(candidate, plugins + '/artifacts.json', plugins, locks, read)
  if (content === undefined) return []
  const manifest = JSON.parse(content)
  if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.groups) || !manifest.groups.length) throw new Error('业务制品组声明无效')
  const artifacts = new Map<string, GroupedBusinessArtifact>()
  for (const artifact of manifest.groups.flatMap((group: Parameters<typeof readArtifactGroup>[2]) => readArtifactGroup(candidate, plugins, group, locks, read))) {
    if (artifacts.has(artifact.path)) throw new Error(`业务制品需要唯一的内容摘要：${artifact.path}`)
    artifacts.set(artifact.path, artifact)
  }
  for (const path of locks.keys()) if (artifacts.has(path)) throw new Error(`制品组校验清单不能同时声明为制品：${path}`)
  return [...artifacts.values()]
}

export interface BusinessArtifact {
  sha256: string
  sourcePath: string
}
