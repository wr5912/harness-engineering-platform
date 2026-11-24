export const platformModuleEntries = {
  gateway: 'hep-gateway',
  mcp: 'mcp-session-manager',
  business: 'hep-business-control',
  evaluation: 'hep-evaluation',
  assistant: 'hep-assistant-tools',
} as const

export type PlatformModuleId = keyof typeof platformModuleEntries
export const platformModuleLabels: Record<PlatformModuleId, string> = {
  gateway: '统一网关',
  mcp: 'MCP 管理',
  business: '智能体与实例管理',
  evaluation: '评测中心',
  assistant: '助手工具',
}

export type PlatformModuleState = 'ok' | 'degraded' | 'failed' | 'disabled'
export interface ModuleStatus {
  id: string
  label?: string
  state: PlatformModuleState
  reason: string
  since: string
  recover?: string
}
