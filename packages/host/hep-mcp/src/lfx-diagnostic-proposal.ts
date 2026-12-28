import { canonical } from '../contracts/json-canonical.ts'
import type { CompositionConfig } from '../contracts/composition-config.ts'
import type { Soc } from '../contracts/composition-runtime.ts'
import { callLfxSourceMetadata } from './lfx-source-catalog.ts'
import type { LfxMcpContext } from './lfx-callback-server.ts'
import { lfxFailureSummary } from './lfx-failure.ts'

const supported = new Set(['troubleshooting-business-access', 'troubleshooting-device-offline'])
type Allowed = Record<string, { alias: string; operation: string }>
type Choice = { check: string; connection: string; operation: string; args: Record<string, unknown> }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function choicesFor(config: CompositionConfig, declared: unknown, value: unknown): Choice[] {
  if (!supported.has(config.workflow ?? '') || !record(declared)) throw new Error('该冻结流程未启用受控诊断提议')
  if (!Array.isArray(value) || !value.length || value.length > 16) throw new Error('受控提议须提供 1–16 个冻结的备选检查')
  const seen = new Set<string>()
  const rules = declared as Allowed
  return value.map(choice => {
    if (!choice || typeof choice.check !== 'string' || !Object.hasOwn(rules, choice.check) || seen.has(choice.check)) {
      throw new Error('受控提议候选未登记或重复')
    }
    const rule = rules[choice.check]
    if (!rule || !config.connections?.[rule.alias] || choice.connection !== config.connections[rule.alias] || choice.operation !== rule.operation || !record(choice.args)) {
      throw new Error('受控提议候选不在冻结来源和操作范围内')
    }
    seen.add(choice.check)
    return { check: choice.check, connection: choice.connection, operation: choice.operation, args: choice.args }
  })
}

async function proposeWithinBudget(invoke: NonNullable<Soc['propose']>, input: unknown, parent: AbortSignal, budget: number) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(budget)])
  signal.throwIfAborted()
  let cancel: (() => void) | undefined
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
    })
    return await Promise.race([invoke(input, signal), deadline])
  } finally { if (cancel) signal.removeEventListener('abort', cancel) }
}

export async function callLfxDiagnosticProposal(config: CompositionConfig, context: LfxMcpContext, invoke: Soc, declared: unknown,
  request: { choices: unknown; facts: unknown; candidates: unknown; timeout_ms?: number }) {
  const choices = choicesFor(config, declared, request.choices)
  if (!invoke.propose || !invoke.validateSchema) throw new Error('平台诊断提议模型或真实 Schema 校验器不可用')
  const budget = request.timeout_ms ?? 30_000
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 30_000) throw new Error('诊断提议预算须为 1–30000 毫秒')
  const checked = []
  for (const choice of choices) {
    const bound = await callLfxSourceMetadata(config, context, invoke, { action: 'describe-operation', connection: choice.connection, operation: choice.operation })
    if (!Array.isArray(bound) && invoke.validateSchema(bound.inputSchema, choice.args)) checked.push({ ...choice, inputSchema: bound.inputSchema })
  }
  if (!checked.length) return { check: null, reason: '没有参数通过真实 GET 合同的候选检查' }
  const modelInput = { choices: checked.map(({ connection: _connection, ...choice }) => choice),
    facts: request.facts, candidates: request.candidates }
  if (Buffer.byteLength(JSON.stringify(modelInput)) > 512 * 1024) throw new Error('诊断提议输入超出有界证据范围')
  const proposed = await proposeWithinBudget(invoke.propose, modelInput, context.signal, budget)
  const result = proposed?.proposal
  if (!result || typeof result.reason !== 'string' || !result.reason.trim()) throw new Error('模型未返回可核的候选和依据')
  const reason = lfxFailureSummary({ name: '诊断提议', message: result.reason }).replace(/^诊断提议:\s*/, '')
  if (result.check === null) return { check: null, reason }
  const match = checked.find(item => item.check === result.check)
  if (!match || !record(result.args) || canonical(match.args) !== canonical(result.args) || !invoke.validateSchema(match.inputSchema, result.args)) {
    throw new Error('模型建议未匹配冻结候选或实际 GET 参数')
  }
  return { check: match.check, reason }
}
