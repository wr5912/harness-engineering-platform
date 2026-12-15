import { workspaceLocalPath } from '../../paths.mts'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { collectEntries } from '../manifest.mts'
import { agentCandidateDigest, copyAgentSnapshot } from './snapshot.mts'
import { nativeStandalonePaths } from '../../plugin/src/standalone/source.ts'
import type { AgentPackageManifest, AgentSourceSnapshot } from './types.mts'

/** 摘要涵盖完整导出 Harness，包括新增文件、权限和链接。 */
export function harnessDigest(root: string): string {
  return createHash('sha256').update(JSON.stringify(collectEntries(root))).digest('hex')
}

export function standaloneManifestPaths(source: AgentSourceSnapshot['source']): AgentPackageManifest['source']['paths'] {
  if (source.harness_schema_version === '2.0') {
    const native = nativeStandalonePaths(source.profile)
    const project = source.harness_runtime?.project_workspace?.path
    return {
      ...(project ? { workspace: `harness/${project}` } : {}), home: 'harness/dsh',
      managed: `harness/${native.plugins}`, presets: `harness/${native.presets}`,
      profileManifest: `harness/${native.profileManifest}`, profilePatch: `harness/${native.bundlePatch}`,
      preset: `harness/${native.presets}/${source.preset}`,
    }
  }
  return {
    workspace: 'harness/dsh/workspace', presets: 'harness/dsh/presets', managed: 'harness/dsh/managed',
    profilePatch: `harness/dsh/managed/${source.patch}`, preset: `harness/dsh/presets/${source.preset}`,
  }
}

export function copyNativeHarness(snapshot: AgentSourceSnapshot, root: string, signal?: AbortSignal) {
  const files = snapshot.files.map(file => ({ ...file, path: `harness/${file.sourcePath}` }))
  copyAgentSnapshot({ ...snapshot, files }, root, signal)
  const changed = snapshot.files.some((file, index) => file.sha256 !== files[index]!.sha256)
  snapshot.files.forEach((file, index) => { file.sha256 = files[index]!.sha256 })
  if (changed) snapshot.candidateSha256 = agentCandidateDigest(join(root, 'harness'))
}

/** 详细证据留在调用方指定目录或平台本地制品目录；包内 manifest 保持简短。 */
export function writeExportRecord(assetRoot: string, name: string, value: unknown, evidenceDir?: string) {
  const path = join(evidenceDir ?? workspaceLocalPath(assetRoot, 'artifacts/agent-deployments'), `${name}.export.json`)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  return path
}

export function packageCompose(root: string) {
  return join(root, existsSync(join(root, 'config/compose.yaml')) ? 'config/compose.yaml' : 'runtime/compose.yaml')
}
