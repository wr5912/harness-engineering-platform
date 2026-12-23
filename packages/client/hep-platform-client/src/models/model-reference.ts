import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'

export type ModelRef = Pick<ModelSelection, 'provider' | 'model'>

export function modelKey({ provider, model }: ModelRef) {
  return JSON.stringify([provider, model])
}

function providerGroup(catalog: ModelCatalog | undefined, reference: ModelRef) {
  return catalog?.groups.find(group => group.id === reference.provider)
}

function modelInGroup(group: ModelCatalog['groups'][number] | undefined, reference: ModelRef) {
  return group?.models.find(model => model.id === reference.model)
}

export function modelRoute(catalog: ModelCatalog | undefined, reference: ModelRef) {
  return modelInGroup(providerGroup(catalog, reference), reference)
}

export function modelReferenceLabel(catalog: ModelCatalog | undefined, reference: ModelRef) {
  const group = providerGroup(catalog, reference)
  const model = modelInGroup(group, reference)
  return `${group?.name || reference.provider} · ${model?.name || reference.model}`
}

export function modelAllowed(allowed: readonly ModelRef[], reference?: ModelRef | null) {
  if (!reference) return false
  const key = modelKey(reference)
  return allowed.some(item => modelKey(item) === key)
}
