declare module 'harness-mcp-client-core' {
  export function assertConnectionReady(server: any): void
  export const name: string
  export const inject: string[]
  export const Config: any
  export type GroupTransportRegistration = (ctx: any, config: any, currentGroup: (id: string) => any) => void
  export function apply(ctx: any, config: any, registerTransport?: GroupTransportRegistration): void
  export function validateConfiguration(value: { servers: any[]; groups: any[]; sharedToken: string }): void
}

declare module 'harness-mcp-group-server' {
  import type { GroupTransportRegistration } from 'harness-mcp-client-core'
  export const registerGroupServer: GroupTransportRegistration
}

declare module 'harness-mcp-platform-gateway' {
  export { name, inject, Config, apply, validateConfiguration, assertConnectionReady } from 'harness-mcp-client-core'
}
declare module 'harness-mcp-manager-client' {
  import type { ComponentType, ReactNode } from 'react'
  export const Manager: ComponentType<{ view: string; active?: boolean; connectionTestTarget?: HTMLElement | null; onValidationError(): void; publishedService: any; isVisibleMcpId?(id?: string): boolean; selectedServerId?: string; selectedGroupId?: string; onSelectGroupId?(id: string): void; onSelectServerId?(id?: string): void; onOpenView?(view: string, serverId?: string, groupId?: string): void; toolbarTarget: HTMLElement | null; renderToolbar?(control: ReactNode, container: HTMLElement): ReactNode; PasswordInput?: ComponentType<any>; SearchSelect?: ComponentType<any>; form: { state: any; acceptContract?(id: string, digest: string): Promise<any> }; write: (ops: any, revision: string) => Promise<any> }>
}
declare module 'harness-mcp-manager-openapi' {
  export function loadOpenApi(server: any): Promise<any>
  export function execute(source: any, operation: any, args: any): Promise<{ response: Response; text: string; uri: string }>
}
