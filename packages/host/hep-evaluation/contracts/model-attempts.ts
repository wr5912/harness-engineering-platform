import { randomUUID } from 'node:crypto'
import { isCodeOnlyModelRoute, isHybridWorkflowRoute } from './workflow-model-route.ts'
import type { AttemptRecorder, ModelAttempt, ModelAttemptContext } from './model-attempt.ts'

export const MODEL_DELIVERY_RECEIPT = 'plugin:hep-model-meter/delivery'
export type ModelDeliveryReceipt = {
  delivery_seq: number
  provider: string
  model: string
  usage: { input: number; output: number; total: number }
}

export function normalizeTokenUsage(usage: Record<string, any> | undefined) {
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return null
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens, reasoningTokens } = usage
  if ([cacheReadTokens, cacheWriteTokens].some(value => value !== undefined && !count(value))
    || reasoningTokens !== undefined && (!count(reasoningTokens) || reasoningTokens > outputTokens)) return null
  const knownInput = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  if (!count(knownInput)) return null
  const completeCache = cacheReadTokens !== undefined && cacheWriteTokens !== undefined
  if (totalTokens !== undefined) {
    const input = totalTokens - outputTokens
    if (!count(totalTokens) || !count(input) || input < knownInput || completeCache && input !== knownInput) return null
    return { input, output: outputTokens, total: totalTokens }
  }
  return { input: completeCache ? knownInput : null, output: outputTokens, total: null }
}

export function createModelDeliveryReceipt(deliverySeq: number, route: { provider: string; model: string },
  supplierUsage: Record<string, any> | undefined): ModelDeliveryReceipt | undefined {
  const usage = normalizeTokenUsage(supplierUsage)
  if (!usage || usage.input === null || usage.total === null || usage.total === 0) return
  return { delivery_seq: deliverySeq, provider: route.provider, model: route.model,
    usage: { input: usage.input, output: usage.output, total: usage.total } }
}

export type ModelInvocationFact = { model_invocation?: boolean; usage?: Record<string, any>; status?: string }

export function hasPositiveTokenUsage(usage: Record<string, any> | undefined): boolean {
  return normalizeTokenUsage(usage) !== null && ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
    .some(key => typeof usage?.[key] === 'number' && usage[key] > 0)
}

export function modelInvocationEvidence(route: any, facts: readonly ModelInvocationFact[]): 'invoked' | 'none' | 'unknown' | 'conflict' {
  const positive = facts.some(fact => fact.model_invocation === true || hasPositiveTokenUsage(fact.usage))
  const negative = isLocalModelRoute(route) || facts.some(fact => fact.model_invocation === false || fact.status === 'local')
  return positive && negative ? 'conflict' : positive ? 'invoked' : negative ? 'none' : 'unknown'
}

export function observeLlm(llm: any, context: ModelAttemptContext, record: AttemptRecorder) {
  return {
    async prepareCall(config: Record<string, any>, signal?: AbortSignal, ...rest: any[]) {
      const identity = { execution_id: context.execution_id, role: context.role ?? 'target', attempt_id: randomUUID(),
        ...Object.fromEntries(['parent_run_id', 'case_id', 'session_id', 'tool_call_id', 'model_role', 'kind', 'checkpoint_sha256', 'state_constructor_sha256', 'calibration_sha256'].flatMap(key => {
          const value = context[key as keyof ModelAttemptContext]
          return value === undefined ? [] : [[key, value]]
        })), ...(context.model_invocation === false ? { model_invocation: false } : {}) }
      const event = (status: ModelAttempt['status'], route = config, extra: Partial<ModelAttempt> = {}) => record({ ...identity,
        provider: route.provider, model: route.model, ...(route.reasoningEffort === undefined ? {} : { reasoning_effort: route.reasoningEffort }),
        status, time: Date.now(), ...extra })
      await event('preparing')
      let prepared: any
      try { prepared = await llm.prepareCall(config, signal, ...rest) }
      catch (error) {
        await event(signal?.aborted ? 'cancelled' : 'failed', config, { model_invocation: false, error_type: error instanceof Error ? error.name : 'Error' })
        throw error
      }
      return { ...prepared, stream(options: any) {
        const stream = prepared.stream(options)
        return (async function* () {
          let usage: Record<string, any> | undefined
          let finished = false, settled = false
          const local = context.model_invocation === false
          let invocationProven = false
          await event(local ? 'local' : 'started', prepared.config)
          try {
            for await (const chunk of stream) {
              if (chunk.type === 'usage' && hasPositiveTokenUsage(chunk.usage)) invocationProven = true
              if (chunk.type === 'usage') usage = Object.fromEntries(['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
                .filter(key => chunk.usage?.[key] !== undefined).map(key => [key, typeof chunk.usage[key] === 'number' ? chunk.usage[key] : null]))
              if (chunk.type === 'finish') finished = !['error', 'aborted'].includes(chunk.reason?.kind)
              yield chunk
            }
            await event(local ? 'local' : finished ? 'completed' : 'failed', prepared.config,
              { ...(invocationProven ? { model_invocation: true } : {}), ...(usage ? { usage } : {}), ...(!finished ? { error_type: 'IncompleteModelStream' } : {}) })
            settled = true
          } catch (error) {
            await event(local ? 'local' : signal?.aborted || options.signal?.aborted ? 'cancelled' : 'failed', prepared.config,
              { ...(invocationProven ? { model_invocation: true } : {}), ...(usage ? { usage } : {}), error_type: error instanceof Error ? error.name : 'Error' })
            settled = true
            throw error
          } finally {
            if (!settled) await event(local ? 'local' : 'cancelled', prepared.config, { ...(invocationProven ? { model_invocation: true } : {}), ...(usage ? { usage } : {}), error_type: 'ModelStreamClosed' })
          }
        })()
      } }
    },
  }
}

export function isLocalModelRoute(route: any): boolean {
  return route?.provider === 'threat-analysis-delivery' && route?.model === 'fixed-summary'
    || route?.provider === 'threat-analysis-automation' && route?.model === 'scheduled-batch'
    || isCodeOnlyModelRoute(route)
    || isHybridWorkflowRoute(route)
}
