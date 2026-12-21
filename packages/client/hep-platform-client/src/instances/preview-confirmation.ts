import type { ActionRequest, OperationPreview, Receipt } from './client.tsx'
import { instanceState } from './overview.tsx'

type Preview = NonNullable<OperationPreview['value']>
type Confirmation = ActionRequest | string
type Selection = ActionRequest['model_selection']
const digest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
const policyHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function sameModel(left?: Selection | null, right?: Selection | null) {
  return left === right || Boolean(left && right && left.provider === right.provider && left.model === right.model && left.reasoningEffort === right.reasoningEffort)
}

function launchWithConfirmation(item: ActionRequest, value: Preview, base: ActionRequest): Confirmation {
  const port = value.plan?.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return '预览缺少有效端口，请重新预览；本项不会执行。'
  }
  if (item.operation === 'create' && item.access_protocol !== (value.access_protocol ?? 'http')) {
    return '预览的访问协议与选择不一致，请重新预览。'
  }
  const selected = value.model_selection, hash = value.model_policy_hash
  if (!selected || !policyHash(hash) || item.model_selection && !sameModel(item.model_selection, selected)) {
    return '预览未确认所选模型及配置摘要，请重新预览；本项不会执行。'
  }
  const business = value.plan?.business_control as { source_digest?: unknown } | undefined
  const sourceDigest = business?.source_digest
  if ((item.operation === 'create' || business) && !digest(sourceDigest)) {
    return '预览缺少受控实例来源摘要，请重新预览；本项不会执行。'
  }
  return { ...base, model_selection: selected, expected_model_policy_hash: hash, port,
    ...(value.provider_config_sha256 ? { expected_provider_config_sha256: value.provider_config_sha256 } : {}),
    ...(typeof sourceDigest === 'string' ? { expected_source_digest: sourceDigest } : {}) }
}

function reloadWithConfirmation(item: ActionRequest, result: OperationPreview, value: Preview, base: ActionRequest): Confirmation {
  const asset = value.plan?.current_asset_digest, generation = value.plan?.generation_digest
  if (result.name !== item.name || value.name !== item.name || value.operation !== 'reload'
    || !digest(asset) || !digest(generation) || !policyHash(value.model_policy_hash)) {
    return '预览未核实目标、资产或运行代次，请刷新后重新预览；本项不会执行。'
  }
  return { ...base, expected_asset_digest: asset, expected_generation_digest: generation, expected_model_policy_hash: value.model_policy_hash }
}

function confirmAction(item: ActionRequest, result: OperationPreview, value: Preview): Confirmation {
  const operation = item.operation, source = value.plan?.source_id ?? value.source_id
  if (typeof source !== 'string' || !source || operation === 'create' && source !== item.source) {
    return operation === 'create' ? '实际预览来源与所选来源不一致，请重新选择。' : '预览缺少实例来源，请刷新后重新预览。'
  }
  const missing = value.plan?.missing_env_names
  if (Array.isArray(missing) && missing.length) return '缺少必需的运行环境变量（' + missing.join('、') + '），请补齐配置后重新预览。'
  const launchDigest = value.plan?.launch_digest
  const base = { ...item, expected_source_id: source }
  const launch = { ...base, ...(digest(launchDigest) ? { expected_launch_digest: launchDigest } : {}) }
  switch (operation) {
    case 'create':
    case 'start':
    case 'restart':
      return launchWithConfirmation(item, value, launch)
    case 'reload':
      return reloadWithConfirmation(item, result, value, launch)
    case 'stop': {
      const state = instanceState(value.observed_state)
      return state === 'unknown' || !value.observed_at ? '预览缺少当前实例状态，请重新预览；本项不会执行。' : { ...base, expected_state: state }
    }
    default:
      return value.instance_id ? { ...base, expected_instance_id: value.instance_id } : '预览缺少实例标识，请重新预览。'
  }
}

export function confirmInstancePreviews(items: ActionRequest[], previews: OperationPreview[]) {
  const frozen: ActionRequest[] = []
  const skipped: Receipt[] = []
  const shown = previews.map((result, index) => {
    const item = items[index]
    if (!result.ok || !result.value) {
      skipped.push({ ...item, ok: false, status: 'not_dispatched', error: result.error || { message: '预览失败' } })
      return result
    }
    const approved = confirmAction(item, result, result.value)
    if (typeof approved === 'string') {
      const error = { message: approved }
      skipped.push({ ...item, ok: false, status: 'not_dispatched', error })
      return { ...result, ok: false, error }
    }
    frozen.push(approved)
    return result
  })
  return { shown, frozen, skipped }
}
