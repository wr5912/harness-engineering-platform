import type { Arch, FileEntry, ImageEntry } from '../manifest.mts'
import type { BusinessArtifact } from './artifact-groups.mts'
import type { StandaloneSdkAdapterRecord } from '../../../runtime/hep-business-runtime/adapter/standalone-sdk-adapter.mts'
import type { PluginReleaseMedia } from '../../../host/hep-context/contracts/plugin-release-media.ts'

export type DeploymentMode = 'online' | 'offline'
export interface AgentSeed {
  modelPatch?: unknown[]
  environment?: Record<string, string>
  defaultModel?: { provider: string; model: string; reasoningEffort?: string }
  mcp?: { servers?: any[]; groups?: any[]; sharedToken?: string }
  compositions?: unknown
  fixedBindings?: unknown
  [key: string]: unknown
}
export interface AgentPackageInput {
  programRoot: string
  assetRoot: string
  agentId: string
  experimentId: string
  arch: Arch
  mode: DeploymentMode
  out?: string
  evidenceDir?: string
  pluginPublicationSnapshot?: string
  resourcesDir?: string
  imageArchive?: string
  expectedImageId?: string
  expectedArchiveSha256?: string
  currentRuntime?: boolean
  expectedCandidateSha256?: string
  knowledgeSources?: Array<{ url: string; path: string }>
  seed?: AgentSeed
}
export interface AgentProgress { stage: string; message: string; current?: number; total?: number }
export interface AgentPackageHooks {
  signal?: AbortSignal
  runtimePreparation?: ReturnType<typeof import('../standard-runtime.mts').runtimePreparation>
  /** 离线模式禁止构建、拉取、下载和隐式联网准备。 */
  offline?: boolean
  onProgress?: (progress: AgentProgress) => void
}
export interface DependencyPackage {
  kind?: 'node' | 'python'
  path: string
  name: string
  dependencies: string[]
  lockSha256?: string
  modulesPath?: string
  sourceFile?: string
  requirements?: string[]
  unresolved?: boolean
  reason?: string
  ready: boolean
  preparedTarget?: { image: string; imageId: string }
  preparedFiles?: FileEntry[]
}
export interface AgentSourceSnapshot {
  agentId: string
  experimentId: string
  candidate: string
  candidateSha256: string
  source: Record<string, any>
  files: Array<{ path: string; sourcePath: string; sha256: string; mode: number }>
  artifacts?: ReadonlyMap<string, BusinessArtifact>
  omitted: string[]
  dependencies: DependencyPackage[]
  git: { commit: string; dirty: boolean }
}
export interface AgentResourceManifest {
  schemaVersion: 1 | 2
  arch: Arch
  createdAt: string
  image: ImageEntry
  docker?: { version?: string; composeVersion?: string; files: FileEntry[] }
  dependencies: Array<{ path: string; lockSha256?: string; files: FileEntry[]; preparedTarget?: DependencyPackage['preparedTarget'] }>
}
export interface AgentPackageManifest {
  schemaVersion: 1 | 2 | 3
  kind: 'standalone-agent'
  package: { name: string; arch: Arch; mode: DeploymentMode; createdAt: string; sensitive: true }
  source: {
    agentId: string; experimentId: string; candidateSha256: string; commit: string; dirty: boolean; profile?: 'web' | 'sdk'
    variantId?: string
    sourcePath?: string
    paths: { workspace?: string; presets: string; managed: string; profilePatch: string; preset: string; home?: string; profileManifest?: string }
    harnessSha256?: string
    files: AgentSourceSnapshot['files']; omitted: string[]
  }
  image: ImageEntry
  sdkAdapter?: StandaloneSdkAdapterRecord
  pluginMedia?: PluginReleaseMedia
  runtimeAdapterSha256?: string
  knowledge: unknown
  extensions?: unknown
  files: FileEntry[]
  sensitivePaths: string[]
}
