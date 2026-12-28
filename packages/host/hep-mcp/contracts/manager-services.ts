import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { CompositionExtension, CompositionProviderRegistry } from './composition-runtime.ts'
import type { ReadCompositionResult } from './composition-results.ts'
import type { McpConfigurationView } from './configuration-shape.ts'
import type { ContractStatus } from './contract-catalog.ts'

export interface ManagerConfig {
  servers: { get(): any[] }
  groups: { get(): any[] }
  sharedToken?: { get(): string }
  mountServers?: (servers: any[]) => any[]
  dispatch?: (request: any, signal?: AbortSignal, peer?: Parameters<ConnectionRpcHandler>[3]) => Promise<{ status: number; value: any }>
  compositionHandler?: ConnectionRpcHandler
  readBusinessCompositionResult?: ReadCompositionResult
  compositionExtension?: CompositionExtension
  registerCompositionProvider?: CompositionProviderRegistry['register']
  currentGroup?: (id: string, version?: 1 | 2) => { id: string; targetDigest: string; businessTargetDigest?: string; endpointDigest?: string;
    businessComposition?: 'proved' | 'unavailable' } | undefined
  control?: ConnectionRpcHandler
  configuration?: () => McpConfigurationView
  acceptContract?: (serverId: string, digest: string, signal?: AbortSignal) => Promise<ContractStatus>
  saveConfiguration?: (ops: any[], revision: string) => McpConfigurationView | Promise<McpConfigurationView>
}

declare module '@deepseek-ai/cordis' {
  interface Context { platformMcp: ManagerConfig }
}
