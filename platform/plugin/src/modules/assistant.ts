import type { Context } from '@deepseek-ai/cordis'
import type {} from '../mcp/manager.ts'
import type {} from '../plugins/context.ts'
import type { PlatformComputeVariants } from '../plugins/compute-variants.ts'
import { createAssistant } from '../assistant/index.ts'
import { compactAssistantHistory } from '../assistant/history-cache.ts'
import { createBrowserInspector } from '../assistant/browser.ts'
import { createDocumentReader } from '../assistant/documents.ts'
import { PLATFORM_DOMAINS, type PlatformDomain } from '../realtime/client.ts'
import { assistantMcp } from '../assistant/mcp.ts'
import { runtimeModule } from '../../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import { background, type PlatformModules } from './service.ts'

export const name = 'hep-assistant-tools'
export const inject = ['platformWeb', 'platformContext', 'sessionController', 'sessionQuery', 'sessionPersistence', 'sessions', 'sessionProjectionCache', 'tools', 'agents', 'sessionProjections', 'skills', 'attachments', 'fs']

export function apply(ctx: Context) {
  const modules: PlatformModules = ctx.platformWeb
  const { notify } = modules
  const { dataRoot: assetRoot } = ctx.platformContext
  const services = ctx as any
  let computeVariants: PlatformComputeVariants | undefined
  ctx.inject(['platformComputeVariants'], child => child.effect(() => {
    computeVariants = child.platformComputeVariants
    return () => { computeVariants = undefined }
  }))
  const assistant = createAssistant(assetRoot, modules.dispatch, {
    computeVariants: (peer, signal) => computeVariants?.forManagement(peer, signal),
    controller: services.sessionController,
    observeSession: (id, signal) => services.sessionQuery.observeSession(id, { signal, projectionMode: 'none' }),
    readDocument: createDocumentReader(assetRoot, services),
    sessionEvents: async (id, signal) => {
      signal.throwIfAborted()
      const snapshot = await services.sessionQuery.readSession(id)
      signal.throwIfAborted()
      if (snapshot.session?.id !== id || !Array.isArray(snapshot.events)) throw new Error('原生管理会话的阅读记录身份不一致')
      return snapshot.events
    },
    running: id => services.agents.get(id)?.status === 'running',
    record: async (session, type, value) => { const records = await runtimeModule('@deepseek-ai/dsh-session'); records.appendPluginRecord(session, type, value) },
    projections: services.sessionProjections, skills: services.skills,
    browser: createBrowserInspector(assetRoot, modules.dispatch), attachments: services.attachments,
    notify: (domains, ids) => notify(domains.filter((domain): domain is PlatformDomain => PLATFORM_DOMAINS.includes(domain as PlatformDomain)), ids),
  })
  ctx.inject(['platformMcp'], child => {
    child.effect(() => {
      assistant.setMcp(assistantMcp(child.platformMcp))
      return () => assistant.setMcp(undefined)
    })
  })
  modules.register(ctx, 'assistant', assistant.handler)
  ctx.effect(() => {
    const controller = new AbortController()
    const work = background(ctx, 'assistant', '助手历史缓存检查', async () => {
      const native = await runtimeModule('@deepseek-ai/dsh-session')
      const summary = await compactAssistantHistory(assetRoot, services, native.Session.fromRestore, controller.signal)
      ctx.logger('harness-platform').info('助手历史缓存检查：%o', summary)
    }, controller.signal)
    return async () => { controller.abort(); await work }
  })
  assistant.registerTools(services.tools)
  ctx.effect(() => () => assistant.dispose())
  ctx.on('session/event' as any, ((session: any) => notify(['assistant'], [session.id])) as any)
  ctx.on('agent/status' as any, ((event: any) => notify(['assistant'], [event.agent.id])) as any)
}
