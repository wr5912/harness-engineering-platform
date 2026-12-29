import { writeCompactRuntime } from './compact.mts'
export { refreshAgentPreview } from './update.mts'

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

export const writeRuntimeBundle = writeCompactRuntime
