import type { HarnessRuntime } from '../../../host/hep-assets/contracts/harness-runtime.ts'
import { nativeHarnessHome } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { readCommittedBusinessVariant } from '../../../host/hep-compute-variants/contracts/declarations.ts'
import { isCodeOnlyModelBinding, isCodeOnlyModelRoute } from '../../../host/hep-evaluation/contracts/workflow-model-route.ts'

type Version = { profile?: unknown; variant_id?: unknown; harness_schema_version?: unknown; harness_runtime?: HarnessRuntime;
  agent_id?: string; business_repository?: string }

function isRegisteredLowCompute(source: Version) {
  if (typeof source.variant_id !== 'string' || !source.business_repository || !source.agent_id) return false
  return readCommittedBusinessVariant(source.business_repository, source.agent_id, source.variant_id)?.compute_tier === 'low'
}

export function assertStandaloneVersionSupported(source: Version) {
  const runtime = source.harness_runtime
  const bindings = runtime?.model_bindings
  const roles = Object.keys(runtime?.role_instructions ?? {})
  const main = bindings?.main
  if (isCodeOnlyModelRoute(main) || isRegisteredLowCompute(source)) {
    if ((source.profile ?? 'web') === 'web' && source.variant_id && isCodeOnlyModelBinding(main)
      && !roles.length && !Object.keys(bindings?.presets ?? {}).length) return main
    throw Error('低算力独立包需要 Web 变体将 main 绑定为 harness-code-only/workflow-v1、关闭推理，并使用单一主角色。其他形态请使用平台实例。')
  }
  if (source.profile !== 'sdk' && (bindings || roles.length) && nativeHarnessHome(source.harness_schema_version) !== 'dsh-home') {
    throw Error('Web 独立运行的角色模型绑定和角色指令需要原生 dsh-home Profile。')
  }
}

export function codeOnlyPatch(main: NonNullable<HarnessRuntime['model_bindings']>['main']) {
  return [{ id: 'agent-default-model', config: main },
    ...['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai'].map(id => ({ id, disabled: true }))]
}
