export type DiagnosticValue = Record<string, any>

export type CheckProposal = { id: string; operation: string; object_id: string; purpose: string; discriminates: string[]; prerequisites: string[]; args: DiagnosticValue }
export type CheckCapability = {
  inputSchema: unknown; readonly: boolean; permission: 'granted' | 'denied' | 'unknown';
  binding: { object_id: string; args: DiagnosticValue };
  scope: { object_ids: string[]; inputSchema?: unknown }
}
export type CheckProposalState = {
  allowed: string[]; objects: string[]; evidenceIds: string[]; used: string[]; remaining: number; permitted: boolean;
  capabilities?: Record<string, CheckCapability>;
  /** 调用方提供与真实目录schema配套的同步校验器；不在此处替造schema或降级为字段白名单。 */
  validateSchema?: (schema: unknown, args: DiagnosticValue) => boolean;
  attempts?: { fingerprint: string; status: 'succeeded' | 'failed' | 'unknown'; request_id: string }[]
}

/** 只接受JSON值，递归排序对象键；数组顺序保留，避免不同请求被意外归一。 */
export function canonical(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (typeof value !== 'object' || ancestors.has(value)) throw new Error('参数须为无循环的JSON值')
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new Error('参数须为普通JSON对象')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) return '[' + Array.from(value, entry => canonical(entry, ancestors)).join(',') + ']'
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as DiagnosticValue)[key], ancestors)).join(',') + '}'
  } finally { ancestors.delete(value) }
}

/** 受控提议验证：仅消费已取得的真实schema/能力元数据与校验器；不执行、不发现工具、不调用上游。 */
export function validateCheckProposal(proposal: CheckProposal, state: CheckProposalState) {
  if (!state.permitted) throw new Error('本次授权不允许该动作')
  if (!state.allowed.includes(proposal.operation) || !state.objects.includes(proposal.object_id)) throw new Error('提议超出冻结能力或对象范围')
  if (!proposal.purpose?.trim() || !proposal.discriminates.length || proposal.prerequisites.some(id => !state.evidenceIds.includes(id))) throw new Error('提议缺区分目的或真实前置')
  if (!Number.isFinite(state.remaining) || state.remaining <= 0) throw new Error('诊断预算到限')
  const capability = state.capabilities && Object.hasOwn(state.capabilities, proposal.operation) ? state.capabilities[proposal.operation] : undefined
  if (!capability || capability.inputSchema === undefined || capability.inputSchema === null || !state.validateSchema) throw new Error('缺少已取得的真实schema或schema校验器，拒绝执行')
  if (capability.readonly !== true || capability.permission !== 'granted') throw new Error('能力不是已授权只读操作')
  if (!capability.binding || capability.binding.object_id !== proposal.object_id || !capability.binding.args || !capability.scope?.object_ids?.includes(proposal.object_id)) throw new Error('能力绑定或scope超出对象范围')
  if (!proposal.args || typeof proposal.args !== 'object' || Array.isArray(proposal.args)) throw new Error('参数须为JSON对象')
  const fingerprint = canonical([proposal.operation, proposal.object_id, proposal.purpose.trim(), proposal.args])
  for (const [key, value] of Object.entries(capability.binding.args)) {
    if (!Object.hasOwn(proposal.args, key) || canonical(proposal.args[key]) !== canonical(value)) throw new Error(`参数${key}超出已核对象绑定`)
  }
  if (state.validateSchema(capability.inputSchema, proposal.args) !== true) throw new Error('参数不符合真实schema约束')
  if (capability.scope.inputSchema !== undefined && state.validateSchema(capability.scope.inputSchema, proposal.args) !== true) throw new Error('参数超出已授权scope约束')
  const attempt = state.attempts?.find(entry => entry.fingerprint === fingerprint)
  if (attempt || state.used.includes(fingerprint)) throw new Error(`相同检查已有尝试记录；执行未知时先查原请求${attempt ? ` ${attempt.request_id}` : ''}，不自动重发`)
  return { ...proposal, fingerprint }
}
