import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { controlIdentityIssuer, isLocalControlProvider, type AccessRequest, type AuthorizationReceipt, type BusinessContext, type BusinessOperation,
  type ControlEvent, type ExternalAccessDecision, type ProviderConfig, type RiskFact, type ToolPolicyEffect } from '../contracts/contract.ts'
import { BusinessControlError } from '@harness-engineering-platform/hep-business-control/runtime-error'
import type { ControlAdapters } from '../contracts/provider-adapter.ts'
import { digest, error, providerDecision } from './runtime-control-helpers.ts'
import type { BusinessControl } from './runtime-control.ts'

interface Confirmation { id: string; subjectId: string; binding: string; version: number; expiresAt: number; confirmed: boolean }
type ExecutionAuthorization = { external: boolean; riskUnavailable: boolean; lastRiskStatus?: RiskFact['status']; grant?: ExternalAccessDecision; configVersion?: string; operationDigest?: string; riskDigest?: string; id?: string; contentDigest?: string; refreshingRisk?: boolean; pendingRiskAuthorization?: boolean; refresh?: () => Promise<void>; operation?: BusinessOperation }
type OperationPolicyDecision = { effect: ToolPolicyEffect; reason: string }
type OperationDecisionState = { execution: ExecutionAuthorization; configVersion: string; operationDigest: string; conditionFact?: RiskFact; receipt?: AuthorizationReceipt;
  confirmed: boolean; confirmationVersion?: number; expiry?: ReturnType<typeof setTimeout> }
type DecisionHooks = {
  operationRule(context: BusinessContext, operation: BusinessOperation, checkRisk?: boolean): void
  effectiveRiskFacts(): RiskFact[]
  authorizationRiskFacts(context: BusinessContext, operation: BusinessOperation): RiskFact[]
  toolPolicyDecision(context: BusinessContext, operation: BusinessOperation, fact?: RiskFact): OperationPolicyDecision
  record(action: string, outcome: ControlEvent['outcome'], context?: BusinessContext, operationId?: string, reason?: string, authorization?: AuthorizationReceipt): void
  accessAuthorization(config: ProviderConfig): ControlAdapters['accessAuthorization']
}

export class RuntimeControlExecution {
  readonly active= new Map<string, { context: BusinessContext; operation: BusinessOperation; controller: AbortController; conditionFact?: RiskFact; policyVersion: string; confirmed: boolean; authorizationSource?: AuthorizationReceipt['source']; authorizationRiskDigest?: string; contentDigest?: string }>()
  readonly executionAuthorization= new AsyncLocalStorage<ExecutionAuthorization>()
  private confirmations = new Map<string, Confirmation>()
  private confirmationHandler?: (context: BusinessContext, operation: BusinessOperation, signal: AbortSignal, reason?: string) => Promise<void>
  private confirmationSynchronizer?: (signal: AbortSignal) => Promise<void>

  private readonly control: BusinessControl
  private readonly hooks: DecisionHooks

  constructor(control: BusinessControl, hooks: DecisionHooks) {
    this.control = control
    this.hooks = hooks
  }

  applyRiskAssessment(fact: RiskFact, contentDigest?: string): void {
    const execution = this.executionAuthorization.getStore(), active = execution?.id ? this.active.get(execution.id) : undefined
    if (execution) { execution.riskUnavailable = false; execution.lastRiskStatus = fact.status; if (contentDigest) execution.contentDigest = contentDigest }
    if (execution && active) { execution.refreshingRisk = true; execution.grant = undefined; execution.pendingRiskAuthorization = true }
    try { this.control.updateRisk(fact) } finally {
      if (execution) execution.refreshingRisk = false
      if (active) { active.contentDigest = execution?.contentDigest; active.authorizationRiskDigest = digest(this.hooks.authorizationRiskFacts(active.context, active.operation)) }
    }
  }

  markRiskUnavailable(): void {
    const execution = this.executionAuthorization.getStore()
    if (!execution) return
    execution.riskUnavailable = true
    if (execution.id && this.active.has(execution.id)) {
      execution.pendingRiskAuthorization = true
      execution.grant = undefined
    }
  }

