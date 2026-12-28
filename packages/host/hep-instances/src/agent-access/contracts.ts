export interface ResourceTool {
  name: string
  scope: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  description?: string
  inputSchema?: Record<string, unknown>
  objectField?: string
}
export interface AccessResource {
  id: string
  audience: string
  endpoint: string
  credentialFile?: string
  tools: ResourceTool[]
}
export interface ResourceGrant {
  instanceId: string
  resourceId: string
  scopes: string[]
  objects?: string[]
  enabled: boolean
  version: number
}
export interface AgentAccessConfiguration {
  schemaVersion: 1
  issuer: string
  resources: AccessResource[]
  grants: ResourceGrant[]
}
export interface RegisteredMachine {
  id: string
  state: string
  bindingDigest?: string
  verification?: { ok: boolean; bindingDigest?: string; observedAt?: string }
}
export interface CredentialMetadata {
  id: string
  clientId: string
  instanceId: string
  status: 'active' | 'revoked'
  createdAt: string
  expiresAt: string
  retireAt?: string
}
export interface AccessEvent {
  requestId: string
  at: string
  instanceId?: string
  credentialId?: string
  resourceId?: string
  operation?: string
  jti?: string
  grantVersion?: number
  stage: 'authenticated' | 'issued' | 'denied' | 'prepared' | 'dispatched' | 'response' | 'unknown' | 'management'
  reason?: string
  httpStatus?: number
}
export interface AgentAccessOptions {
  resolveInstance?: (id: string) => RegisteredMachine | undefined
  now?: () => number
  authorize?: (input: { instanceId: string; resource: AccessResource; tool: ResourceTool; args: Record<string, unknown> }, signal: AbortSignal) => Promise<void | (() => void)>
  fetch?: typeof fetch
}
export class AccessError extends Error {
  code: string
  status: number
  constructor(code: string, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}
