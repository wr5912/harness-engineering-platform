import { isPermissionAuditEvent, type ControlEvent, type InstanceBinding } from '@harness-engineering-platform/hep-business-control/contract'
import { appendPermissionAuditEvents } from '@harness-engineering-platform/hep-persistence-postgres/business-permission-audit'

export { verifyReplicaPermissionAudit } from '@harness-engineering-platform/hep-persistence-postgres/business-permission-audit'

export async function appendReplicaPermissionAudit(root: string, file: string, binding: InstanceBinding, events: readonly ControlEvent[]) {
  return appendPermissionAuditEvents(root, file, binding, events.filter(isPermissionAuditEvent))
}
