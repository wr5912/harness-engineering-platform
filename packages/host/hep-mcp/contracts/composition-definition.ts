import type { CompositionConfig } from './composition-config.ts'
import type { CompositionExtension, CompositionStageContract } from './composition-runtime.ts'

import { RUN_ID_PATTERN } from './composition-queries.ts'

const legacyStageContract: CompositionStageContract = {
  input(config, runIdPattern) {
    if (config.kind === 'composite' || config.stage === 'collect') {
      return { key: 'incident_id', description: 'SOC 事件 ID，例如 INC-20261015-000001', pattern: '^INC-\\d{8}-\\d{6}$' }
    }
    return { key: 'run_id', description: '前序阶段返回的运行 ID', pattern: runIdPattern }
  },
  output: {
    properties: {
      run_id: { type: 'string' }, incident_id: { type: 'string' }, status: { type: 'string' }, phase_status: { type: 'string' },
      route: { type: 'string' }, judgement_id: { type: 'string' }, artifacts: { type: 'array', items: { type: 'object' } },
    },
    required: ['run_id', 'incident_id', 'status', 'phase_status', 'artifacts'],
  },
}

const stageContract = (extension?: CompositionExtension) => extension?.stageContract ?? legacyStageContract
export function compositionStageInput(config: CompositionConfig, extension?: CompositionExtension) {
  return stageContract(extension).input(config, RUN_ID_PATTERN)
}

const legacyAssetPattern = /^[1-9]\d*$/
const legacyAssetInput = {
  assetSchema: { type: 'string', description: 'SOC 正整数资产 ID，例如 9106', pattern: legacyAssetPattern.source },
  validateAsset(asset: string) {
    if (!legacyAssetPattern.test(asset) || !Number.isSafeInteger(Number(asset))) throw new Error('SOC 查询须填写有效的正整数资产 ID')
  },
}

export function compositionAssetInput(extension?: CompositionExtension) {
  return extension?.flow?.contract ?? legacyAssetInput
}

export function frozenWorkflowKey(config: Pick<CompositionConfig, 'workflow' | 'flowDigest'>) {
  return `${config.workflow}:${config.flowDigest}`
}

export function compositionBinding(config?: CompositionConfig, extension?: CompositionExtension) {
  return config && extension?.resolveComposition?.(config)
}

export function compositionRuntime(config?: CompositionConfig, extension?: CompositionExtension) {
  return compositionBinding(config, extension)?.runtime ?? extension
}

export function compositionWorkflow(config: CompositionConfig, extension?: CompositionExtension) {
  if (!config.workflow) return undefined
  const resolved = compositionBinding(config, extension)
  if (resolved) return resolved.workflow
  if (config.flowDigest) return extension?.frozenWorkflows?.get(frozenWorkflowKey(config))
  return extension?.workflows?.[config.workflow]
}

export function compositionInputSchema(config?: CompositionConfig, extension?: CompositionExtension): Record<string, any> {
  const resolved = compositionBinding(config, extension)
  if (resolved) return resolved.contract.inputSchema
  if (config?.workflow) {
    const workflow = compositionWorkflow(config, extension)
    if (!workflow) throw new Error(`工作流尚未装载：${config.workflow}`)
    return workflow.inputSchema
  }
  if (config?.kind) {
    const { key, description, pattern } = compositionStageInput(config, extension)
    return { type: 'object', properties: { [key]: { type: 'string', description, pattern } }, required: [key], additionalProperties: false }
  }
  const schema = compositionDefinition.inputSchema
  const asset = config?.flow && compositionAssetInput(extension).assetSchema
  return asset ? { ...schema, properties: { ...schema.properties, asset } } : schema
}

export function compositionReadonly(config?: CompositionConfig) { return config?.readonly ?? (!config?.kind || Boolean(config.workflow)) }

export function compositionOutputSchema(config?: CompositionConfig, extension?: CompositionExtension): Record<string, any> {
  const resolved = compositionBinding(config, extension)
  if (resolved) return resolved.contract.outputSchema
  if (config?.workflow) {
    const workflow = compositionWorkflow(config, extension)
    if (config.flowDigest && !workflow) throw new Error(`工作流尚未装载：${config.workflow}`)
    return workflow?.outputSchema ?? { type: 'object' }
  }
  if (!config?.kind) {
    const schema = compositionDefinition.outputSchema
    const properties = config?.flow && extension?.flow?.contract?.outputProperties
    return properties ? { ...schema, properties: { ...schema.properties, ...properties } } : schema
  }
  const output = stageContract(extension).output
  return { type: 'object', properties: {
    ...output.properties,
    trace: { type: 'array', items: { type: 'object' } },
    ...(config.kind === 'composite' ? { stepValues: { type: 'object', description: '已实际执行的子组合结果；全部跳过时为空，工具返回失败。' } } : {}),
  }, required: config.kind === 'composite' ? ['stepValues', 'trace'] : [...output.required, 'trace'] }
}

export const compositionDefinition = {
  schema_version: '1.0',
  readonly: true,
  inputSchema: {
    type: 'object',
    properties: {
      asset: { type: 'string', description: '资产 ID、主机名或 IP' },
      limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
    },
    required: ['asset'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      asset: { type: 'object' },
      alerts: { type: 'array', items: { type: 'object' } },
      alertSummary: { type: 'object', description: 'SOC 告警分组的查询范围、总分组数及总告警数；alerts 为首页分组' },
      trace: { type: 'array', items: { type: 'object' } },
    },
    required: ['asset', 'alerts', 'trace'],
  },
  upstream: {
    kind: 'openapi',
    operations: ['get_asset', 'list_alerts'],
  },
} as const
