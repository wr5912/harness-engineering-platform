import type { AgentAccessRule, AgentInstanceStatus, ControlEvent, GatewayProviderRegistration, OperationRule, Restriction, RiskFact, SessionTrustFact } from './contract.ts'

export interface BusinessProviderView {
  configured: boolean; endpoint: string; endpointHidden: boolean; timeoutMs?: number; testRunId?: string
  mode: 'test-mock' | 'external-provider' | 'unconfigured' | 'local-provider'
}

export interface BusinessControlConfiguration {
  schemaVersion: 1; enabled: boolean; agents: AgentAccessRule[]
  providers: { authentication: boolean; identityTrust: boolean; riskAssessment: boolean; accessAuthorization: boolean }
  operationCount: number
  authentication: BusinessProviderView; identityTrust: BusinessProviderView; riskAssessment: BusinessProviderView & { requiredKinds: string[] }; accessAuthorization: BusinessProviderView
  providerRegistrations: Array<Omit<GatewayProviderRegistration, 'endpoint'> & { endpoint: string; endpointHidden: boolean }>
  detection: { inputMarkers: string[]; operationMarkers: string[]; reportMarkers: string[] }
  operations: Array<OperationRule & { targetHidden?: boolean }>
}
export interface BusinessControlManagementStatus {
  enabled: boolean; restrictionVersion: number; restrictions: Restriction[]; riskFacts: RiskFact[]
  events: ControlEvent[]
  instances: Array<{ workspaceId: string; agentId: string; instanceId: string; runtimeGeneration: string; sourceDigest: string; providerBindings?: Record<string, string | null>
    pinnedSourceDigest?: string; identityMode: 'development' | 'published'; accessMode?: 'anonymous' | 'authenticated'; synchronization?: { lastSuccessAt?: string; lastAttemptAt: string; lastError?: string }; applied: boolean; acknowledgement?: { restrictionVersion: number; leaseId: string; at: string } }>
  revision: string; configuration: BusinessControlConfiguration
  sessionTrustFacts: SessionTrustFact[]
  agentStatuses: AgentInstanceStatus[]
  coverage: { immediate: true; schedules: false; leaseMs: 2000; acknowledgementDeadlineMs: 2000 }
  change?: { kind: string; currentPermission?: 'allow' | 'deny' | 'unknown'; reason?: string; source?: 'manual-fallback'; businessReplayed: false }
}
