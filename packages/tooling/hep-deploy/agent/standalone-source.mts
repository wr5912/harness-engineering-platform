import type { HarnessRuntime } from '../../../host/hep-assets/contracts/harness-runtime.ts'

export function assertStandaloneVersionSupported(source: { profile?: unknown; harness_runtime?: HarnessRuntime }): void {
  const runtime = source.harness_runtime
  if (source.profile !== 'sdk' && (runtime?.model_bindings || Object.keys(runtime?.role_instructions ?? {}).length)) {
    throw new Error('此版本包含角色模型绑定或角色指令，当前 Web 独立运行包尚未适配这些投影；请使用平台实例运行。')
  }
}
