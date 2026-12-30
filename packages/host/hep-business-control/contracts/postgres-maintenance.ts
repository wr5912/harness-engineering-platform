import { isDeepStrictEqual } from 'node:util'
import { readBusinessAuthorityReconciliation } from '@harness-engineering-platform/hep-persistence-postgres/business-authority-store'
import { readBusinessAuthorityProjection, type BusinessAuthoritySnapshot } from './authority-projection.ts'

export function reconcileBusinessAuthority(dataRoot: string, urlFile: string) {
  return readBusinessAuthorityReconciliation(dataRoot, urlFile, (snapshot: BusinessAuthoritySnapshot, external) => {
    const issues: string[] = []
    if (!isDeepStrictEqual(snapshot, readBusinessAuthorityProjection(dataRoot))) issues.push('业务控制投影缺失或未反映当前 PostgreSQL 记录')
    if (!external.access_imported) issues.push('当前工作区的外接会话及调用权威尚未启用')
    if (!external.management_imported) issues.push('当前工作区的外接管理权威尚未启用')
    if (!external.audit_imported) issues.push('当前工作区的外接审计权威尚未启用')
    if (external.save_intents.pending) issues.push('外接登记有未结算保存，请在管理页核对原请求')
    if (external.save_intents.conflict) issues.push('外接登记有保存冲突，请先核对现有登记和访问策略')
    return { authority: 'postgres' as const, sessions: snapshot.sessions.length, restrictions: snapshot.restrictions.length, external, issues }
  })
}
