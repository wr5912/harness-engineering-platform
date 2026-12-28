import { createHash } from 'node:crypto'
import type { AuthorizationReceipt, BusinessContext, ControlEvent, ControlScope, InstanceBinding, Restriction, RiskFact, SessionBinding } from '../contracts/contract.ts'
import { BusinessControlError } from '@harness-engineering-platform/hep-business-control/runtime-error'

interface StoredResource { subjectId: string; sessionId: string }
export interface State {
  schemaVersion: 1; restrictionVersion: number; instances: Record<string, InstanceBinding>
  sessions: Record<string, SessionBinding>; resources: Record<string, StoredResource>
  riskFacts: Record<string, RiskFact>; localRiskFacts: Record<string, RiskFact>; restrictions: Record<string, Restriction>; events: ControlEvent[]
  pendingPermissionAudit?: string[]
}
export const providerDecision = (source: AuthorizationReceipt['source'] | undefined) => source === 'third-party' || source === 'local-provider'
export const noSignal = () => new AbortController().signal
export const iso = () => new Date().toISOString()
export const error = (code: string, status = 403, message?: string, options?: ErrorOptions): never => {
  const reasons: Record<string, string> = {
    risk_provider_unavailable: '第三方风险评估未配置或未返回有效结果，请核对提供方后重试',
    risk_fact_unavailable: '匹配的第三方评估缺失、未知或已过期，暂不执行需要有效评估的操作',
    risk_restricted: '本次请求仍受人工限制或第三方明确拒绝约束，请核对对应用户、会话、服务与操作范围',
    confirmation_invalid: '本次确认依据已变化、失效或过期，请重新核对目标与参数后确认，未派发本次请求',
    postgres_unavailable: '数据服务不可用，业务控制管理写入暂停',
  }
  throw new BusinessControlError(code, message ?? reasons[code] ?? '当前请求未获业务许可', status, options)
}
export const matches = (scope: ControlScope, context: BusinessContext, serverId?: string): boolean =>
  Object.entries(scope).every(([key, value]) => value === undefined
    || (key === 'subjectId' ? context.subject.id : key === 'serverId' ? serverId : context.scope[key as keyof ControlScope]) === value)
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const future = (value: string) => Number.isFinite(Date.parse(value)) && Date.parse(value) > Date.now()
