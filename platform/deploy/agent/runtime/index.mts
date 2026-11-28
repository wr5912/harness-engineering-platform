import { writeCompactRuntime } from './compact.mts'
import { readCurrentAgentPackage, refreshInstalledRuntime } from './update.mts'

export interface RuntimeBundleOptions {
  programRoot: string
  imageTag: string
  imageId?: string
  imageFingerprint?: string
  arch: 'amd64' | 'arm64'
  agentId: string
  experimentId: string
  presetId: string
  profilePatch: string
  profile?: 'web' | 'sdk'
  harnessRuntime?: unknown
  harnessRoot?: string
  runtimeEnvironment?: Record<string, string>
}

/** 已有预览沿用冻结资产，只刷新同一版本的运行制品。 */
export function refreshAgentPreview(root: string, programRoot: string, preview: { agentId: string; experimentId: string; candidateSha256: string; arch: string }) {
  const manifest = readCurrentAgentPackage(root)
  if (manifest.source.agentId !== preview.agentId || manifest.source.experimentId !== preview.experimentId) {
    throw new Error('预览目录不属于所选智能体来源')
  }
  if (manifest.source.candidateSha256 !== preview.candidateSha256 || manifest.package.arch !== preview.arch) {
    console.error('提醒：预览目录的资产摘要或架构记录不同；继续刷新当前目录运行器')
  }
  return refreshInstalledRuntime(root, programRoot, manifest)
}

export const writeRuntimeBundle = writeCompactRuntime
