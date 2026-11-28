import { globSync, lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { dataPath } from '../plugin/src/tasks/files.ts'
import { businessArtifactDeclaration, businessArtifactObject, businessArtifactStoreDirectory, copyBusinessArtifact,
  inspectBusinessArtifact, readBusinessArtifactLocks, type BusinessArtifact, type LockedBusinessArtifact } from './agent/artifact-groups.mts'
import { bundlePaths } from './bundle-layout.mts'
import { run } from './fsutil.mts'
import { sha256File, verifyEntries, type FileEntry, type Manifest } from './manifest.mts'

const mediaDirectory = `${bundlePaths.offline}/business-artifacts`
const declarationPaths = `agents/*/${businessArtifactDeclaration}`

function workspaceLocks(business: string, indexedDeclarations: string[] = [], includedFiles?: ReadonlySet<string>) {
  const declarations = new Set([...globSync(declarationPaths, { cwd: business }), ...indexedDeclarations])
  return [...declarations].sort().filter(path => !includedFiles || includedFiles.has(path)).map(path => {
    const candidate = path.split('/').slice(0, 2).join('/')
    const metadata = new Map<string, BusinessArtifact>()
    const artifacts = readBusinessArtifactLocks(dataPath(business, candidate), metadata)
    if (!artifacts.length) throw new Error(`五仓业务制品声明缺失：${path}`)
    return { candidate, artifacts, metadata }
  })
}

function* workspaceArtifactObjects(business: string, dataRoot: string, includedFiles?: ReadonlySet<string>) {
  for (const group of workspaceLocks(business, [], includedFiles)) {
    for (const artifact of group.artifacts) {
      if ((!includedFiles || includedFiles.has(`${group.candidate}/${artifact.path}`)) && inspectBusinessArtifact(artifact.inline, artifact)) continue
      const source = businessArtifactObject(dataRoot, artifact)
      if (!inspectBusinessArtifact(source, artifact)) throw new Error(`业务制品缺失：${group.candidate}/${artifact.path}（${artifact.sha256}）`)
      yield { artifact, source }
    }
  }
}

/** 按将进包的 Git 文件和数据仓对象库检查实际制品。 */
export function verifyWorkspaceBusinessArtifacts(business: string, dataRoot: string): void {
  const includedFiles = new Set(run('git', ['-C', business, 'ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean))
  for (const _object of workspaceArtifactObjects(business, dataRoot, includedFiles)) {
    // 枚举时核对摘要，保持对象库只读。
  }
}

/** 旧 Git 快照继续携带原位文件；缺失的冻结字节按摘要单独写入介质。 */
export function packWorkspaceBusinessArtifacts(staging: string, dataRoot: string): void {
  const business = dataPath(staging, bundlePaths.business)
  for (const { artifact, source } of workspaceArtifactObjects(business, dataRoot)) {
    copyBusinessArtifact(artifact, source, dataPath(staging, `${mediaDirectory}/${artifact.sha256}`), 0o400)
  }
}

function verifyIndexedFile(files: Map<string, FileEntry>, path: string, sha256: string) {
  const entry = files.get(path)
  if (entry?.type !== 'file' || entry.sha256 !== sha256) throw new Error(`业务制品缺少对应的文件清单或摘要不符：${path}`)
  return entry
}

interface VerifiedWorkspaceArtifacts {
  metadata: Array<{ path: string; sha256: string }>
  artifacts: Array<{ path: string; source: string; lock: LockedBusinessArtifact }>
}

/** 安装前同时核验同一 Git 快照锁、介质文件清单和实体字节。 */
export function inspectWorkspaceBusinessArtifacts(root: string, manifest: Manifest): VerifiedWorkspaceArtifacts {
  const result: VerifiedWorkspaceArtifacts = { metadata: [], artifacts: [] }
  const media = dataPath(root, mediaDirectory)
  const mediaFiles = manifest.files.filter(entry => entry.path.startsWith(mediaDirectory + '/'))
  if (!manifest.workspace?.repositories.some(repository => repository.name === 'business')) {
    if (mediaFiles.length || lstatSync(media, { throwIfNoEntry: false })) throw new Error('业务制品离线目录缺少对应的业务 Git 快照')
    return result
  }
  const business = dataPath(root, bundlePaths.business)
  const manifestFiles = new Map(manifest.files.map(entry => [entry.path, entry]))
  const prefix = bundlePaths.business + '/'
  const declared = manifest.files.map(file => file.path).filter(path => path.startsWith(prefix))
    .map(path => path.slice(prefix.length))
    .filter(path => /^agents\/[^/]+\//.test(path) && path.split('/').slice(2).join('/') === businessArtifactDeclaration)
  const expected = new Map<string, FileEntry>()
  for (const { candidate, artifacts, metadata } of workspaceLocks(business, declared)) {
    for (const [path, file] of metadata) {
      verifyIndexedFile(manifestFiles, `${prefix}${candidate}/${path}`, file.sha256)
      result.metadata.push({ path: `${candidate}/${path}`, sha256: file.sha256 })
    }
    for (const lock of artifacts) {
      const path = `${candidate}/${lock.path}`
      const offline = `${mediaDirectory}/${lock.sha256}`
      const legacy = `${bundlePaths.data}/${businessArtifactStoreDirectory}/${lock.sha256}`
      const inline = prefix + path
      const entryPath = manifestFiles.has(inline) || lstatSync(lock.inline, { throwIfNoEntry: false }) ? inline
        : manifestFiles.has(offline) ? offline : legacy
      const entry = verifyIndexedFile(manifestFiles, entryPath, lock.sha256)
      if (entryPath === offline) expected.set(offline, { ...entry, path: basename(offline) })
      const source = dataPath(root, entryPath)
      if (!inspectBusinessArtifact(source, lock)) throw new Error(`安装介质业务制品缺失：${entryPath}`)
      result.artifacts.push({ path, source, lock })
    }
  }
  const store = lstatSync(media, { throwIfNoEntry: false })
  if (mediaFiles.length !== expected.size || (store && !store.isDirectory())
    || (!store && expected.size)) throw new Error('安装介质业务制品离线目录与文件清单不符')
  if (store) {
    const problems = verifyEntries(media, [...expected.values()])
    if (problems.length) throw new Error(`业务制品离线目录校验失败：${problems.join('、')}`)
  }
  return result
}

export function restoreWorkspaceBusinessArtifacts(business: string, dataRoot: string, verified: VerifiedWorkspaceArtifacts): void {
  for (const { path, sha256 } of verified.metadata) {
    if (sha256File(dataPath(business, path)) !== sha256) throw new Error(`安装期间业务制品锁摘要变化：${path}`)
  }
  for (const { path, source, lock } of verified.artifacts) {
    const object = businessArtifactObject(dataRoot, lock)
    copyBusinessArtifact(lock, source, object, 0o400)
    copyBusinessArtifact(lock, object, dataPath(business, path), 0o644)
  }
}
