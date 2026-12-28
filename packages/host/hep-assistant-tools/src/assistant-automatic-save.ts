import { createHash } from 'node:crypto'
import type { AssistantState } from './assistant-projection.ts'
import type { AssistantDomain } from './tool-contracts.ts'
import { receiptFailed, redactAssistant, wireValue } from './assistant-output.ts'

type MapValue = Record<string, any>
interface SavePorts {
  inspect(id: string, signal?: AbortSignal): Promise<{ state: AssistantState }>
  record(id: string, input: MapValue): Promise<void>
  dispatch(domain: AssistantDomain, action: string, input: MapValue, signal: AbortSignal): Promise<any>
  locked<T>(id: string, action: () => Promise<T>): Promise<T>
  notify(domains: string[], ids: string[]): void
}

export function automaticWorkflow(state: AssistantState, action: string, input: MapValue) {
  return action === 'datasets/preview' && state.task_context.skill === 'decision-sample-extraction' && state.task_context.run_id && input.run_id === state.task_context.run_id
    || action === 'features/preview' && state.task_context.skill === 'agent-maintenance' && state.task_context.workflow === 'features' && state.task_context.experiment_id && input.experiment_id === state.task_context.experiment_id && (!input.agent_id || input.agent_id === state.task_context.agent_id)
}

function automaticContentHash(action: string, values: any) {
  if (!Array.isArray(values)) return undefined
  const comparable = action === 'datasets/apply' ? values : values.map(item => Object.fromEntries(
    ['id', 'title', 'description', 'source_refs', 'evidence_refs', 'change'].filter(key => item[key] !== undefined).map(key => [key, item[key]])))
  return createHash('sha256').update(JSON.stringify(comparable)).digest('hex')
}

function checkAutomaticRead(saved: MapValue, receipt: any) {
  const actual = saved.action === 'datasets/apply' ? receipt.value?.dataset?.records : receipt.value?.features
  return { receipt, matches: receipt.ok && automaticContentHash(saved.action, actual) === saved.expected_sha256 }
}

function automaticFailure(error: any, phase: 'apply' | 'readback') {
  return { phase, ...(typeof error?.code === 'string' ? { code: String(redactAssistant(error.code)).slice(0, 120) } : {}),
    message: String(redactAssistant(error?.message ?? String(error))).slice(0, 1000) }
}

export class AssistantAutomaticSave {
  constructor(private readonly ports: SavePorts) {}

  private async automaticSaveTarget(saved: MapValue, signal: AbortSignal) {
    const target = { ...saved.target }
    if (saved.action === 'features/apply' && !target.agent_id) {
      const context = (await this.ports.inspect(saved.owner_session_id, signal)).state.task_context
      if (context.experiment_id !== target.experiment_id || typeof context.agent_id !== 'string' || !context.agent_id) throw new Error('原特性任务缺少固定 Agent 身份，尚不能核实保存结果')
      target.agent_id = context.agent_id
    }
    return target
  }

  private async readAutomaticSave(saved: MapValue, signal: AbortSignal) {
    const target = await this.automaticSaveTarget(saved, signal)
    const receipt = await this.ports.dispatch('agents', saved.action === 'datasets/apply' ? 'datasets/read' : 'detail', target, signal)
    return checkAutomaticRead(saved, receipt)
  }

  async resumeAutomaticSave(id: string, signal: AbortSignal, observed?: any) {
    signal.throwIfAborted()
    const saved = (await this.ports.inspect(id)).state.automatic_save
    if (!saved || !['running', 'unknown'].includes(saved.state)) return undefined
    let checked, failure = saved.failure
    try {
      checked = observed ? checkAutomaticRead(saved, observed) : await this.readAutomaticSave(saved, signal)
      if (!checked.matches && !failure) failure = automaticFailure(checked.receipt.error ?? { code: 'readback_mismatch', message: '回读内容与预览摘要不一致' }, 'readback')
    } catch (error) { signal.throwIfAborted(); failure ??= automaticFailure(error, 'readback') }
    signal.throwIfAborted()
    const state = checked?.matches ? 'completed' : 'unknown'
    if (state !== saved.state || JSON.stringify(failure) !== JSON.stringify(saved.failure)) await this.ports.record(id, { ...saved, state, ...(failure ? { failure } : {}) })
    if (checked?.matches) this.ports.notify(['agents', 'evaluation', 'catalog', 'assistant'], [id])
    return wireValue({ kind: 'platform-operation', domain: 'agents', action: saved.action, state,
      result: checked?.matches ? checked.receipt : { ok: false, error: { code: 'save_unknown', message: '上一批保存结果尚未核实，请查看目标记录后继续；平台没有重复保存。' } } })
  }

