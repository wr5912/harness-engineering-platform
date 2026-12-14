/** 业务实例的模型调用边界。实例 Patch 传入预览时当前 DSH 目录中的业务可用模型身份。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { runtimeModule } from '../../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import { getBusinessControl } from '../business-control/core.ts'
import { MODEL_DELIVERY_RECEIPT, hasPositiveTokenUsage, normalizeTokenUsage, type ModelDeliveryReceipt } from '../evaluation/model-attempts.ts'

export const name = 'harness-model-runtime'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [MODEL_DELIVERY_RECEIPT]: ModelDeliveryReceipt
  }
}

const runtimeManifest = '/opt/dsh/apps/cli/package.json'
const analysisWorkspace = '/work/evaluation-run'
const runtimeAnchor = existsSync(runtimeManifest) ? runtimeManifest : undefined
const [nativeLlm, nativeSession] = await Promise.all([
  runtimeModule<typeof import('@deepseek-ai/dsh-llm')>('@deepseek-ai/dsh-llm', runtimeAnchor),
  runtimeModule<typeof import('@deepseek-ai/dsh-session-store')>('@deepseek-ai/dsh-session-store', runtimeAnchor),
]).catch(() => [undefined, undefined] as const)

interface ModelIdentity { provider: string; model: string }
interface ModelRuntimeConfig {
  agentId: string; allowed: ModelIdentity[]; localRoutes?: ModelIdentity[]; assetRoot?: string; observationOnly?: boolean
}
type ModelDeliveryCapture = { sessionId: string; count: number; delivery?: { session: Session; seq: number } }
type ModelRuntimeContext = {
  on: (event: string, listener: (...args: any[]) => any) => void
  logger?: { warn(message: string): void }
}

export function assertModelAllowed(config: ModelRuntimeConfig, request: ModelIdentity): void {
  if (![...config.allowed, ...(config.localRoutes ?? [])].some(item => item.provider === request.provider && item.model === request.model)) {
    throw Object.assign(new Error(`业务智能体 ${config.agentId} 当前不可使用模型 ${request.provider}/${request.model}；请核对平台“设置 → 模型”的目录与实例模型设置。`), { code: 'MODEL_ROUTE_NOT_ALLOWED' })
  }
}

export function apply(ctx: ModelRuntimeContext, config: ModelRuntimeConfig): void {
  if (!config || typeof config.agentId !== 'string' || !Array.isArray(config.allowed)
    || (config.assetRoot !== undefined && (typeof config.assetRoot !== 'string' || !config.assetRoot))
    || (config.localRoutes !== undefined && !Array.isArray(config.localRoutes))
    || (config.observationOnly !== undefined && typeof config.observationOnly !== 'boolean')
    || (config.observationOnly === true && (config.assetRoot !== undefined || config.allowed.length > 0 || config.localRoutes !== undefined))
    || [...config.allowed, ...(config.localRoutes ?? [])].some(item => !item || typeof item.provider !== 'string' || typeof item.model !== 'string')) {
    throw new Error('业务实例模型目录配置无效')
  }
  if (config.observationOnly === true && process.cwd() !== analysisWorkspace)
    throw new Error('模型纯观察模式仅适用于独立评审运行目录')
  const activeDelivery = new AsyncLocalStorage<ModelDeliveryCapture | undefined>()
  const verifyNativeRequest = nativeLlm?.isAgentLoopRequest, saveNativeReceipt = nativeSession?.appendPluginRecord
  if (typeof verifyNativeRequest !== 'function' || typeof saveNativeReceipt !== 'function')
    ctx.logger?.warn('当前 DSH 缺少原生计量扩展点；已采集水位的归属保持未知。')
  else ctx.on('session/event', (session: Session, event: { type: string; seq: number }) => {
    const capture = activeDelivery.getStore()
    if (!capture || capture.sessionId !== session.id || event.type !== 'session-log-deepseek/delivery-accepted') return
    // 原生水位由同一次异步 Provider dispatch 发布，不以时间窗或相邻 Step 猜测归属。
    capture.count++
    capture.delivery = { session, seq: Number(event.seq) }
  })
  ctx.on('llm/stream', (async function* (request: GenerateOptions, next: () => AsyncIterable<StreamChunk>) {
    // 独立复核由评测驱动核对固定路由；这里仅补充原生请求计量。
    if (config.observationOnly !== true) assertModelAllowed(config, request)
    if (config.assetRoot && config.localRoutes?.some(item => item.provider === request.provider && item.model === request.model)) {
      if (!request.sessionId) throw Object.assign(new Error('业务本地模型路由缺少当前 Session'), { code: 'MODEL_SESSION_MISSING' })
      const control = getBusinessControl(config.assetRoot)
      const context = control.contextForSession(request.sessionId)
      if (!context) throw Object.assign(new Error('业务本地模型路由缺少受信 Session 归属'), { code: 'MODEL_SESSION_UNTRUSTED' })
      control.assert(context, 'agent:access')
      if (context.identity?.evidence.method === 'anonymous') throw Object.assign(new Error('访客尚未获准使用业务本地模型路由'), { code: 'MODEL_VISITOR_NOT_AUTHORIZED' })
    }
    const capture = request.sessionId && verifyNativeRequest?.(request)
      ? { sessionId: request.sessionId, count: 0 } as ModelDeliveryCapture : undefined
    if (!capture && !activeDelivery.getStore()) { yield* next(); return }
    // 嵌套的手写或辅助请求必须遮蔽外层采集，只有原生 Loop 请求可关联主响应。
    const stream = activeDelivery.run(capture, () => next()[Symbol.asyncIterator]())
    let supplierUsage: Extract<StreamChunk, { type: 'usage' }>['usage'] | undefined
    for await (const chunk of { [Symbol.asyncIterator]: (): AsyncIterator<StreamChunk> => ({
      next: () => activeDelivery.run(capture, () => stream.next()),
      return: () => activeDelivery.run(capture, () => stream.return?.() ?? Promise.resolve({ done: true, value: undefined })),
    }) }) {
      if (capture && chunk?.type === 'usage') supplierUsage = chunk.usage
      yield chunk
    }
    if (capture?.count !== 1 || !capture.delivery || !hasPositiveTokenUsage(supplierUsage)) return
    const usage = normalizeTokenUsage(supplierUsage)
    if (!usage || usage.input === null || usage.total === null) return
    try {
      saveNativeReceipt?.(capture.delivery.session, MODEL_DELIVERY_RECEIPT, { delivery_seq: capture.delivery.seq,
        provider: request.provider, model: request.model, usage: { input: usage.input, output: usage.output, total: usage.total } })
    } catch {
      ctx.logger?.warn('无法保存模型计量关联凭据；该请求的日志回执归属仍为未知。')
    }
  }) as any)
}
