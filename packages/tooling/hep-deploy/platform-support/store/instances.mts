import { fileURLToPath } from 'node:url'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'

export { assertInstanceAuthority, checkInstanceDatabase, listInstances, lockInstanceRoutes, useInstanceDatabase, type InstancePayload }
  from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
export { planInstanceImport } from '@harness-engineering-platform/hep-persistence-postgres/instance-import-source'
export { importInstances } from '@harness-engineering-platform/hep-persistence-postgres/instance-cutover'
export { legacyBusinessInstanceBindings } from '@harness-engineering-platform/hep-persistence-postgres/business-control-migration'

export const { activateInstanceDatabase, reconcileInstanceRegistrations, refreshInstanceGatewayProjection,
  saveInstance, confirmInstanceLifecycle, deleteInstanceRegistration } = createPostgresRegistry(fileURLToPath(new URL('../../../../..', import.meta.url)))