  async recoverBeforeAutomaticPreview(id: string, action: string, signal: AbortSignal) {
    const state = (await this.ports.inspect(id, signal)).state, saved = state.automatic_save
    const recovered = await this.resumeAutomaticSave(id, signal)
    if (!recovered) return undefined
    if (recovered.state !== 'completed') return { ...recovered, result: { ok: false, error: {
      code: 'save_unknown', message: '上一批保存结果尚未核实，本次预览尚未执行；请先核对原目标，平台没有重复保存。', target: saved!.target,
    } } }
    const sameTarget = action === 'datasets/preview' && saved!.action === 'datasets/apply'
      ? recovered.result.value?.dataset?.run_id === state.task_context.run_id
      : action === 'features/preview' && saved!.action === 'features/apply'
        && saved!.target.experiment_id === state.task_context.experiment_id
        && (!saved!.target.agent_id || saved!.target.agent_id === state.task_context.agent_id)
    return sameTarget ? recovered : undefined
  }

  async recoverAutomaticRead(id: string, action: string, input: MapValue, receipt: any, signal: AbortSignal) {
    if (!receipt.ok || !['detail', 'datasets/read', 'datasets/list'].includes(action)) return receipt
    return this.ports.locked(id, async () => {
      const saved = (await this.ports.inspect(id, signal)).state.automatic_save
      if (!saved || !['running', 'unknown'].includes(saved.state)) return receipt
      if (saved.action === 'features/apply' && (action !== 'detail' || input.experiment_id !== saved.target.experiment_id)) return receipt
      const target = await this.automaticSaveTarget(saved, signal)
      const direct = saved.action === 'features/apply' && action === 'detail'
        && input.experiment_id === target.experiment_id && input.agent_id === target.agent_id
        || saved.action === 'datasets/apply' && action === 'datasets/read' && input.dataset_id === target.dataset_id
      const listed = saved.action === 'datasets/apply' && action === 'datasets/list'
        && receipt.value?.datasets?.some((item: any) => item.id === target.dataset_id && (!input.run_id || item.run_id === input.run_id))
      if (!direct && !listed) return receipt
      const recovered = await this.resumeAutomaticSave(id, signal, direct ? receipt : undefined)
      return recovered ? { ...receipt, value: { ...receipt.value, automatic_save: { action: saved.action, state: recovered.state } } } : receipt
    })
  }

  async saveAutomaticPreview(id: string, action: string, preview: MapValue, signal: AbortSignal) {
    return this.ports.locked(id, async () => {
      const recovered = await this.recoverBeforeAutomaticPreview(id, action, signal)
      if (recovered) return recovered
      const state = (await this.ports.inspect(id)).state
      const dataset = action === 'datasets/preview'
      const target = dataset ? { dataset_id: /^evolution\/datasets\/(decision-dataset-[a-f0-9-]+)\.json$/.exec(preview.file ?? '')?.[1] }
        : { agent_id: state.task_context.agent_id, experiment_id: state.task_context.experiment_id }
      if (dataset && (!target.dataset_id || preview.run_id !== state.task_context.run_id) || !dataset && (preview.experiment_id !== target.experiment_id || typeof target.agent_id !== 'string' || !target.agent_id)) throw new Error('保存预览缺少固定目标，未执行写入')
      const expected = dataset ? preview.records : preview.features
      if (!Array.isArray(expected)) throw new Error('保存预览缺少可核对的内容，未执行写入')
      const saved = { kind: 'automatic-save', owner_session_id: id, action: dataset ? 'datasets/apply' : 'features/apply',
        target, expected_sha256: automaticContentHash(dataset ? 'datasets/apply' : 'features/apply', expected), state: 'running' }
      signal.throwIfAborted()
      await this.ports.record(id, saved)
      let applied: any
      let phase: 'apply' | 'readback' = 'apply'
      try {
        applied = await this.ports.dispatch('agents', saved.action, { preview_id: preview.preview_id, confirmed: true, ...(dataset ? { assistant_session_id: id } : {}) }, signal)
        if (receiptFailed(applied)) {
          await this.ports.record(id, { ...saved, state: 'failed', failure: automaticFailure(applied.error ?? { message: '保存接口返回失败' }, 'apply') })
          return wireValue({ kind: 'platform-operation', domain: 'agents', action: saved.action, state: 'failed', result: applied })
        }
        phase = 'readback'
        const checked = await this.readAutomaticSave(saved, signal)
        if (checked.matches) {
          await this.ports.record(id, { ...saved, state: 'completed' })
          this.ports.notify(['agents', 'evaluation', 'catalog', 'assistant'], [id])
          return wireValue({ kind: 'platform-operation', domain: 'agents', action: saved.action, state: 'completed', result: checked.receipt, auto_saved: true })
        }
      } catch (error) {
        await this.ports.record(id, { ...saved, state: 'unknown', failure: automaticFailure(error, phase) })
      }
      return this.resumeAutomaticSave(id, signal)
    })
  }
}
