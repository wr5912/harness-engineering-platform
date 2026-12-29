import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseEnv } from 'node:util'
import { openConfigLock, tryConfigLock } from '../../../../host/hep-context/contracts/config-lock.ts'
import { ensureDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { assertCandidateFile } from '../../../../host/hep-assets/contracts/candidate-path.ts'
import { collectEntries, sha256File, writeChecksums } from '../../manifest.mts'
import type { AgentPackageManifest } from '../types.mts'
import { writeRuntimeEntrypoint } from './compact.mts'
import { standaloneSdkAdapterPath } from '../../../../runtime/hep-business-runtime/adapter/standalone-sdk-adapter.mts'

import { stageStandalone } from '../../../../runtime/hep-business-runtime/adapter/stage-standalone.mts'
import { requireNativeStandaloneManifest, standaloneRuntimeAdapterDigest, standaloneRuntimeAdapterPath } from '../../../../runtime/hep-business-runtime/adapter/standalone-runtime-adapter.mts'

interface RuntimeImageUpdate { tag: string; id: string; fingerprint?: string }

export function withAgentPackageUpdate<T>(root: string, action: (current: AgentPackageManifest) => T): T {
  readCurrentAgentPackage(root)
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const lock = openConfigLock(join(state, 'package-update.lock'))
  try {
    if (!tryConfigLock(lock)) throw new Error('当前独立包正在更新')
    const instance = openConfigLock(join(state, 'instance.lock'))
    try {
      if (!tryConfigLock(instance)) throw new Error('当前实例正在执行运维操作')
      return action(readCurrentAgentPackage(root))
    } finally { closeSync(instance) }
  } finally { closeSync(lock) }
}

export function readCurrentAgentPackage(root: string): AgentPackageManifest {
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as AgentPackageManifest
  requireNativeStandaloneManifest(manifest)
  if (!Array.isArray(manifest.source.files)) throw new Error('原生独立包缺少已登记的 Harness 资产清单')
  return manifest
}

/** 同一安装刷新执行制品，继续绑定登记的标准 Runtime。 */
export function refreshInstalledRuntime(root: string, programRoot: string, manifest: AgentPackageManifest, image?: RuntimeImageUpdate) {
  return withAgentPackageUpdate(root, current => {
    if (!isDeepStrictEqual(current, manifest)) throw new Error('安装清单已变化，请重新核对后更新运行器')
    return replaceInstalledRuntime(root, programRoot, manifest, image)
  })
}

export function rollbackAgentUpdate(root: string, backup: string | undefined, installed: string[], replaced: string[]) {
  for (const name of installed.toReversed()) rmSync(join(root, name), { recursive: true, force: true })
  if (!backup) return
  for (const name of replaced.toReversed()) renameSync(join(backup, name), join(root, name))
  rmSync(backup, { recursive: true, force: true })
}

function prepareDeploymentImage(root: string, prepared: string, image: RuntimeImageUpdate): string {
  const fields = { IMAGE_TAG: image.tag, IMAGE_ID: image.id, IMAGE_FINGERPRINT: image.fingerprint ?? '' }
  const config = 'config/deployment.env'
  const rows = readFileSync(join(root, config), 'utf8').trimEnd().split('\n')
    .filter(line => !/^(IMAGE_TAG|IMAGE_ID|IMAGE_FINGERPRINT)\s*=/.test(line))
  for (const [key, value] of Object.entries(fields)) {
    if (/[\r\n']/.test(value)) throw new Error('镜像身份包含无效字符：' + key)
    rows.push(key + "='" + value + "'")
  }
  writeFileSync(join(prepared, config), rows.join('\n') + '\n', { mode: 0o600 })
  return config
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
  verifyRetainedRuntimeArchive(root, manifest)
  const temporary = ensureDirectory(root, 'state/.tmp/work', 'standalone')
  const backups = ensureDirectory(root, 'state/runtime-updates', 'standalone')
  const prepared = mkdtempSync(join(temporary, 'operation-agent-runtime-'))
  let backup: string | undefined
  const replaced: string[] = []
  const installed: string[] = []
  const paths = ['dsh-dev', 'runtime/dsh-dev.mjs', 'runtime/runtime-environment.mts', 'runtime/node', 'config/README.md']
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
    if (image) {
      paths.push(prepareDeploymentImage(root, prepared, image))
      manifest.image = { ...manifest.image, tag: image.tag, arch: manifest.package.arch }
    }
    backup = mkdtempSync(join(backups, 'update-'))
    for (const name of [...paths, 'manifest.json', 'SHA256SUMS']) {
      if (!existsSync(join(root, name))) continue
      mkdirSync(dirname(join(backup, name)), { recursive: true })
      renameSync(join(root, name), join(backup, name))
      replaced.push(name)
    }
    for (const name of paths) {
      mkdirSync(dirname(join(root, name)), { recursive: true })
      renameSync(join(prepared, name), join(root, name))
      installed.push(name)
    }
    manifest.files = collectEntries(root, ['state', '.env', 'manifest.json', 'SHA256SUMS', 'project-workspace', 'harness'])
    manifest.files.push(...manifest.source.files.map(file => ({ path: 'harness/' + file.sourcePath,
      type: 'file' as const, sha256: file.sha256, mode: file.mode })))
    manifest.files.sort((a, b) => a.path.localeCompare(b.path))
    if (sdkAdapter) manifest.sdkAdapter = sdkAdapter
    installed.push('manifest.json', 'SHA256SUMS')
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    writeChecksums(root, manifest.files)
    return { backup, restartRequired: true }
  } catch (error) {
    rollbackAgentUpdate(root, backup, installed, replaced)
    throw error
  } finally { rmSync(prepared, { recursive: true, force: true }) }
}

export function updateAgentRuntime(root: string, programRoot: string, image: RuntimeImageUpdate) {
  return withAgentPackageUpdate(root, manifest => {
    const environment = parseEnv(readFileSync(join(root, 'config/deployment.env'), 'utf8'))
    const harnessRoot = realpathSync(resolve(root, environment.AGENT_HARNESS_ROOT || 'harness'))
    const updated = replaceInstalledRuntime(root, programRoot, manifest, image)
    return { runtimeUpdated: root, harnessRoot, image: image.tag, ...updated }
  })
}
