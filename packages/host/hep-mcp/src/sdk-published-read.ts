import type { DispatchSdkPublishedRead, ListSdkPublishedTools, ResolveSdkPublishedRead } from '@harness-engineering-platform/hep-business-control/contract'
import { configuredGroupTarget, snapshot, type McpGroup, type OpenApiBackend } from './client-configuration.ts'
import { dispatchSdkPublishedRead, listSdkPublishedTools, resolveSdkPublishedRead, type GroupTarget } from './group-publication.ts'
import { projectSdkPublishedTool } from './sdk-tool-catalogue.ts'

export { createStandaloneSignedCompositionClient } from './sdk-standalone-signed.ts'

export type ReadGroup = (id: string) => GroupTarget | undefined

export function createSdkPublishedRead(currentGroup: ReadGroup, lifetime: AbortSignal): {
  resolve: ResolveSdkPublishedRead
  dispatch: DispatchSdkPublishedRead
  list: ListSdkPublishedTools
} {
  const active = (signal: AbortSignal) => AbortSignal.any([signal, lifetime])
  return {
    resolve: (selector, signal, scope) => resolveSdkPublishedRead(currentGroup, selector, active(signal), scope),
    dispatch: (publication, signal, recheck, composition) => dispatchSdkPublishedRead(currentGroup, publication, active(signal), recheck, composition),
    list: (groupIds, signal, scope) => listSdkPublishedTools(currentGroup, groupIds, projectSdkPublishedTool, active(signal), scope),
  }
}

export interface SdkPublishedReadConfiguration {
  readConfiguration(): { servers: unknown[]; groups: McpGroup[] }
  platformClient?: unknown
  openapi?: OpenApiBackend
  platformAssertToolContract?(serverId: string, operationId: string): Promise<void>
}

export function createSdkPublishedReadFromConfiguration(configuration: SdkPublishedReadConfiguration, lifetime: AbortSignal) {
  const config = {
    platformClient: configuration.platformClient,
    openapi: configuration.openapi,
    platformAssertToolContract: configuration.platformAssertToolContract,
    readConfiguration: () => ({ ...configuration.readConfiguration(), sharedToken: '' }),
    servers: { get: () => configuration.readConfiguration().servers },
  }
  return createSdkPublishedRead(id => configuredGroupTarget(id, snapshot(config)), lifetime)
}
