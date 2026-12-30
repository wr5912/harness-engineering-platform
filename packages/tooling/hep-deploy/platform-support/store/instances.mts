import { fileURLToPath } from 'node:url'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'

export { assertInstanceAuthority, checkInstanceDatabase, listInstances, lockInstanceRoutes, useInstanceDatabase, type InstancePayload }
  from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
export const { reconcileInstanceRegistrations, refreshInstanceGatewayProjection,
  saveInstance, confirmInstanceLifecycle, deleteInstanceRegistration } = createPostgresRegistry(fileURLToPath(new URL('../../../../..', import.meta.url)))
