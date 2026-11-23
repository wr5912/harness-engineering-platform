import { useExternalBusinessAuthority } from './business-control.mts'
import { runExternalInvocation, type ExternalMutationRequest } from './external-invocations.mts'
import { readArchivedExternalInvocation, type ExternalInvocationIdentity } from './external-legacy.mts'

export type ExternalSessionCreateRequest = Omit<ExternalMutationRequest, 'operation' | 'messageId'>

export function readImportedExternalInvocation(dataRoot: string, urlFile: string, request: ExternalInvocationIdentity) {
  return useExternalBusinessAuthority(dataRoot, urlFile, (db, workspace) => readArchivedExternalInvocation(db, workspace.id, request))
}

export function runExternalSessionCreate(dataRoot: string, urlFile: string, request: ExternalSessionCreateRequest,
  dispatch: (markDispatched: () => void) => string | Promise<string>) {
  return runExternalInvocation(dataRoot, urlFile, { ...request, operation: 'session:create' }, async ({ markDispatched }) =>
    ({ stage: 'responded', upstreamSessionId: await dispatch(markDispatched) }))
}
