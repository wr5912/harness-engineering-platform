import { globSync, lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { dataPath } from '../../host/hep-assets/contracts/asset-files.ts'
import { businessSource } from '@harness-engineering-platform/hep-assets/source'
import { businessVariantDeclarations } from '../../host/hep-compute-variants/contracts/declarations.ts'
import { withPublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { businessArtifactObject, copyBusinessArtifact,
  inspectBusinessArtifact, readBusinessArtifactLocks, type BusinessArtifact, type LockedBusinessArtifact } from './agent/artifact-groups.mts'
import { bundlePaths } from './bundle-layout.mts'
import { run } from './fsutil.mts'
import { sha256File, verifyEntries, type FileEntry, type Manifest } from './manifest.mts'

export const businessArtifactMediaDirectory = `${bundlePaths.offline}/business-artifacts`
const variantMediaDirectory = `${bundlePaths.offline}/business-variant-artifacts`
const currentArtifactDeclarations = ['web', 'sdk'].map(profile => `dsh-home/profiles/${profile}/harness-bundle/plugins/artifacts.json`)
const retiredArtifactDeclarations = ['dsh/managed/artifacts.json', ...currentArtifactDeclarations.map(path => path.replace(/^dsh-home\//, 'dsh/'))]
const artifactDeclarations = [...currentArtifactDeclarations, ...retiredArtifactDeclarations]

function workspaceLocks(business: string, indexedDeclarations: string[] = [], includedFiles?: ReadonlySet<string>,
  candidates: readonly string[] = ['agents/*']) {
  const declarations = new Set([...candidates.flatMap(candidate =>
    artifactDeclarations.flatMap(path => globSync(`${candidate}/${path}`, { cwd: business }))), ...indexedDeclarations])
  return [...declarations].sort().filter(path => !includedFiles || includedFiles.has(path)).map(path => {
    const relative = path.split('/').slice(2).join('/')
    if (retiredArtifactDeclarations.includes(relative)) throw new Error(`旧业务制品声明已退役：${path}`)
    const candidate = path.split('/').slice(0, 2).join('/')
    const metadata = new Map<string, BusinessArtifact>()
    const artifacts = readBusinessArtifactLocks(dataPath(business, candidate), metadata)
    if (!artifacts.length || !metadata.has(relative)) throw new Error(`业务制品声明与所选 Profile 不一致：${path}`)
    return { candidate, artifacts, metadata }
  })
}

type WorkspaceArtifactSelection = { includedFiles?: ReadonlySet<string>; candidates?: readonly string[] }

function* workspaceArtifactObjects(business: string, dataRoot: string, { includedFiles, candidates }: WorkspaceArtifactSelection = {}) {
  for (const group of workspaceLocks(business, [], includedFiles, candidates)) {
    for (const artifact of group.artifacts) {
      if ((!includedFiles || includedFiles.has(`${group.candidate}/${artifact.path}`)) && inspectBusinessArtifact(artifact.inline, artifact)) continue
      const source = businessArtifactObject(dataRoot, artifact)
      if (!inspectBusinessArtifact(source, artifact)) throw new Error(`业务制品缺失：${group.candidate}/${artifact.path}（${artifact.sha256}）`)
      yield { artifact, source }
    }
  }
}

/** 固定提交中未内置的制品按内容摘要供所有变体共享。 */
function variantArtifacts(business: string, repository: string, dataRoot: string) {
  const { variants, errors } = businessVariantDeclarations(business)
  if (Object.keys(errors).length) throw new Error(`业务变体登记无效：${Object.keys(errors).join('、')}`)
  const required = new Map<string, LockedBusinessArtifact>()
  for (const variant of variants) {
    const source = businessSource(dataRoot, variant.source_id, repository)
    for (const artifact of readBusinessArtifactLocks(dataPath(source.repository_root, source.asset_root))) {
      if (!inspectBusinessArtifact(artifact.inline, artifact)) required.set(artifact.sha256, artifact)
    }
  }
  return required
}

function variantArtifactObject(dataRoot: string, artifact: LockedBusinessArtifact) {
  const object = businessArtifactObject(dataRoot, artifact)
  if (!inspectBusinessArtifact(object, artifact)) throw new Error(`固定变体业务制品缺失：${artifact.path}（${artifact.sha256}）`)
  return object
}

/** 按将进包的 Git 文件和数据仓对象库检查实际制品。 */
export function verifyWorkspaceBusinessArtifacts(business: string, dataRoot: string): void {
  const includedFiles = new Set(run('git', ['-C', business, 'ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean))
  for (const _object of workspaceArtifactObjects(business, dataRoot, { includedFiles })) {
    // 枚举时核对摘要，保持对象库只读。
  }
  const provided = new Set(workspaceLocks(business, [], includedFiles).flatMap(group => group.artifacts.map(artifact => artifact.sha256)))
  for (const artifact of variantArtifacts(business, business, dataRoot).values()) {
    if (!provided.has(artifact.sha256)) variantArtifactObject(dataRoot, artifact)
  }
}

export function materializeWorkspaceBusinessArtifacts(staging: string, dataRoot: string, candidates?: readonly string[]): string[] {
  const business = dataPath(staging, bundlePaths.business)
  const missing = [...workspaceArtifactObjects(business, dataRoot, { candidates })]
  for (const { artifact } of missing) {
    if (lstatSync(artifact.inline, { throwIfNoEntry: false })) {
      throw new Error(`业务快照内的制品与来源摘要不一致：${artifact.path}`)
    }
  }
  return missing.map(({ artifact, source }) => {
    copyBusinessArtifact(artifact, source, artifact.inline, 0o644, staging)
    return artifact.inline
  })
}

/** 原位文件随业务快照交付，缺失的冻结字节按摘要写入离线制品目录。 */
export function packWorkspaceBusinessArtifacts(staging: string, dataRoot: string, repository?: string): void {
  const business = dataPath(staging, bundlePaths.business)
  for (const { artifact, source } of workspaceArtifactObjects(business, dataRoot)) {
    copyBusinessArtifact(artifact, source, dataPath(staging, `${businessArtifactMediaDirectory}/${artifact.sha256}`), 0o400, staging)
  }
  if (!repository) return
  const provided = new Set(workspaceLocks(business).flatMap(group => group.artifacts.map(artifact => artifact.sha256)))
  for (const artifact of variantArtifacts(business, repository, dataRoot).values()) {
    if (provided.has(artifact.sha256)) continue
    const object = variantArtifactObject(dataRoot, artifact)
    copyBusinessArtifact(artifact, object, dataPath(staging, `${variantMediaDirectory}/${artifact.sha256}`), 0o400, staging)
  }
}

function verifyIndexedFile(files: Map<string, FileEntry>, path: string, sha256: string) {
  const entry = files.get(path)
  if (entry?.type !== 'file' || entry.sha256 !== sha256) throw new Error(`业务制品缺少对应的文件清单或摘要不符：${path}`)
  return entry
}

function inspectWorkspaceArtifact(root: string, files: Map<string, FileEntry>, path: string, lock: LockedBusinessArtifact) {
  const inline = `${bundlePaths.business}/${path}`
  const offline = `${businessArtifactMediaDirectory}/${lock.sha256}`
  const entryPath = files.has(inline) || lstatSync(lock.inline, { throwIfNoEntry: false }) ? inline : offline
  const entry = verifyIndexedFile(files, entryPath, lock.sha256)
  const source = dataPath(root, entryPath)
  if (!inspectBusinessArtifact(source, lock)) throw new Error(`安装介质业务制品缺失：${entryPath}`)
  return { artifact: { path, source, lock }, offlineEntry: entryPath === offline ? entry : undefined }
}

interface VerifiedWorkspaceArtifacts {
  metadata: Array<{ path: string; sha256: string }>
  artifacts: Array<{ path: string; source: string; lock: LockedBusinessArtifact }>
  variantObjects: Map<string, string>
}

function verifyFrozenVariantObjects(root: string, files: FileEntry[]) {
  const directory = dataPath(root, variantMediaDirectory)
  const objects = new Map<string, string>()
  for (const entry of files) {
    const hash = entry.path.slice(variantMediaDirectory.length + 1)
    if (!/^[a-f0-9]{64}$/.test(hash) || entry.type !== 'file' || entry.sha256 !== hash) throw new Error('固定变体离线制品摘要无效')
    objects.set(hash, dataPath(directory, hash))
  }
  if (lstatSync(directory, { throwIfNoEntry: false })) {
    const problems = verifyEntries(directory, files.map(entry => ({ ...entry, path: basename(entry.path) })))
    if (problems.length) throw new Error(`固定变体离线制品校验失败：${problems.join('、')}`)
  } else if (files.length) throw new Error('固定变体离线制品目录缺失')
  return objects
}

function verifyWorkspaceArtifactStore(directory: string, count: number, expected: Map<string, FileEntry>) {
  const store = lstatSync(directory, { throwIfNoEntry: false })
  if (count !== expected.size || (store && !store.isDirectory())
    || (!store && expected.size)) throw new Error('安装介质业务制品离线目录与文件清单不符')
  if (!store) return
  const problems = verifyEntries(directory, [...expected.values()])
  if (problems.length) throw new Error(`业务制品离线目录校验失败：${problems.join('、')}`)
}

/** 安装前同时核验同一 Git 快照锁、介质文件清单和实体字节。 */
export function inspectWorkspaceBusinessArtifacts(root: string, manifest: Manifest): VerifiedWorkspaceArtifacts {
  const result: VerifiedWorkspaceArtifacts = { metadata: [], artifacts: [], variantObjects: new Map() }
  const media = dataPath(root, businessArtifactMediaDirectory)
  const mediaFiles = manifest.files.filter(entry => entry.path.startsWith(businessArtifactMediaDirectory + '/'))
  const variantFiles = manifest.files.filter(entry => entry.path.startsWith(variantMediaDirectory + '/'))
  if (!manifest.workspace?.repositories.some(repository => repository.name === 'business')) {
    if (mediaFiles.length || variantFiles.length || lstatSync(media, { throwIfNoEntry: false })) throw new Error('业务制品离线目录缺少对应的业务 Git 快照')
    return result
  }
  const business = dataPath(root, bundlePaths.business)
  const manifestFiles = new Map(manifest.files.map(entry => [entry.path, entry]))
  const prefix = bundlePaths.business + '/'
  const declared = manifest.files.map(file => file.path).filter(path => path.startsWith(prefix))
    .map(path => path.slice(prefix.length))
    .filter(path => /^agents\/[^/]+\//.test(path) && artifactDeclarations.includes(path.split('/').slice(2).join('/')))
  const expected = new Map<string, FileEntry>()
  for (const { candidate, artifacts, metadata } of workspaceLocks(business, declared)) {
    for (const [path, file] of metadata) {
      verifyIndexedFile(manifestFiles, `${prefix}${candidate}/${path}`, file.sha256)
      result.metadata.push({ path: `${candidate}/${path}`, sha256: file.sha256 })
    }
    for (const lock of artifacts) {
      const { artifact, offlineEntry } = inspectWorkspaceArtifact(root, manifestFiles, `${candidate}/${lock.path}`, lock)
      if (offlineEntry) expected.set(offlineEntry.path, { ...offlineEntry, path: basename(offlineEntry.path) })
      result.artifacts.push(artifact)
    }
  }
  verifyWorkspaceArtifactStore(media, mediaFiles.length, expected)
  result.variantObjects = verifyFrozenVariantObjects(root, variantFiles)
  return result
}

export function restoreWorkspaceBusinessArtifacts(business: string, dataRoot: string, verified: VerifiedWorkspaceArtifacts): void {
  for (const { path, sha256 } of verified.metadata) {
    if (sha256File(dataPath(business, path)) !== sha256) throw new Error(`安装期间业务制品锁摘要变化：${path}`)
  }
  const stored = new Map(verified.artifacts.map(item => [item.lock.sha256, item.source]))
  const remaining = new Set(verified.variantObjects.keys())
  const variantObjects = [...variantArtifacts(business, business, dataRoot).values()].map(lock => {
    const source = stored.get(lock.sha256) ?? verified.variantObjects.get(lock.sha256)
    if (!source || !inspectBusinessArtifact(source, lock)) throw new Error(`离线介质缺少固定变体制品：${lock.path}（${lock.sha256}）`)
    remaining.delete(lock.sha256)
    return { source, lock }
  })
  if (remaining.size) throw new Error('离线介质含未登记变体的制品')
  if (verified.artifacts.length || variantObjects.length) withPublicationScratch(dataRoot, staging => {
    for (const { path, source, lock } of verified.artifacts) {
      const object = businessArtifactObject(dataRoot, lock)
      copyBusinessArtifact(lock, source, object, 0o400, staging, dataRoot)
      copyBusinessArtifact(lock, object, dataPath(business, path), 0o644, staging, dataRoot)
    }
    for (const { source, lock } of variantObjects) {
      copyBusinessArtifact(lock, source, businessArtifactObject(dataRoot, lock), 0o400, staging, dataRoot)
    }
  })
}
