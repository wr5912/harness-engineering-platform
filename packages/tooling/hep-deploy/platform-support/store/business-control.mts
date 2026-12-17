import { createBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { withBusinessAuthoritySnapshot, persistBusinessRestriction as storeBusinessRestriction, persistBusinessSessions as storeBusinessSessions }
  from '@harness-engineering-platform/hep-persistence-postgres/business-authority-store'

export { activateBusinessControl, importBusinessControl, planBusinessControlImport, planBusinessControlPostgresImport,
  reconcileBusinessAuthority } from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
export type { BusinessAuthoritySnapshot } from '@harness-engineering-platform/hep-business-control/authority-projection'
export { useBusinessAuthority, useExternalBusinessAuthority } from '@harness-engineering-platform/hep-persistence-postgres/business-authority-scope'
export { backfillExternalBusinessControl } from '@harness-engineering-platform/hep-persistence-postgres/external-backfill'

export const { loadBusinessAuthority, refreshBusinessProjection, persistBusinessRestriction, persistBusinessSessions } = createBusinessAuthorityStore({
  withBusinessAuthoritySnapshot,
  persistBusinessRestriction: storeBusinessRestriction,
  persistBusinessSessions: storeBusinessSessions,
})
