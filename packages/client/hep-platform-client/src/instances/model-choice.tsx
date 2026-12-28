import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import { defaultReasoningEffort } from '@harness-engineering-platform/hep-context/model-catalog'
import { SearchSelect } from '../components/search-select.tsx'
import { modelAllowed, modelKey, modelReferenceLabel, modelRoute, type ModelRef } from '../models/model-reference.ts'

export { modelAllowed } from '../models/model-reference.ts'

export function modelLabel(catalog: ModelCatalog | undefined, value?: ModelRef | null) {
  return value ? modelReferenceLabel(catalog, value) : '未设置'
}

const selectedModel = (catalog: ModelCatalog, allowed: ModelRef[], key: string): ModelSelection | null => {
  const ref = allowed.find(item => modelKey(item) === key)
  if (!ref) return null
  const effort = defaultReasoningEffort(modelRoute(catalog, ref)?.reasoning)
  return { ...ref, ...(effort ? { reasoningEffort: effort } : {}) }
}

export const modelIssue = (catalog: ModelCatalog | undefined, allowed: ModelRef[], value?: ModelSelection | null) => {
  if (!value) return allowed.length ? '请选择此实例的默认模型。' : '尚无可供业务实例使用的模型，请先到设置 → 模型配置提供方。'
  if (!modelAllowed(allowed, value)) return '所选模型已不在当前业务模型目录，请重新选择。'
  const model = modelRoute(catalog, value)
  if (!model) return '所选模型已不在当前模型目录，请重新选择。'
  if (value.reasoningEffort && !model.reasoning?.efforts.some(item => item.id === value.reasoningEffort)) return '所选推理档位已不可用，请重新选择。'
  return ''
}

export function ModelChoice({ catalog, allowed, value, onChange, label }: { catalog: ModelCatalog; allowed: ModelRef[]; value: ModelSelection | null; onChange(value: ModelSelection | null): void; label: string }) {
  const key = value ? modelKey(value) : ''
  const missing = Boolean(value && !modelRoute(catalog, value)) || Boolean(value && !modelAllowed(allowed, value))
  const reasoning = value && modelRoute(catalog, value)?.reasoning
  return <div className="instance-model-fields">
    <label className="instance-field">{label}<SearchSelect label={label} className="instance-field-input" value={key} onChange={value => onChange(selectedModel(catalog, allowed, value))} placeholder="请选择业务可用模型" options={[
      ...(missing && value ? [{ value: key, label: `原选择当前不可用：${value.provider} / ${value.model}`, disabled: true }] : []),
      ...catalog.groups.flatMap(group => group.models.filter(model => modelAllowed(allowed, { provider: group.id, model: model.id })).map(model => ({ value: modelKey({ provider: group.id, model: model.id }), label: model.name, description: `${group.name} · ${model.id}`, group: group.name }))),
    ]} /></label>
    {value && reasoning?.efforts.length ? <label className="instance-field">推理档位<select aria-label={`${label}推理档位`} className="instance-field-input" value={value.reasoningEffort ?? ''} onChange={event => onChange({ provider: value.provider, model: value.model, ...(event.target.value ? { reasoningEffort: event.target.value } : {}) })}>
      <option value="">使用模型默认档位</option>
      {value.reasoningEffort && !reasoning.efforts.some(item => item.id === value.reasoningEffort) && <option value={value.reasoningEffort} disabled>原档位当前不可用：{value.reasoningEffort}</option>}
      {reasoning.efforts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label> : null}
  </div>
}