  cancelRestricted(): void {
    const owner = this.executionAuthorization.getStore()
    for (const value of this.active.values()) {
      if (this.control.isUnrestrictedContext(value.context)) continue
      this.executionAuthorization.run({ external: providerDecision(value.authorizationSource), riskUnavailable: !value.conditionFact, contentDigest: value.contentDigest }, () => {
        try {
          this.control.assert(value.context, value.operation.kind, value.operation.resources, value.operation.args, value.operation); this.hooks.operationRule(value.context, value.operation)
          if (!providerDecision(value.authorizationSource)) {
            const fact = value.conditionFact && (this.hooks.effectiveRiskFacts().find(fact => fact.id === value.conditionFact!.id) ?? value.conditionFact)
            const decision = this.hooks.toolPolicyDecision(value.context, value.operation, fact)
            if (decision.effect === 'deny' || decision.effect === 'confirm' && (!value.confirmed || value.policyVersion !== digest(this.control.config()))) throw new Error('工具权限条件已变化')
          }
          if (value.policyVersion !== digest(this.control.config())) throw new Error('访问策略配置已变化')
          if (!(owner?.refreshingRisk && this.active.get(owner.id!) === value) && providerDecision(value.authorizationSource) && value.authorizationRiskDigest !== digest(this.hooks.authorizationRiskFacts(value.context, value.operation))) throw new Error('外部决策的风险依据已变化')
        } catch { value.controller.abort(new BusinessControlError('permission_revoked', '当前操作许可已撤回')) }
      })
    }
  }
  private confirmationBinding(context: BusinessContext, operation: BusinessOperation): string {
    return digest([context.subject, { ...context.scope, serverId: operation.serverId }, context.sourceDigest, operation])
  }
  createConfirmation(context: BusinessContext, operation: BusinessOperation): { id: string; expiresAt: string } {
    this.control.assert(context, operation.kind, operation.resources, operation.args, operation); this.hooks.operationRule(context, operation)
    const id = randomUUID(), expiresAt = Date.now() + 120000
    this.confirmations.set(id, { id, subjectId: context.subject.id, binding: this.confirmationBinding(context, operation),
      version: this.control.currentRestrictionVersion(), expiresAt, confirmed: false })
    return { id, expiresAt: new Date(expiresAt).toISOString() }
  }
  confirm(context: BusinessContext, id: string): void {
    this.control.acceptContext(context)
    const value = this.confirmations.get(id)
    if (!value || value.subjectId !== context.subject.id || value.expiresAt <= Date.now() || value.version !== this.control.currentRestrictionVersion()) return error('confirmation_invalid')
    value.confirmed = true
  }
  setConfirmationHandler(handler?: (context: BusinessContext, operation: BusinessOperation, signal: AbortSignal, reason?: string) => Promise<void>, synchronize?: (signal: AbortSignal) => Promise<void>): void {
    this.confirmationHandler = handler
    this.confirmationSynchronizer = handler ? synchronize : undefined
  }
  async executeAuthorized<T>(scoped: BusinessContext, operation: BusinessOperation,
    dispatch: (signal: AbortSignal) => Promise<T> | T, signal: AbortSignal): Promise<T> {
    const execution = this.executionAuthorization.getStore()!
    const operationBinding: AccessRequest['operationBinding'] = { serverId: operation.serverId, operationId: operation.operationId,
      target: operation.target, method: operation.method, kind: operation.kind }
    const controller = new AbortController(), executionSignal = AbortSignal.any([signal, controller.signal]), id = randomUUID()
    const configVersion = digest(this.control.config()), operationDigest = digest(operation)
    execution.id = id; execution.operation = operation
    const state: OperationDecisionState = { execution, configVersion, operationDigest, confirmed: false }
    let dispatched = false
    try {
      const decision = await this.prepareDispatch(scoped, operation, executionSignal, controller, id, state, operationBinding)
      this.assertDispatchReady(scoped, operation, executionSignal, state, decision)
      state.expiry = this.expireGrant(controller, scoped, operation, execution.grant)
      this.active.set(id, { context: scoped, operation, controller, conditionFact: state.conditionFact, policyVersion: configVersion, confirmed: state.confirmed,
        authorizationSource: state.receipt?.source, authorizationRiskDigest: execution.riskDigest })
      dispatched = true
      const result = await dispatch(executionSignal)
      this.hooks.record(operation.kind, 'completed', scoped, operation.operationId,
        executionSignal.aborted ? 'completed_after_cancel_request' : undefined, state.receipt)
      return result
    } catch (cause) {
      this.recordDispatchFailure(scoped, operation, executionSignal, dispatched, state.receipt, cause)
      throw cause
    } finally { if (state.expiry) clearTimeout(state.expiry); this.active.delete(id) }
  }
  private recordDispatchFailure(scoped: BusinessContext, operation: BusinessOperation, signal: AbortSignal,
    dispatched: boolean, receipt: AuthorizationReceipt | undefined, cause: unknown) {
    if (!dispatched && receipt && receipt.source !== 'third-party') {
      receipt.decision = 'deny'; receipt.reason = cause instanceof Error ? cause.message : '手动兜底未允许本次操作'
    }
    this.hooks.record(operation.kind, dispatched ? 'unknown' : signal.aborted ? 'cancelled' : 'denied', scoped, operation.operationId,
      cause instanceof BusinessControlError ? cause.code : dispatched ? 'upstream_result_unknown' : 'control_failed', receipt)
  }
  private async prepareDispatch(scoped: BusinessContext, operation: BusinessOperation, executionSignal: AbortSignal,
    controller: AbortController, id: string, state: OperationDecisionState, operationBinding: AccessRequest['operationBinding']) {
    const { execution, configVersion, operationDigest } = state
    executionSignal.throwIfAborted()
    this.control.assertBase(scoped, operation.kind, operation.resources, operation)
    this.hooks.operationRule(scoped, operation, false)
    await this.control.revalidateIdentity(scoped, executionSignal)
    state.conditionFact = await this.control.inspect(scoped, operation.kind === 'publish' ? 'report' : 'operation', operation.args, executionSignal, operation.kind, operationBinding)
    if (operationDigest !== digest(operation) || configVersion !== digest(this.control.config())) return error('authorization_changed', 403, '评估等待期间操作或策略已变化，请重新请求')
    const decide = () => this.decideOperationPolicy(scoped, operation, executionSignal, state)
    execution.refresh = () => this.refreshOperationPolicy(scoped, operation, executionSignal, controller, id, state)
    let policyDecision = await decide()
    executionSignal.throwIfAborted()
    if (policyDecision.effect === 'deny') return error('tool_policy_denied', 403, policyDecision.reason)
    const confirmationRequired = this.requiresConfirmation(operation, execution, policyDecision)
    if (confirmationRequired && this.confirmationHandler) {
      policyDecision = await this.confirmInitialDecision(scoped, operation, executionSignal, state, operationBinding, policyDecision)
    }
    return policyDecision
  }
  private requiresConfirmation(operation: BusinessOperation, execution: ExecutionAuthorization, policy: OperationPolicyDecision) {
    const rule = this.control.config().operations?.find(value => value.serverId === operation.serverId && value.operationId === operation.operationId)
    return !execution.external && rule?.confirmation || policy.effect === 'confirm'
  }
  private assertDispatchReady(scoped: BusinessContext, operation: BusinessOperation, executionSignal: AbortSignal,
    state: OperationDecisionState, policyDecision: OperationPolicyDecision) {
    const { execution, configVersion, operationDigest } = state
    executionSignal.throwIfAborted()
    if (state.confirmationVersion !== undefined && state.confirmationVersion !== this.control.currentRestrictionVersion()) return error('confirmation_invalid')
    if (configVersion !== digest(this.control.config()) || operationDigest !== digest(operation)) return error('authorization_changed', 403, '访问策略或实际操作在等待期间已变化，请重新请求')
    this.control.assert(scoped, operation.kind, operation.resources, operation.args, operation); this.hooks.operationRule(scoped, operation)
    if (!execution.external) policyDecision = this.hooks.toolPolicyDecision(scoped, operation, state.conditionFact)
    if (policyDecision.effect === 'deny') return error('tool_policy_denied', 403, policyDecision.reason)
    const confirmationRequired = this.requiresConfirmation(operation, execution, policyDecision)
    if (confirmationRequired && !this.confirmationHandler) {
      this.consumeConfirmation(scoped, operation, policyDecision)
      state.confirmed = true
    }
  }
  private async confirmInitialDecision(scoped: BusinessContext, operation: BusinessOperation, executionSignal: AbortSignal,
    state: OperationDecisionState, operationBinding: AccessRequest['operationBinding'], policyDecision: OperationPolicyDecision) {
    const { execution, operationDigest, configVersion } = state
    await this.confirmationSynchronizer?.(executionSignal)
    executionSignal.throwIfAborted()
    if (operationDigest !== digest(operation) || configVersion !== digest(this.control.config())) return error('confirmation_invalid')
    this.control.assertOperation(scoped, operation)
    const confirmationVersion = this.control.currentRestrictionVersion(), previous = { source: state.receipt!.source, policyVersion: state.receipt!.policyVersion }
    await this.confirmationHandler!(structuredClone(scoped), structuredClone(operation), executionSignal,
      policyDecision.effect === 'confirm' ? policyDecision.reason : `操作 ${operation.operationId} 的基础执行设置要求确认，请核对本次目标与参数`)
    executionSignal.throwIfAborted()
    execution.grant = undefined
    await this.control.revalidateIdentity(scoped, executionSignal)
    if (this.control.config().riskAssessment) state.conditionFact = await this.control.inspect(scoped, operation.kind === 'publish' ? 'report' : 'operation', operation.args, executionSignal, operation.kind, operationBinding)
    if (confirmationVersion !== this.control.currentRestrictionVersion() || configVersion !== digest(this.control.config()) || operationDigest !== digest(operation)) return error('confirmation_invalid')
    policyDecision = await this.decideOperationPolicy(scoped, operation, executionSignal, state)
    if (policyDecision.effect === 'deny') return error('tool_policy_denied', 403, policyDecision.reason)
    if (confirmationVersion !== this.control.currentRestrictionVersion() || operationDigest !== digest(operation)
      || previous.source !== state.receipt!.source || previous.policyVersion !== state.receipt!.policyVersion) return error('confirmation_invalid')
    state.confirmed = true
    state.confirmationVersion = confirmationVersion
    return policyDecision
  }
  private consumeConfirmation(scoped: BusinessContext, operation: BusinessOperation, policyDecision: OperationPolicyDecision) {
    const binding = this.confirmationBinding(scoped, operation)
    const confirmation = [...this.confirmations.values()].find(value => value.confirmed && value.binding === binding
      && value.version === this.control.currentRestrictionVersion() && value.expiresAt > Date.now())
    if (!confirmation) return error('confirmation_required', 403, policyDecision.effect === 'confirm' ? policyDecision.reason : `操作 ${operation.operationId} 要求执行前确认，请先核对本次目标与参数`)
    this.confirmations.delete(confirmation.id)
  }
  private expireGrant(controller: AbortController, scoped: BusinessContext, operation: BusinessOperation, grant?: ExternalAccessDecision) {
    if (!grant) return
    const expiration = Math.min(Date.parse(grant.expiresAt), ...this.hooks.authorizationRiskFacts(scoped, operation).map(fact => Date.parse(fact.expiresAt)))
    return setTimeout(() => controller.abort(new BusinessControlError('authorization_expired', '本次访问决定已过期')),
      Math.min(0x7fffffff, Math.max(1, expiration - Date.now())))
  }
  private async decideOperationPolicy(scoped: BusinessContext, operation: BusinessOperation, executionSignal: AbortSignal,
    state: OperationDecisionState): Promise<OperationPolicyDecision> {
    const { execution, configVersion } = state
    const config = this.control.config()
    if (config.accessAuthorization) {
      try {
        return await this.decideExternalPolicy(scoped, operation, executionSignal, state, config.accessAuthorization, Boolean(config.riskAssessment))
      } catch (cause) {
        if (this.externalDecisionInterrupted(cause, executionSignal)) throw cause
        if (config.accessAuthorization.providerPluginId) return error('provider_unavailable', 503, '已绑定的策略服务无法完成当前决定')
        execution.external = false; execution.pendingRiskAuthorization = false; execution.grant = undefined
        state.receipt = { source: 'manual-fallback', decision: 'deny', policyVersion: configVersion,
          reason: '访问控制服务未提供有效决定，按手动兜底策略执行' }
      }
    } else {
      state.receipt = this.beginManualDecision(state)
    }
    this.control.assertBase(scoped, operation.kind, operation.resources, operation)
    this.hooks.operationRule(scoped, operation, false)
    const local = this.hooks.toolPolicyDecision(scoped, operation, state.conditionFact)
    state.receipt.decision = local.effect
    if (execution.riskUnavailable && state.receipt.source === 'manual') state.receipt.source = 'manual-fallback'
    state.receipt.reason += `；${local.reason}`
    return local
  }
  private beginManualDecision({ execution, configVersion }: OperationDecisionState): AuthorizationReceipt {
    execution.external = false; execution.pendingRiskAuthorization = false; execution.grant = undefined
    return { source: execution.riskUnavailable ? 'manual-fallback' : 'manual', decision: 'deny', policyVersion: configVersion,
      reason: execution.riskUnavailable ? '风险服务未提供有效结果，按手动策略执行并暂停无证据条件' : '未配置访问控制服务，按手动策略执行' }
  }
  private externalDecisionInterrupted(cause: unknown, signal: AbortSignal) {
    return signal.aborted || cause instanceof BusinessControlError && cause.code === 'authorization_changed'
  }
  private riskStatus(assessesRisk: boolean, facts: RiskFact[], { execution, conditionFact }: OperationDecisionState) {
    if (!assessesRisk) return 'disabled'
    if (execution.riskUnavailable || !facts.length) return 'unavailable'
    return (execution.lastRiskStatus ?? conditionFact?.status) === 'assessed' ? 'assessed' : 'unknown'
  }
  private async decideExternalPolicy(scoped: BusinessContext, operation: BusinessOperation, executionSignal: AbortSignal,
    state: OperationDecisionState, providerConfig: ProviderConfig, assessesRisk: boolean): Promise<OperationPolicyDecision> {
    const { execution, configVersion, operationDigest } = state
    const facts = this.hooks.authorizationRiskFacts(scoped, operation), riskDigest = digest(facts)
    const grant = await this.hooks.accessAuthorization(providerConfig).decide({ context: scoped, operation,
      risk: { enabled: assessesRisk, status: this.riskStatus(assessesRisk, facts, state), facts: assessesRisk ? facts : [] } }, executionSignal)
    if (riskDigest !== digest(this.hooks.authorizationRiskFacts(scoped, operation)) || configVersion !== digest(this.control.config()) || operationDigest !== digest(operation)) return error('authorization_changed', 403, '外部决策等待期间的风险、策略或操作已变化，请重新请求')
    execution.external = true; execution.pendingRiskAuthorization = false; execution.grant = grant; execution.configVersion = configVersion; execution.operationDigest = operationDigest; execution.riskDigest = riskDigest
    let provider: string | undefined
    try { provider = controlIdentityIssuer(providerConfig) } catch {   }
    state.receipt = { source: isLocalControlProvider(providerConfig) ? 'local-provider' : 'third-party', decision: grant.decision, policyVersion: grant.policyVersion,
      reason: grant.reason, expiresAt: grant.expiresAt, ...(provider ? { provider } : {}) }
    return { effect: grant.decision, reason: grant.reason }
  }
  private async refreshOperationPolicy(scoped: BusinessContext, operation: BusinessOperation, executionSignal: AbortSignal,
    controller: AbortController, id: string, state: OperationDecisionState): Promise<void> {
    const { execution } = state
    if (state.expiry) { clearTimeout(state.expiry); state.expiry = undefined }
    executionSignal.throwIfAborted()
    let next = await this.decideOperationPolicy(scoped, operation, executionSignal, state)
    if (next.effect === 'deny') return error('tool_policy_denied', 403, next.reason)
    if (next.effect === 'confirm') {
      if (!this.confirmationHandler) return error('confirmation_required', 403, next.reason)
      const previous = { source: state.receipt!.source, policyVersion: state.receipt!.policyVersion }
      await this.confirmationSynchronizer?.(executionSignal)
      const version = this.control.currentRestrictionVersion()
      await this.confirmationHandler(structuredClone(scoped), structuredClone(operation), executionSignal, next.reason)
      executionSignal.throwIfAborted(); execution.grant = undefined
      await this.control.revalidateIdentity(scoped, executionSignal)
      next = await this.decideOperationPolicy(scoped, operation, executionSignal, state)
      if (next.effect === 'deny') return error('tool_policy_denied', 403, next.reason)
      if (version !== this.control.currentRestrictionVersion() || previous.source !== state.receipt!.source || previous.policyVersion !== state.receipt!.policyVersion) return error('confirmation_invalid')
      state.confirmed = true
    }
    this.control.assertOperation(scoped, operation)
    const active = this.active.get(id)
    if (active) { active.authorizationSource = state.receipt?.source; active.authorizationRiskDigest = execution.riskDigest; active.contentDigest = execution.contentDigest; active.confirmed = state.confirmed }
    state.expiry = this.expireGrant(controller, scoped, operation, execution.grant)
  }
  async refreshOperationAuthorization(context: BusinessContext, operation: BusinessOperation): Promise<void> {
    const execution = this.executionAuthorization.getStore()
    if (execution?.pendingRiskAuthorization && execution.refresh) await execution.refresh()
    this.control.assertOperation(context, operation)
  }

}
