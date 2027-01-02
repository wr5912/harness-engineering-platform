import type { ComponentType, InputHTMLAttributes, ReactNode } from 'react'
import type { McpConfigurationView } from '../../contracts/configuration-shape.ts'
import type { ContractStatus } from '../../contracts/contract-catalog.ts'
import type { Schema } from '../../contracts/parameter-schema.ts'
import type { McpGroup } from '../client-configuration.ts'
import type { OpenApiDiscovery } from '../openapi-client.ts'

export type ManagerButton = (label: string, action: () => void | Promise<void>, disabled?: boolean) => ReactNode

export type Capability = {
  name: string; toolName?: string; title?: string; description?: string; inputSchema?: Schema; unavailable?: boolean
  originLabel?: string; groupToolName?: string; groupPublicNames?: Record<string, string>; uri?: string; uriTemplate?: string
  httpOperation?: { method: string; path: string; urlTemplate?: string }
}
export type Resource = Capability & { uri: string }
export type ResourceTemplate = Capability & { uriTemplate: string }
export type ManagerServer = {
  id: string; serverName?: string; description?: string; enabled?: boolean; specUrl?: string; url?: string; managementUrl?: string
  insecureSkipVerify?: boolean; authType?: string; apiKey?: string; authHeader?: string; loginUrl?: string
  loginUsername?: string; loginPassword?: string; loginTokenPath?: string; headers?: { name: string; value: string }[]
  platformComposition?: boolean; platformSource?: { kind?: string }; tools?: { mode: 'all' | 'selected'; names: string[] }
  publishedTools?: Capability[]; builtinTools?: Capability[]
}
export type ConfigurationValue = Omit<McpConfigurationView['value'], 'servers' | 'groups'> & { servers: ManagerServer[]; groups: McpGroup[] }
export type Draft = ConfigurationValue & { revision: string }
export type ConfigurationState = {
  status: string; revision: string; value: ConfigurationValue; writable?: boolean; publicUrl?: string
  contractImpacts?: Record<string, ReactNode[]>
  contractStatuses?: Record<string, ContractStatus>
}
export type ConfigurationOperation =
  | { op: 'set'; path: ['servers']; value: ManagerServer[] }
  | { op: 'set'; path: ['groups']; value: McpGroup[] }
  | { op: 'set'; path: ['sharedToken']; value: string }
  | { op: 'deleteGroup'; path: ['groups', string] }
type Response<T> = { ok: true; value: T } | { ok: false; error: { message: string } }
export type SelectOption = { value: string; label: string; detail?: string; description?: string; group?: string; disabled?: boolean }
export type SelectProps = { value: string; options: readonly SelectOption[]; groups?: readonly string[]; label: string; placeholder?: string;
  onChange(value: string): void; disabled?: boolean; descriptionLines?: number; popupMinWidth?: number }
export type ManagerProps = {
  view?: string; active?: boolean; connectionTestTarget?: HTMLElement | null; onValidationError?(): void
  publishedService?: ManagerServer | null; isVisibleMcpId?(id?: string): boolean; selectedServerId?: string; selectedGroupId?: string
  onSelectGroupId?(id: string): void; onSelectServerId?(id?: string): void; onOpenView?(view: string, serverId?: string, groupId?: string): void
  toolbarTarget?: HTMLElement | null; renderToolbar?(control: ReactNode, container: HTMLElement): ReactNode
  PasswordInput?: ComponentType<InputHTMLAttributes<HTMLInputElement>>; SearchSelect?: ComponentType<SelectProps>
  form?: { state?: ConfigurationState; acceptContract?(id: string, digest: string): Promise<Response<unknown>> }
  write(operations: ConfigurationOperation[], revision: string): Promise<Response<unknown>>
}
export type Discovery = {
  error?: string; tools?: Capability[]; toolsUnavailable?: boolean; toolsError?: string; openapiDiscovery?: OpenApiDiscovery
  resources?: { unavailable?: boolean; resources?: Resource[]; error?: string }
  resourceTemplates?: { unavailable?: boolean; resourceTemplates?: ResourceTemplate[]; error?: string }
}
export type DiscoveryRecord = { targetKey?: string; groupId?: string; serverId?: string; data: Discovery }
export type ServiceCheck = { revision: string; pending?: boolean; failed?: boolean; at?: string; reason?: string; partial?: boolean; empty?: boolean
  tools?: number; resources?: number; templates?: number; openapiDiscovery?: OpenApiDiscovery; kind?: 'platform' | 'openapi' | 'mcp' }
export type Batch = { running: boolean; total: number; completed: number; succeeded: number; failed: number; partial: number; skipped: number; cancelled?: boolean }
export type DebugKind = 'tools' | 'resources' | 'templates'
export type DebugPhase = 'running' | 'received' | 'tool-error' | 'failed' | 'unknown'
export type ResultContent = { uri?: string; text?: string; type?: string; mimeType?: string }
export type DebugResult = { content?: ResultContent[]; contents?: ResultContent[]; structuredContent?: unknown; isError?: boolean }
export type ResultBasis = { targetKey: string; signature: string; object: string; capability?: string; at: string; phase: DebugPhase; message: string }
export type DiagnosticReceipt = { result: DebugResult | null; basis: ResultBasis }
export type DiagnosticInputs = { toolName: string; argumentsText: string; uriText: string; templateUri: string; templateArguments: string;
  debugType: DebugKind; result: DebugResult | null; resultBasis: ResultBasis | null }
export type LegacySource = { id: string | number; name: string; status?: string; enabled?: boolean }
export type LegacySources = LegacySource[] | { items?: LegacySource[]; data?: LegacySource[] }
export type ReviewedTemplate = { saved: string } & (
  { state: 'unchecked' | 'ambiguous' | 'unavailable'; item?: never; added?: never; removed?: never }
  | { state: 'unchanged' | 'compatible' | 'changed'; item: ResourceTemplate; added: { name: string; required: boolean }[]; removed: string[] }
)
export type TemplateReview = { scope: string; groupId: string; pending: boolean; results: { serverId: string; error?: string; rows?: ReviewedTemplate[] }[] }
export type TemplateChange = { revision: string; groupId: string; serverId: string; saved: string; current: string; index: number; alreadySelected: boolean; schema: string }
export type SelectionField = 'names' | 'resourceUris' | 'resourceTemplates'
export type CapabilityKey = 'name' | 'uri' | 'uriTemplate'
export const selectionFields = ['names', 'resourceUris', 'resourceTemplates'] as const
