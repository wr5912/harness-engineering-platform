import { businessPluginDirectory } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { workspaceLocalRelativePath } from '../../../host/hep-context/contracts/paths.ts'
import { ensurePublicationParent, publishStagedFile, withPublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { dataPath } from '../../../host/hep-assets/contracts/asset-files.ts'
import { assertAssetPath } from '../../../host/hep-assets/contracts/candidate-files.ts'
import { harnessRelativePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { sha256File } from '../manifest.mts'

export const businessArtifactStoreDirectory = workspaceLocalRelativePath('artifacts', 'business-assets')

export interface LockedBusinessArtifact {
  path: string
  sha256: string
  inline: string
}

function managedPath(candidate: string, path: string, directory: string, read?: ArtifactReader): string {
  if (typeof path !== 'string' || !path.startsWith(directory + '/')) throw new Error(`业务制品必须位于 ${directory}`)
  const relative = harnessRelativePath(path)
  assertAssetPath(relative)
  return read ? resolve(candidate, relative) : dataPath(candidate, relative)
}

function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile()) throw new Error(`业务制品路径必须是普通文件：${path}`)
  return true
}

function verifyDigest(path: string, artifact: LockedBusinessArtifact) {
  if (sha256File(path) !== artifact.sha256) throw new Error(`业务制品摘要不符：${artifact.path}，期望 ${artifact.sha256}`)
}

export function inspectBusinessArtifact(path: string, artifact: LockedBusinessArtifact): boolean {
  if (!regularFile(path)) return false
  verifyDigest(path, artifact)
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
  return group.files.map((file: unknown): LockedBusinessArtifact => {
    if (typeof file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file)) throw new Error('业务制品组只允许填写文件名')
    const relative = `${directory}/${file}`
    const matches = records.filter(record => record?.[2] === file)
    if (matches.length !== 1) throw new Error(`业务制品需要唯一的内容摘要：${relative}`)
    return { path: relative, sha256: matches[0]![1]!, inline: managedPath(candidate, relative, plugins, read) }
  })
}

export function readBusinessArtifactLocks(candidate: string, metadata?: Map<string, BusinessArtifact>, read?: ArtifactReader): LockedBusinessArtifact[] {
  const locks = metadata ?? new Map<string, BusinessArtifact>()
  const plugins = businessPluginDirectory(candidate, read)
  const content = lockedText(candidate, plugins + '/artifacts.json', plugins, locks, read)
  if (content === undefined) return []
  const manifest = JSON.parse(content)
  if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.groups) || !manifest.groups.length) throw new Error('业务制品组声明无效')
  const artifacts = new Map<string, LockedBusinessArtifact>()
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

function verifiedArtifacts(candidate: string, dataRoot: string, metadata?: Map<string, BusinessArtifact>) {
  return readBusinessArtifactLocks(candidate, metadata).map(artifact => {
    const object = businessArtifactObject(dataRoot, artifact)
    const inline = inspectBusinessArtifact(artifact.inline, artifact)
    const stored = inspectBusinessArtifact(object, artifact)
    if (!inline && !stored) throw new Error(`业务制品缺失：${artifact.path}（${artifact.sha256}）`)
    return { artifact, object, inline, stored, sourcePath: stored ? object : artifact.inline }
  })
}

export function businessArtifactObject(dataRoot: string, artifact: LockedBusinessArtifact): string {
  return dataPath(dataRoot, `${businessArtifactStoreDirectory}/${artifact.sha256}`)
}

export function businessArtifacts(candidate: string, dataRoot: string): ReadonlyMap<string, BusinessArtifact> {
  const files = new Map<string, BusinessArtifact>()
  for (const { artifact, sourcePath } of verifiedArtifacts(candidate, dataRoot, files)) {
    files.set(artifact.path, { sha256: artifact.sha256, sourcePath })
  }
  return files
}

function stageBusinessArtifact(artifact: LockedBusinessArtifact, source: string, temporary: string, mode: number) {
  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) throw new Error('业务制品来源须为普通文件：' + source)
    copyFileSync('/proc/self/fd/' + fd, temporary, constants.COPYFILE_EXCL)
    verifyDigest(temporary, artifact)
    chmodSync(temporary, mode)
  } finally { closeSync(fd) }
}

export function copyBusinessArtifact(artifact: LockedBusinessArtifact, source: string, target: string, mode: number,
  staging: string, owner?: string): void {
  if (inspectBusinessArtifact(target, artifact)) return
  ensurePublicationParent(target, owner)
  publishStagedFile(staging, target, temporary => stageBusinessArtifact(artifact, source, temporary, mode), (temporary, destination) => {
    try { linkSync(temporary, destination) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !regularFile(destination)) throw error
      verifyDigest(destination, artifact)
    }
  }, owner)
}

export function syncBusinessArtifacts(dataRoot: string, selector: string, mode: 'publish' | 'prepare') {
  if (mode === 'prepare' && selector.includes('@')) throw new Error('制品工作区准备需要当前业务检出')
  const source = runtimeSource(dataRoot, selector)
  const candidate = resolve(source.repository_root, source.candidate_root, '..')
  const entries = verifiedArtifacts(candidate, dataRoot)
  if (!entries.length) throw new Error('当前智能体没有业务制品组声明')
  const publish = mode === 'publish'
  const files = entries.map(({ artifact, object, stored, inline, sourcePath }) => ({
    artifact, target: publish ? object : artifact.inline, present: publish ? stored : inline, sourcePath,
  }))
  if (files.some(file => !file.present)) withPublicationScratch(dataRoot, staging => {
    for (const { artifact, target, present, sourcePath } of files) {
      if (!present) copyBusinessArtifact(artifact, sourcePath, target, publish ? 0o400 : 0o644, staging, dataRoot)
    }
  })
  return files.map(({ artifact, target }) => ({ path: artifact.path, sha256: artifact.sha256, target }))
}
