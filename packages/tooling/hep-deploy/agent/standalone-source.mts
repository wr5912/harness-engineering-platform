import type { HarnessRuntime } from '../../../host/hep-assets/contracts/harness-runtime.ts'
import { nativeHarnessHome } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { isCodeOnlyModelRoute } from '../../../host/hep-evaluation/contracts/workflow-model-route.ts'

type Version = { profile?: unknown; variant_id?: unknown; harness_schema_version?: unknown; harness_runtime?: HarnessRuntime }

export function assertStandaloneVersionSupported(source: Version) {
  const runtime = source.harness_runtime
  const bindings = runtime?.model_bindings
  const roles = Object.keys(runtime?.role_instructions ?? {})
  const main = bindings?.main
  if (isCodeOnlyModelRoute(main)) {
    if ((source.profile ?? 'web') === 'web' && source.variant_id && main?.reasoningEffort === 'off'
      && !roles.length && !Object.keys(bindings?.presets ?? {}).length) return main
    throw Error('低算力独立包仅支持 Web 变体的本机主路由，须关闭推理且不含额外角色投影。其他形态请使用平台实例。')
  }
  if (source.profile !== 'sdk' && (bindings || roles.length) && nativeHarnessHome(source.harness_schema_version) !== 'dsh-home') {
    throw Error('Web 独立运行的角色模型绑定和角色指令需要原生 dsh-home Profile。')
  }
}

export function codeOnlyPatch(main: NonNullable<HarnessRuntime['model_bindings']>['main']) {
  return [{ id: 'agent-default-model', config: main },
    ...['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai'].map(id => ({ id, disabled: true }))]
}
