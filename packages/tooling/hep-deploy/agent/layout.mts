import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { agentCandidateDigest, copyAgentSnapshot } from './snapshot.mts'
import type { AgentSourceSnapshot } from './types.mts'

export { harnessDigest } from '@harness-engineering-platform/hep-assets/installed-harness-digest'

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
