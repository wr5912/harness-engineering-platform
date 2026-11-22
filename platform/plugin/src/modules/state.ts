export const platformModuleEntries = {
  gateway: 'hep-gateway',
  mcp: 'mcp-session-manager',
  business: 'hep-business-control',
  evaluation: 'hep-evaluation',
  assistant: 'hep-assistant-tools',
  securityOperations: 'security-operations-compositions',
} as const

export type PlatformModuleId = keyof typeof platformModuleEntries
export type PlatformModuleState = 'ok' | 'degraded' | 'failed' | 'disabled'
export interface ModuleStatus {
  id: PlatformModuleId
  state: PlatformModuleState
  reason: string
  since: string
  recover?: string
}
