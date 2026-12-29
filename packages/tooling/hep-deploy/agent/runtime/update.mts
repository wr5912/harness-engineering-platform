import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, parseEnv } from 'node:util'
import { contract, ensureDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { readDshSourceLock, type DshSourceLock } from '../../../../host/hep-context/contracts/source-lock.ts'
import { assertCandidateFile } from '../../../../host/hep-assets/contracts/candidate-path.ts'
import { expectedImage, findAvailableImage, verifySharedRuntimeImage } from '../../image.mts'
import { collectEntries, sha256File, writeChecksums } from '../../manifest.mts'
import { run } from '../../fsutil.mts'
import type { AgentPackageManifest } from '../types.mts'
import { writeRuntimeEntrypoint } from './compact.mts'
import { standaloneSdkAdapterPath } from '../../../../runtime/hep-business-runtime/adapter/standalone-sdk-adapter.mts'
import updateProtocol from '../../../../runtime/hep-business-runtime/adapter/standalone/runtime-update-protocol.json' with { type: 'json' }

import { stageStandalone } from '../../../../runtime/hep-business-runtime/adapter/stage-standalone.mts'
import { requireNativeStandaloneManifest, standaloneRuntimeAdapterDigest, standaloneRuntimeAdapterPath } from '../../../../runtime/hep-business-runtime/adapter/standalone-runtime-adapter.mts'
import { assertRuntimeReplacementSettled, beginRuntimeReplacement, finishRuntimeReplacement, publishRuntimeReplacement, recoverInterruptedStandaloneRuntime,
  restorePendingRuntimeReplacement, standaloneRuntimeProgram, startRuntimeReplacement,
  withStandalonePackageLocks } from '../../../../runtime/hep-business-runtime/adapter/standalone/runtime-replacement.mts'

interface RuntimeImageUpdate { tag: string; id: string; fingerprint?: string }

function assertRuntimeUpdateSource(programRoot: string) {
  const path = 'packages/runtime/hep-business-runtime/adapter/standalone/runtime-update-protocol.json'
  const error = '所选程序来源不支持当前独立运行器的更新恢复，请使用同代程序'
  let declared: unknown
  try { declared = JSON.parse(readFileSync(join(programRoot, path), 'utf8')) }
  catch (cause) { throw new Error(error, { cause }) }
  if (!isDeepStrictEqual(declared, updateProtocol)) throw new Error(error)
}

function assertBuiltRuntimeProtocol(prepared: string, lockedSource: DshSourceLock) {
  const root = mkdtempSync(join(prepared, '.recovery-probe-'))
  const identity = { kind: 'standalone-agent', schemaVersion: 3,
    source: { agentId: 'zz-test-runtime-recovery', profile: 'web', harnessSha256: '0'.repeat(64) } }
  const original = JSON.stringify(identity)
  const manifest = join(root, 'manifest.json')
  const adapter = join(root, standaloneRuntimeAdapterPath)
  try {
    for (const directory of contract.standaloneRequired) mkdirSync(join(root, directory), { recursive: true })
    mkdirSync(adapter, { recursive: true })
    const previousAdapter = statSync(adapter).ino
    writeFileSync(join(root, 'harness/harness.yaml'), "schema_version: '3.0'\n")
    writeFileSync(join(root, standaloneRuntimeProgram), 'export {}\n')
    writeFileSync(manifest, original)
    const staged = mkdtempSync(join(ensureDirectory(root, 'state/.tmp/work', 'standalone'), 'operation-agent-runtime-'))
    beginRuntimeReplacement(root, staged, [standaloneRuntimeProgram, standaloneRuntimeAdapterPath, 'manifest.json'])
    startRuntimeReplacement(root)
    writeFileSync(manifest, JSON.stringify({ ...identity, interrupted: true }))
    const runner = join(prepared, standaloneRuntimeProgram)
    const result = spawnSync(process.execPath, [runner, '--standalone-root', root, 'ps'],
      { timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
    if (result.error) throw result.error
    assertRuntimeReplacementSettled(root)
    if (result.status !== 1 || readFileSync(manifest, 'utf8') !== original) throw new Error('中断后的独立包清单未恢复')
    if (statSync(adapter).ino !== previousAdapter) throw new Error('中断后原运行适配目录未保留')
    const embedded = JSON.parse(run(process.execPath, [runner, '--standalone-runtime-identity'], { timeout: 10_000 }))
    if (!isDeepStrictEqual(embedded.protocol, updateProtocol)) throw new Error('待安装运行器的恢复协议不匹配')
    if (!isDeepStrictEqual(embedded.sourceLock, lockedSource)) throw new Error('待安装运行器中的 DSH 来源锁已变化')
  } catch (cause) {
    throw new Error('待安装的独立运行入口未通过当前更新恢复验证：' + (cause as Error).message, { cause })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

export function withAgentPackageUpdate<T>(root: string, action: (current: AgentPackageManifest) => T): T {
  readCurrentAgentPackage(root)
  return withStandalonePackageLocks(root, () => {
    restorePendingRuntimeReplacement(root)
    return action(readAgentPackageManifest(root))
  })
}

export function readCurrentAgentPackage(root: string): AgentPackageManifest {
  recoverInterruptedStandaloneRuntime(root)
  return readAgentPackageManifest(root)
}

function readAgentPackageManifest(root: string): AgentPackageManifest {
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as AgentPackageManifest
  requireNativeStandaloneManifest(manifest)
  if (!Array.isArray(manifest.source.files)) throw new Error('原生独立包缺少已登记的 Harness 资产清单')
  return manifest
}

/** 已有预览沿用冻结资产，只刷新运行制品。 */
export function refreshAgentPreview(root: string, programRoot: string, preview: { agentId: string; experimentId: string; candidateSha256: string; arch: string }) {
  assertRuntimeUpdateSource(programRoot)
  return withAgentPackageUpdate(root, manifest => {
    if (manifest.source.agentId !== preview.agentId || manifest.source.experimentId !== preview.experimentId) {
      throw new Error('预览目录不属于所选智能体来源')
    }
    if (manifest.source.candidateSha256 !== preview.candidateSha256 || manifest.package.arch !== preview.arch) {
      console.error('提醒：预览目录的资产摘要或架构记录不同；继续刷新当前目录运行器')
    }
    return replaceInstalledRuntime(root, programRoot, manifest)
  })
}

export function rollbackAgentUpdate(root: string, backup: string | undefined, installed: string[], replaced: string[]) {
  for (const name of installed.toReversed()) rmSync(join(root, name), { recursive: true, force: true })
  if (!backup) return
  for (const name of replaced.toReversed()) renameSync(join(backup, name), join(root, name))
  rmSync(backup, { recursive: true, force: true })
}

function verifyRetainedRuntimeArchive(root: string, manifest: AgentPackageManifest) {
  const archive = manifest.image.archive
  const expected = manifest.image.archiveSha256
  if (expected === undefined && manifest.package.mode !== 'offline') return
  const error = '独立包的 Runtime 原始归档缺失或摘要不符，请从原介质恢复'
  if (archive !== 'images/dsh-runtime.tar' || !expected) throw new Error(error)
  let file: string
  try { file = assertCandidateFile(root, archive) }
  catch (cause) { throw new Error(error, { cause }) }
  if (sha256File(file) !== expected) throw new Error(error)
}

function replaceInstalledRuntime(root: string, programRoot: string, manifest: AgentPackageManifest, image?: RuntimeImageUpdate) {
  if (image && (image.id !== manifest.image.id || image.fingerprint !== manifest.image.fingerprint)) {
    throw new Error('更新运行入口须保留已安装实例登记的平台标准 Runtime 镜像')
  }
  const lockedSource = readDshSourceLock(programRoot, { requireIdentity: true })
  if (expectedImage(programRoot, manifest.package.arch, undefined, JSON.stringify(lockedSource)).fingerprint !== manifest.image.fingerprint) {
    throw new Error('所选程序来源与独立包登记的标准 Runtime 构建指纹不符，请使用匹配的程序')
  }
  verifyRetainedRuntimeArchive(root, manifest)
  const temporary = ensureDirectory(root, 'state/.tmp/work', 'standalone')
  const prepared = mkdtempSync(join(temporary, 'operation-agent-runtime-'))
  const paths = ['dsh-dev', 'runtime/runtime-environment.mts', 'runtime/node/bin/node', 'config/README.md']
  try {
    const sdkAdapter = writeRuntimeEntrypoint(prepared, programRoot, manifest.package.arch, manifest.source?.profile)
    if (sdkAdapter) paths.push(standaloneSdkAdapterPath)
    if (image || manifest.runtimeAdapterSha256) {
      const adapter = join(prepared, standaloneRuntimeAdapterPath)
      stageStandalone(adapter, programRoot)
      manifest.runtimeAdapterSha256 = standaloneRuntimeAdapterDigest(adapter)
      paths.push(standaloneRuntimeAdapterPath)
    }
    mkdirSync(join(prepared, 'config'))
    copyFileSync(join(programRoot, 'packages/tooling/hep-deploy/agent/runtime/config.README.md'), join(prepared, 'config/README.md'))
    assertBuiltRuntimeProtocol(prepared, lockedSource)
    const backup = beginRuntimeReplacement(root, prepared, [standaloneRuntimeProgram, ...paths, 'manifest.json', 'SHA256SUMS'])
    publishRuntimeReplacement(root, prepared, standaloneRuntimeProgram)
    startRuntimeReplacement(root)
    for (const name of paths) publishRuntimeReplacement(root, prepared, name, backup)
    manifest.files = collectEntries(root, ['state', '.env', 'manifest.json', 'SHA256SUMS', 'project-workspace', 'harness'])
    manifest.files.push(...manifest.source.files.map(file => ({ path: 'harness/' + file.sourcePath,
      type: 'file' as const, sha256: file.sha256, mode: file.mode })))
    manifest.files.sort((a, b) => a.path.localeCompare(b.path))
    if (sdkAdapter) manifest.sdkAdapter = sdkAdapter
    writeFileSync(join(prepared, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    writeChecksums(prepared, manifest.files)
    for (const name of ['manifest.json', 'SHA256SUMS']) publishRuntimeReplacement(root, prepared, name)
    finishRuntimeReplacement(root)
    return { backup, restartRequired: true }
  } catch (error) {
    restorePendingRuntimeReplacement(root)
    throw error
  } finally { rmSync(prepared, { recursive: true, force: true }) }
}

function resolveInstalledImage(manifest: AgentPackageManifest): RuntimeImageUpdate {
  const image = findAvailableImage(manifest.image)
  if (!image) throw new Error('当前主机缺少该独立包登记的平台标准 Runtime 镜像，请先导入原始归档')
  const problems = verifySharedRuntimeImage(image, { ...manifest.image, arch: manifest.package.arch })
  if (problems.length) throw new Error('当前镜像与独立包登记的标准 Runtime 不符：' + problems.join('；'))
  return { tag: image.repoTags?.[0] ?? image.id, id: image.id,
    fingerprint: image.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'] }
}

export function updateAgentRuntime(root: string, programRoot: string, image?: RuntimeImageUpdate) {
  assertRuntimeUpdateSource(programRoot)
  return withAgentPackageUpdate(root, manifest => {
    const selected = image ?? resolveInstalledImage(manifest)
    const environment = parseEnv(readFileSync(join(root, 'config/deployment.env'), 'utf8'))
    const harnessRoot = realpathSync(resolve(root, environment.AGENT_HARNESS_ROOT || 'harness'))
    const updated = replaceInstalledRuntime(root, programRoot, manifest, selected)
    return { runtimeUpdated: root, harnessRoot, image: selected.tag, ...updated }
  })
}
