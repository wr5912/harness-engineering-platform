export type { McpContractStore } from './mcp-contract-store.ts'

export type ContractError = 'unreachable' | 'auth_failed' | 'protocol_incompatible' | 'spec_drift' | 'tool_error'
export type ContractStage = 'transport' | 'initialize' | 'catalog' | 'specification' | 'tool'
export type ContractToolDefinition = { name: string; description?: string; inputSchema: unknown; outputSchema?: unknown }
export type ContractNativeResources = { resources: any[]; resourceTemplates: any[] }
export type ContractTool = {
  name: string
  route?: string
  fixed: string
  fields?: Record<string, { digest: string; required: boolean }>
  definition?: ContractToolDefinition
  publication?: { tool?: any; resource?: any; template?: any }
}
export type ContractCatalog = { tools: ContractTool[]; protocolVersion?: string; removed?: string[];
  connection?: string; nativeResources?: ContractNativeResources }
export type ContractService = { id: string; kind: 'openapi' | 'mcp'; url: string; authKind: string }
export type ContractObservation =
  { at: string; latencyMs: number } & ({ catalog: ContractCatalog } | { error: ContractError; stage: ContractStage })
export type ContractStatus = { at: string; state: 'ready' | ContractError; drift: string[]; stage?: ContractStage;
  change?: { at: string; action: string; previous: string; current: string; changedTools: string[]; differences: string[] }
  lkgDigest?: string; pendingDigest?: string; protocolVersion?: string }

export interface McpCatalogPolicy {
  compareCatalog(previous: ContractCatalog | undefined, candidate: ContractCatalog): { lkg: ContractCatalog; drift: string[] }
  changes(previous: ContractCatalog, candidate: ContractCatalog): { changedTools: string[]; differences: string[] }
  contractDigest(value: unknown): string
}

export class McpContractConflict extends Error {
  constructor() { super('待确认的 MCP 合同已变化，请重新探测后复核') }
}
