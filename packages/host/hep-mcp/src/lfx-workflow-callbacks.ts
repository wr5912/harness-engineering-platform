import { randomUUID } from 'node:crypto'
import type { CompositionConfig } from '../contracts/composition-config.ts'
import type { WorkflowContext } from '../contracts/composition-runtime.ts'

type EffectReceipt = ReturnType<NonNullable<WorkflowContext['once']>>
type PendingEffect = { result: ReturnType<typeof deferred<unknown>>; receipt: EffectReceipt }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function effectCallbacks(context: WorkflowContext) {
  const pending = new Map<string, PendingEffect>()
  const abandon = () => {
    for (const effect of pending.values()) effect.result.reject(context.signal.reason)
    pending.clear()
  }

  async function reserve(key: unknown) {
    if (!context.once || context.nodeId !== 'root') throw new Error('当前 Run 没有原会话的一次性执行权限')
    if (typeof key !== 'string' || !key.trim() || key.length > 512) throw new Error('一次性执行键无效')
    const claim = deferred<string>()
    const result = deferred<unknown>()
    // 原有回执先登记 Run，再允许 Worker 执行函数。取消或未收到确认时沿用原回执的未知状态。
    const receipt = context.once(key, () => {
      context.signal.throwIfAborted()
      claim.resolve(randomUUID())
      return result.promise
    })
    return Promise.race([receipt, claim.promise.then(async token => {
      if (context.signal.aborted) {
        result.reject(context.signal.reason)
        return receipt
      }
      if (!pending.size) context.signal.addEventListener('abort', abandon, { once: true })
      pending.set(token, { result, receipt })
      return { token }
    })])
  }

  function settle(token: unknown, ok: unknown, value: unknown) {
    const effect = typeof token === 'string' ? pending.get(token) : undefined
    if (!effect || typeof token !== 'string' || typeof ok !== 'boolean') throw new Error('一次性执行确认与当前回调不匹配')
    pending.delete(token)
    if (!pending.size) context.signal.removeEventListener('abort', abandon)
    if (ok) effect.result.resolve(value)
    else effect.result.reject(new Error('LFX Python 未收到完整执行结果'))
    return effect.receipt
  }
  return { reserve, settle }
}

function readInputArtifact(context: WorkflowContext, value: Record<string, unknown>) {
  if (!context.inputArtifact || context.nodeId !== 'root') throw new Error('当前 Run 没有原会话的产物读取权限')
  const { composition_id, artifact_id, source_run_id } = value
  if (typeof composition_id !== 'string' || !composition_id || typeof artifact_id !== 'string' || !artifact_id
    || source_run_id !== undefined && (typeof source_run_id !== 'string' || !source_run_id)) throw new Error('原运行产物地址无效')
  return context.inputArtifact(composition_id, artifact_id, typeof source_run_id === 'string' ? source_run_id : undefined)
}

function callFixedComposition(config: CompositionConfig, context: WorkflowContext, value: Record<string, unknown>, signal: AbortSignal) {
  const { composition_id, version_id, input } = value
  if (typeof composition_id !== 'string' || typeof version_id !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('固定子组合版本或输入无效')
  }
  if (!context.composition || !(config.options?.fixedDependencies ?? []).some((item: any) =>
    item.compositionId === composition_id && item.versionId === version_id)) throw new Error('未声明的固定子组合依赖')
  return context.composition({ compositionId: composition_id, versionId: version_id }, input as Record<string, unknown>, signal)
}

export function lfxWorkflowCallbacks(config: CompositionConfig, context: WorkflowContext) {
  const effects = effectCallbacks(context)
  return (value: Record<string, unknown>, signal = context.signal) => {
    signal.throwIfAborted()
    switch (value.action) {
      case 'input-artifact': return readInputArtifact(context, value)
      case 'fixed-composition': return callFixedComposition(config, context, value, signal)
      case 'checkpoint':
        if (!context.checkpoint) throw new Error('当前入口没有 Run 诊断检查点')
        return context.checkpoint(value.values)
      case 'stage-artifact':
        if (!context.stageArtifact) throw new Error('当前入口没有 Run 产物交付')
        return context.stageArtifact(value.artifact)
      case 'reserve-effect': return effects.reserve(value.key)
      case 'settle-effect': return effects.settle(value.token, value.ok, value.result)
      default: throw new Error('未知 LFX 回调')
    }
  }
}
