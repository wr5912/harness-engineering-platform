import { invalidateBusinessAuthorityProjection, readBusinessAuthorityProjection } from '@harness-engineering-platform/hep-business-control/authority-projection'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import type { InstancePayload } from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
import { activateInstanceDatabase, importInstances, reconcileInstanceRegistrations, type InstanceCutover }
  from '@harness-engineering-platform/hep-persistence-postgres/instance-cutover'
import { planInstanceImport } from '@harness-engineering-platform/hep-persistence-postgres/instance-import-source'
import { confirmInstanceLifecycle, deleteInstanceRegistration, recordEvaluationAssetLoad, refreshInstanceGatewayProjection, replaceSdkInstance, saveInstance,
  type InstanceLifecycleStatus, type InstanceProjections } from '@harness-engineering-platform/hep-persistence-postgres/instance-mutations'
import { gatewayProjectionPath, readGatewayProjection } from './route-projection.ts'
import { invalidateGatewayProjection, projectedRegistration, writeGatewayProjection } from './route-projection-write.ts'

const routes = {
  project: projectedRegistration,
  invalidate: invalidateGatewayProjection,
  publish: writeGatewayProjection,
  read: readGatewayProjection,
  path: gatewayProjectionPath,
}

export function createPostgresRegistry(programRoot: string) {
  const projections: InstanceProjections = {
    routes,
    businessAuthority: {
      available: root => Boolean(readBusinessAuthorityProjection(root)),
      invalidate: invalidateBusinessAuthorityProjection,
      refresh: async (root, urlFile) => (await loadBusinessAuthorityStore(programRoot)).refreshBusinessProjection(root, urlFile),
    },
  }
  return {
    planInstanceImport,
    importInstances,
    activateInstanceDatabase: (dataRoot: string, urlFile: string, digest: string, cutover?: InstanceCutover) =>
      activateInstanceDatabase(dataRoot, urlFile, digest, routes.publish, cutover),
    reconcileInstanceRegistrations: (dataRoot: string, urlFile: string) => reconcileInstanceRegistrations(dataRoot, urlFile, routes),
    refreshInstanceGatewayProjection: (dataRoot: string, urlFile: string) => refreshInstanceGatewayProjection(dataRoot, urlFile, routes),
    createInstance: (dataRoot: string, urlFile: string, payload: InstancePayload) =>
      saveInstance(dataRoot, urlFile, payload, projections, undefined, { insertOnly: true }),
    saveInstance: (dataRoot: string, urlFile: string, payload: InstancePayload, expectedGeneration?: string) =>
      saveInstance(dataRoot, urlFile, payload, projections, expectedGeneration),
    replaceSdkInstance,
    recordEvaluationAssetLoad,
    confirmInstanceLifecycle: (dataRoot: string, urlFile: string, name: string, status: InstanceLifecycleStatus, generation?: string) =>
      confirmInstanceLifecycle(dataRoot, urlFile, name, status, projections, generation),
    deleteInstanceRegistration: (dataRoot: string, urlFile: string, name: string, options?: { alreadyCommitted?: boolean }) =>
      deleteInstanceRegistration(dataRoot, urlFile, name, projections, options),
  }
}
