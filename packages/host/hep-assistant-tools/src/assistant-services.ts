import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { NativeSkills } from './business-assets.ts'
import type { ComputeVariants } from '@harness-engineering-platform/hep-compute-variants'
import type { Peer } from './assistant-authority.ts'
import type { BrowserInspector } from './browser.ts'
import type { DocumentReader } from './documents.ts'
import type { PlatformAuditEvent } from '@harness-engineering-platform/hep-context/platform-web'

type MapValue = Record<string, any>
export interface AssistantServices {
  authenticatedUser?: (peer: Peer) => string | undefined
  canReadExistingManagementHistory?: (peer: Peer) => boolean
  recordAudit?: (event: PlatformAuditEvent) => Promise<void>
  computeVariants?: (peer: Parameters<ConnectionRpcHandler>[3], signal: AbortSignal,
    authorizeRecovery: (session: string, writable: boolean) => Promise<void>) => ComputeVariants | undefined
  controller: {
    create(request: any): Promise<any>
    prompt(request: any, signal: AbortSignal): Promise<any>
    resolveAgent(id: any): Promise<any>
    cancel(request: any): any
  }
  record(session: any, type: string, value: any): void | Promise<void>
  projections: SessionProjectionRegistry
  skills: NativeSkills
  running?: (id: string) => boolean
  notify(domains: string[], ids?: string[]): void
  mcp?: (action: string, input: MapValue, signal: AbortSignal, peer: Peer) => Promise<any>
  browser?: BrowserInspector
  attachments?: Pick<AttachmentStore, 'saveImage'>
  readDocument?: DocumentReader
  sessionEvents?(sessionId: string, signal: AbortSignal): Promise<readonly MapValue[]>
  observeSession?(id: string, signal?: AbortSignal): Promise<{ header: any; inheritedEventCount: any; events: readonly any[]; [Symbol.dispose](): void }>
}
