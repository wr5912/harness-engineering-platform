import { chmodSync, closeSync, constants, copyFileSync, fstatSync, linkSync, openSync } from 'node:fs'
import { resolve } from 'node:path'
import { workspaceLocalRelativePath } from '../../../host/hep-context/contracts/paths.ts'
import { ensurePublicationParent, publishStagedFile, withPublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { dataPath } from '../../../host/hep-assets/contracts/asset-files.ts'
import { sha256File } from '../manifest.mts'
import { readBusinessArtifactLocks, regularFile, type BusinessArtifact, type LockedBusinessArtifact } from './artifact-locks.mts'

export { readBusinessArtifactLocks, type BusinessArtifact, type LockedBusinessArtifact } from './artifact-locks.mts'

export const businessArtifactStoreDirectory = workspaceLocalRelativePath('artifacts', 'business-assets')

function verifyDigest(path: string, artifact: LockedBusinessArtifact) {
  if (sha256File(path) !== artifact.sha256) throw new Error(`业务制品摘要不符：${artifact.path}，期望 ${artifact.sha256}`)
}

export function inspectBusinessArtifact(path: string, artifact: LockedBusinessArtifact): boolean {
  if (!regularFile(path)) return false
  verifyDigest(path, artifact)
  return true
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
