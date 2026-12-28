import type { CompositionConfig } from '../contracts/composition-config.ts'
import type { CompositionWorkflow, LfxBundle, Soc, WorkflowContext, WorkflowPreparation } from '../contracts/composition-runtime.ts'
import { validateWorkflowArtifacts } from '../contracts/workflow-artifacts.ts'
import { callLfxPythonMcp, openLfxCallbacks } from './lfx-callback-server.ts'
import { serverFetch } from './http.ts'
import type { LfxPythonHook } from '../contracts/lfx-python-assets.ts'
import { lfxWorker } from './lfx-worker.ts'
import { callLfxSourceMetadata } from './lfx-source-catalog.ts'

async function runHook(bundle: LfxBundle, hook: LfxPythonHook, input: Record<string, any>, config: CompositionConfig,
  context: object, signal: AbortSignal, callback: (value: any, requestSignal: AbortSignal) => Promise<unknown>,
  preparation?: WorkflowPreparation) {
  signal.throwIfAborted()
  const host = await lfxWorker.ensure()
  const session = await openLfxCallbacks(callback)
  try {
    const response = await serverFetch(host.url + '/hep/hooks', {
      method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-api-key': host.key, 'x-hep-run': '1' },
      body: JSON.stringify({ hep_context: { bundle, hook, input, config, context, callback: session.url, token: session.token,
        session_scoped: preparation?.sessionScoped === true, caller_model: preparation?.callerModel } }),
    })
    const receipt = await response.json().catch(() => null) as { value?: unknown; error?: string } | null
    if (!response.ok || !receipt || !Object.hasOwn(receipt, 'value')) {
      throw new Error(session.failure ?? receipt?.error ?? `LFX Python ${hook} 失败（HTTP ${response.status}）`)
    }
    return receipt.value
  } finally { await session.close() }
}

export async function prepareLfxPython(bundle: LfxBundle, input: Record<string, any>, config: CompositionConfig, signal: AbortSignal,
  invoke: Soc, preparation?: WorkflowPreparation) {
  const connection_fingerprints = Object.fromEntries(
    Object.values(config.connections ?? {}).map(id => [id, invoke.fingerprint?.(id)]),
  )
  const shared = { connection_fingerprints }
  const controller = new AbortController()
  const context: Pick<WorkflowContext, 'shared' | 'signal' | 'call'> = {
    shared, signal: AbortSignal.any([signal, controller.signal]), call: preparation?.call ?? (fn => fn()),
  }
  try {
    const value = await runHook(bundle, 'prepare', input, config, shared, context.signal, async (request, signal) => {
      const caller = { ...context, signal: AbortSignal.any([context.signal, signal]) }
      if (request.action === 'invoke') return callLfxPythonMcp(config, caller, invoke, request)
      if (request.action === 'describe-operation' || request.action === 'source-catalog') return callLfxSourceMetadata(config, caller, invoke, request)
      throw new Error('未知 LFX Python 受理回调')
    }, preparation)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('LFX Python 受理钩子需要返回冻结输入对象')
    for (const [id, fingerprint] of Object.entries(connection_fingerprints)) {
      if (invoke.fingerprint?.(id) !== fingerprint) throw new Error('准备期间连接已变化，请重新提交')
    }
    return { ...value, ...shared }
  } finally { controller.abort() }
}

export async function collectLfxPythonArtifacts(bundle: LfxBundle, result: Record<string, any>,
  context: NonNullable<Parameters<NonNullable<CompositionWorkflow['artifacts']>>[1]>) {
  const shared = { ...context.shared, lfxBundle: undefined }
  const value = await runHook(bundle, 'artifacts', result, context.config, { shared, runId: context.runId }, AbortSignal.timeout(120_000),
    async () => { throw new Error('LFX Python 产物生成阶段不能调用上游') })
  return validateWorkflowArtifacts(value)
}
