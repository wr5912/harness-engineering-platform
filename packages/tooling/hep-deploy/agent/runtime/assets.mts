import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { collectEntries, writeChecksums } from '../../manifest.mts'
import { assertCandidateFile } from '../../../../host/hep-assets/contracts/candidate-path.ts'
import { authoredHarnessFiles } from '../../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { openConfigLock, tryConfigLock } from '../../../../host/hep-context/contracts/config-lock.ts'
import { ensureDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { copyNativeHarness, harnessDigest, standaloneManifestPaths } from '../layout.mts'
import { assertAgentSnapshotSource } from '../snapshot.mts'
import { runtimeDependencies } from '../dependencies.mts'
import type { AgentPackageManifest, AgentSourceSnapshot } from '../types.mts'
import { withAgentPackageUpdate } from './update.mts'

/** 同一运行版本的资产修复保留现场连接、依赖、镜像和 HOME；冲突不覆盖，应用失败恢复。 */
export function refreshAgentAssets(root: string, programRoot: string, snapshot: AgentSourceSnapshot, arch: string, imageTag: string) {
  return withAgentPackageUpdate(root, manifest => refreshLockedAgentAssets(root, programRoot, snapshot, arch, imageTag, manifest))
}

function refreshLockedAgentAssets(root: string, programRoot: string, snapshot: AgentSourceSnapshot, arch: string, imageTag: string,
  manifest: AgentPackageManifest) {
  if (manifest.source.agentId !== snapshot.agentId
    || manifest.source.experimentId !== snapshot.experimentId || manifest.package.arch !== arch
    || manifest.image.tag !== imageTag || (snapshot.source.profile ?? 'web') !== manifest.source.profile
    || manifest.source.profile === 'sdk') throw new Error('资产更新仅支持同一智能体、版本、架构和标准镜像的 Web 安装')
  if (manifest.source.paths.home === 'harness/dsh-home') {
    const lock = openConfigLock(join(root, 'state/instance.lock'))
    try {
      if (!tryConfigLock(lock)) throw new Error('当前实例正在执行运维操作')
      return refreshNativeHarness(root, programRoot, snapshot, manifest)
    } finally { closeSync(lock) }
  }
  return refreshNativeHarness(root, programRoot, snapshot, manifest)
}

function verifyNewAssetPath(root: string, path: string, previous: Set<string>) {
  let current = root
  for (const component of dirname(path).split('/')) {
    current = join(current, component)
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (info && !info.isDirectory()) throw new Error(`安装 Harness 有现场修改或冲突：${path}`)
  }
  if (!previous.has(path) && lstatSync(join(root, path), { throwIfNoEntry: false })) {
    throw new Error(`安装 Harness 有现场修改或冲突：${path}`)
  }
}

function installedAssets(root: string, programRoot: string, snapshot: AgentSourceSnapshot, manifest: AgentPackageManifest) {
  const layout = standaloneManifestPaths(snapshot.source)
  if (Object.keys({ ...layout, ...manifest.source.paths }).some(key => layout[key as keyof typeof layout] !== manifest.source.paths[key as keyof typeof layout])) {
    throw new Error('运行入口变化，请重新导出安装包')
  }
  const configured = parseEnv(readFileSync(join(root, 'config/deployment.env'), 'utf8')).AGENT_HARNESS_ROOT
  if (configured && resolve(root, configured) !== join(root, 'harness')) throw new Error('当前使用外部 Harness，请直接维护该目录；未覆盖外部资产')
  const nativeHome = layout.home === 'harness/dsh-home'
  const harnessRoot = join(root, 'harness')
  const authored = nativeHome ? manifest.source.files : []
  if (harnessDigest(harnessRoot, authored) !== manifest.source.harnessSha256) throw new Error('安装 Harness 有现场修改或冲突，未覆盖')
  if ((manifest.knowledge as any)?.local) throw new Error('包含收集的本地知识，请重新导出以同步知识索引')
  if (runtimeDependencies({ programRoot } as any, snapshot).some(item => !item.ready)) throw new Error('标准镜像缺少新资产的依赖，请更新镜像后重新导出')
  const files = nativeHome ? (authored.length ? authored : authoredHarnessFiles(harnessRoot)) : undefined
  return { harnessRoot, files }
}

function sameAuthoredPaths(snapshot: AgentSourceSnapshot, files?: { sourcePath: string }[]) {
  if (!files) return true
  const expected = new Set(snapshot.files.map(file => file.sourcePath))
  return files.length === expected.size && files.every(file => expected.has(file.sourcePath))
}

function prepareHarnessReplacement(root: string, harnessRoot: string, prepared: string, snapshot: AgentSourceSnapshot,
  manifest: AgentPackageManifest, existingFiles?: { sourcePath: string }[]) {
  const stagedHarness = join(prepared, 'harness')
  copyNativeHarness(snapshot, prepared)
  const files = existingFiles ? authoredHarnessFiles(stagedHarness) : undefined
  const previous = existingFiles ? new Set(existingFiles.map(file => {
    assertCandidateFile(harnessRoot, file.sourcePath)
    return 'harness/' + file.sourcePath
  })) : new Set(['harness'])
  const next = files ? files.map(file => file.path) : ['harness']
  if (files) for (const path of next) verifyNewAssetPath(root, path, previous)
  manifest.source = { ...manifest.source, candidateSha256: snapshot.candidateSha256,
    harnessSha256: harnessDigest(stagedHarness), ...(files ? { files } : {}), commit: snapshot.git.commit, dirty: snapshot.git.dirty }
  if (manifest.files.length) {
    const assets = collectEntries(stagedHarness).map(file => ({ ...file, path: 'harness/' + file.path }))
    manifest.files = [...manifest.files.filter(file => !file.path.startsWith('harness/')), ...assets]
      .sort((a, b) => a.path.localeCompare(b.path))
  }
  assertAgentSnapshotSource(snapshot)
  return { previous, next }
}

function moveAssetFiles(source: string, target: string, files: string[], moved: string[]) {
  for (const name of files) {
    mkdirSync(dirname(join(target, name)), { recursive: true, mode: 0o700 })
    renameSync(join(source, name), join(target, name))
    moved.push(name)
  }
}

function refreshNativeHarness(root: string, programRoot: string, snapshot: AgentSourceSnapshot, manifest: AgentPackageManifest) {
  const { harnessRoot, files: existingFiles } = installedAssets(root, programRoot, snapshot, manifest)
  if (manifest.source.candidateSha256 === snapshot.candidateSha256 && sameAuthoredPaths(snapshot, existingFiles)) {
    return { assetsUpdated: root, changed: 0, restartRequired: false }
  }
  const nativeHome = existingFiles !== undefined
  const backups = nativeHome ? ensureDirectory(root, 'state/asset-updates', 'standalone') : join(root, 'state/asset-updates')
  mkdirSync(backups, { recursive: true, mode: 0o700 })
  const temporary = nativeHome ? ensureDirectory(root, 'state/.tmp/work', 'standalone') : join(root, 'state/.tmp/work')
  mkdirSync(temporary, { recursive: true, mode: 0o700 })
  const prepared = mkdtempSync(join(temporary, 'operation-assets-'))
  let backup: string | undefined
  const metadataPaths = ['manifest.json']
  if (existsSync(join(root, 'SHA256SUMS'))) metadataPaths.push('SHA256SUMS')
  const replaced: string[] = [], installed: string[] = []
  try {
    const { previous, next } = prepareHarnessReplacement(root, harnessRoot, prepared, snapshot, manifest, existingFiles)
    writeFileSync(join(prepared, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    if (metadataPaths.includes('SHA256SUMS')) writeChecksums(prepared, manifest.files)
    backup = mkdtempSync(join(backups, 'update-'))
    moveAssetFiles(root, backup, [...previous, ...metadataPaths], replaced)
    moveAssetFiles(prepared, root, [...next, ...metadataPaths], installed)
  } catch (error) {
    for (const name of installed.reverse()) rmSync(join(root, name), { recursive: true, force: true })
    if (backup) {
      for (const name of replaced.reverse()) renameSync(join(backup, name), join(root, name))
      rmSync(backup, { recursive: true, force: true })
    }
    throw error
  } finally { rmSync(prepared, { recursive: true, force: true }) }
  return { assetsUpdated: root, changed: 1, backup, restartRequired: true }
}
