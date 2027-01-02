export { workspaceLocalPath } from '../../hep-context/contracts/paths.ts'
export { writePlatformServiceRecord } from '../../hep-context/contracts/platform-entry.ts'
import { requireInstalledPostgresConfiguration } from '../../hep-context/contracts/environment.ts'
export { programRoot } from '../../hep-context/contracts/workspace.ts'
export { businessAuthorityStore, businessPermissionAuditStore } from './postgres-authority.ts'
export { readBusinessAuthorityProjection, type BusinessAuthoritySnapshot } from './authority-projection.ts'
export { resolveBusinessSecretFile } from './secret-file.ts'

export function postgresControlModes(programRoot: string) {
  const environment = requireInstalledPostgresConfiguration(programRoot)
  return { businessControl: environment.HEP_BUSINESS_CONTROL_PG_ENABLED.value === true,
    instanceRegistry: environment.HEP_INSTANCE_PG_ENABLED.value === true }
}
