import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { workspaceLocalRelativePath } from '../../paths.mts'
import { runtimeSource } from '../../plugin/src/agents/business-source.ts'
import { assertAssetPath, dataPath } from '../../plugin/src/tasks/files.ts'
import { sha256File } from '../manifest.mts'

const declaration = 'dsh/managed/artifacts.json'

interface LockedArtifact {
  path: string
  sha256: string
  inline: string
  object: string
}

function managedPath(candidate: string, path: string): string {
  if (typeof path !== 'string' || !path.startsWith('dsh/managed/')) throw new Error('业务制品必须位于 dsh/managed')
  assertAssetPath(path)
  return dataPath(candidate, path)
}

function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile()) throw new Error(`业务制品路径必须是普通文件：${path}`)
  return true
}

function verifyDigest(path: string, artifact: LockedArtifact) {
  if (sha256File(path) !== artifact.sha256) throw new Error(`业务制品摘要不符：${artifact.path}，期望 ${artifact.sha256}`)
}

function lockedText(candidate: string, path: string, metadata?: Map<string, BusinessArtifact>) {
  const sourcePath = managedPath(candidate, path)
  if (!regularFile(sourcePath)) return
  const bytes = readFileSync(sourcePath)
  metadata?.set(path, { sourcePath, sha256: createHash('sha256').update(bytes).digest('hex') })
  return bytes.toString('utf8')
}

function readArtifactLocks(candidate: string, dataRoot: string, metadata?: Map<string, BusinessArtifact>): LockedArtifact[] {
  const content = lockedText(candidate, declaration, metadata)
  if (content === undefined) return []
  const manifest = JSON.parse(content)
  if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.groups) || !manifest.groups.length) throw new Error('业务制品组声明无效')
  const artifacts = new Map<string, LockedArtifact>()
  for (const group of manifest.groups) {
    const checksums = lockedText(candidate, group?.checksums, metadata)
    if (checksums === undefined || !Array.isArray(group.files) || !group.files.length) throw new Error('业务制品组缺少校验清单或文件')
    const records = checksums.trimEnd().split(/\r?\n/).map(line => /^([a-f0-9]{64}) [ *]([^\r\n]+)$/.exec(line))
    for (const file of group.files) {
      if (typeof file !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file)) throw new Error('业务制品组只允许校验清单同目录的文件名')
      const matches = records.filter(record => record?.[2] === file)
      const relative = `${posix.dirname(group.checksums)}/${file}`
      if (matches.length !== 1 || artifacts.has(relative)) throw new Error(`业务制品需要唯一的内容摘要：${relative}`)
      const sha256 = matches[0]![1]!
      artifacts.set(relative, { path: relative, sha256, inline: managedPath(candidate, relative),
        object: dataPath(dataRoot, workspaceLocalRelativePath('artifacts', 'business-assets', sha256)) })
    }
  }
  return [...artifacts.values()]
}

export interface BusinessArtifact {
  sha256: string
  sourcePath: string
}

function verifiedArtifacts(candidate: string, dataRoot: string, metadata?: Map<string, BusinessArtifact>) {
  return readArtifactLocks(candidate, dataRoot, metadata).map(artifact => {
    const inline = regularFile(artifact.inline)
    const stored = regularFile(artifact.object)
    if (!inline && !stored) throw new Error(`业务制品缺失：${artifact.path}（${artifact.sha256}）`)
    if (inline) verifyDigest(artifact.inline, artifact)
    if (stored) verifyDigest(artifact.object, artifact)
    return { artifact, inline, stored, sourcePath: stored ? artifact.object : artifact.inline }
  })
}

export function businessArtifacts(candidate: string, dataRoot: string): ReadonlyMap<string, BusinessArtifact> {
  const files = new Map<string, BusinessArtifact>()
  for (const { artifact, sourcePath } of verifiedArtifacts(candidate, dataRoot, files)) {
    if (files.has(artifact.path)) throw new Error(`制品组校验清单不能同时声明为制品：${artifact.path}`)
    files.set(artifact.path, { sha256: artifact.sha256, sourcePath })
  }
  return files
}

function materialize(artifact: LockedArtifact, source: string, target: string, mode: number) {
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`
  try {
    copyFileSync(source, temporary, constants.COPYFILE_EXCL)
    verifyDigest(temporary, artifact)
    chmodSync(temporary, mode)
    try { linkSync(temporary, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !regularFile(target)) throw error
      verifyDigest(target, artifact)
    }
  } finally { rmSync(temporary, { force: true }) }
}

export function syncBusinessArtifacts(dataRoot: string, selector: string, mode: 'publish' | 'prepare') {
  if (mode === 'prepare' && selector.includes('@')) throw new Error('制品工作区准备需要当前业务检出')
  const source = runtimeSource(dataRoot, selector)
  const candidate = resolve(source.repository_root, source.candidate_root, '..')
  const entries = verifiedArtifacts(candidate, dataRoot)
  if (!entries.length) throw new Error('当前智能体没有业务制品组声明')
  return entries.map(({ artifact, inline, stored, sourcePath }) => {
    const target = mode === 'publish' ? artifact.object : artifact.inline
    const present = mode === 'publish' ? stored : inline
    if (!present) materialize(artifact, sourcePath, target, mode === 'publish' ? 0o400 : 0o644)
    return { path: artifact.path, sha256: artifact.sha256, target }
  })
}
