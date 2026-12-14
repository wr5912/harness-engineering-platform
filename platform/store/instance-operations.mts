import { instanceOperationRepository as repository } from '../../packages/host/hep-persistence-postgres/contracts/instance-operations.ts'
import { assertInstanceAuthority } from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
import { sql, type UseReadStore } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

export type { InstanceOperationRecord, InstanceOperationRepository, OperationOutcome, StoredInstanceOperation }
  from '../../packages/host/hep-persistence-postgres/contracts/instance-operations.ts'

export function instanceOperationRepository(dataRoot: string, file: string, use: UseReadStore) {
  return repository(dataRoot, file, use, { sql, assertInstanceAuthority })
}
