import { businessPluginDirectory } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { cpSync, existsSync, lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { workspaceLocalRelativePath } from '../../../host/hep-context/contracts/paths.ts'
import { publishStagedDirectory, setRuntimeMountDirectoryMode } from '../../../host/hep-context/contracts/migration-file.ts'
import { businessArtifacts, copyBusinessArtifact, inspectBusinessArtifact } from '@harness-engineering-platform/hep-deploy/agent-artifacts'
import { managedBusinessOutputs } from '@harness-engineering-platform/hep-deploy/business-build'
import { collectEntries, sha256Text, verifyEntries, type FileEntry } from '@harness-engineering-platform/hep-deploy/manifest'
import { dataPath } from '../../../host/hep-assets/contracts/asset-files.ts'

export const managedProjectionExcluded = ['.git', '.local', '.hep', '.tmp', 'node_modules']
export const managedProjectionDirectory = workspaceLocalRelativePath('artifacts', 'business-sources', 'managed-projections')

/** 模型锁缺件与已验证的生成结果共用容器内装载路径。 */
export function managedPayloads(candidate: string, dataRoot: string, sourceRef?: string, sourcePath?: string) {
  const managedPrefix = businessPluginDirectory(candidate) + '/'
  const files = new Map<string, { sha256: string; sourcePath: string }>()
  const assets = businessArtifacts(candidate, dataRoot)
  for (const [relative, artifact] of assets) {
    if (!existsSync(dataPath(candidate, relative))) files.set(relative.slice(managedPrefix.length), artifact)
  }
  for (const [relative, artifact] of managedBusinessOutputs(candidate, dataRoot, sourceRef, sourcePath)) {
    const path = relative.slice(managedPrefix.length)
    if (assets.has(relative)) throw new Error(`业务插件构建输出不能同时是锁定制品：${relative}`)
    files.set(path, artifact)
  }
  return files
}

/** 宿主状态按逻辑路径来核对原始来源，启动时则校验已物化的同一对象。 */
export function managedSourceOverlay(candidate: string, dataRoot: string, managed: string, sourceRef?: string, sourcePath?: string, container = '/opt/dsh-managed') {
  const payloads = managedPayloads(candidate, dataRoot, sourceRef, sourcePath)
  if (!payloads.size) return
  if (managed === join(candidate, businessPluginDirectory(candidate))) return {
    excluded: managedProjectionExcluded,
    files: [...payloads].map(([path, artifact]) => ({ path: container + '/' + path, sha256: artifact.sha256 })),
  }
  for (const [path, artifact] of payloads) {
    const file = dataPath(managed, path)
    if (!inspectBusinessArtifact(file, { path, inline: file, sha256: artifact.sha256 })) throw new Error(`托管业务制品投影缺少文件：${path}`)
  }
}

function assertProjection(path: string, entries: FileEntry[]) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error('托管业务制品投影不是普通目录')
  const problems = verifyEntries(path, entries)
  if (problems.length) throw new Error(`托管业务制品投影校验失败：${problems.join('、')}`)
}

function prepareProjectionMount(path: string, entries: FileEntry[]) {
  const mountDirectories = new Set([path])
  for (const entry of entries) {
    for (let parent = dirname(join(path, entry.path)); !mountDirectories.has(parent); parent = dirname(parent)) {
      mountDirectories.add(parent)
    }
  }
  for (const directory of mountDirectories) setRuntimeMountDirectoryMode(directory)
}

export function prepareManagedMount(candidate: string, dataRoot: string, dryRun = false, sourceRef?: string, sourcePath?: string) {
  const managed = dataPath(candidate, businessPluginDirectory(candidate))
  const payloads = managedPayloads(candidate, dataRoot, sourceRef, sourcePath)
  if (!payloads.size || dryRun) return { managed }
  const entries = collectEntries(managed, managedProjectionExcluded).filter(entry => !payloads.has(entry.path))
  if (entries.some(file => file.type === 'symlink')) throw new Error('托管业务制品投影不支持未固定的符号链接')
  for (const [path, artifact] of payloads) entries.push({ path, type: 'file', mode: 0o644, sha256: artifact.sha256 })
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const digest = sha256Text(JSON.stringify(entries))
  const target = dataPath(dataRoot, `${managedProjectionDirectory}/${digest}`)
  publishStagedDirectory(dataRoot, target, 'managed-projection', temporary => {
    cpSync(managed, temporary, { recursive: true, filter: source => source === managed
      || !managedProjectionExcluded.includes(basename(source)) && !payloads.has(source.slice(managed.length + 1)) })
    for (const [path, artifact] of payloads) {
      const destination = dataPath(temporary, path)
      copyBusinessArtifact({ path, sha256: artifact.sha256, inline: destination }, artifact.sourcePath, destination, 0o644, temporary)
    }
    prepareProjectionMount(temporary, entries)
  }, directory => assertProjection(directory, entries))
  prepareProjectionMount(target, entries)
  return { managed: target }
}
