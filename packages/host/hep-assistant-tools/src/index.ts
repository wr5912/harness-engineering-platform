import type { Context } from '@deepseek-ai/cordis'
import { background, type PlatformModules } from '@harness-engineering-platform/hep-web/host-services'
import type {} from '@harness-engineering-platform/hep-context'
import { authenticatedUser, canReadExistingManagementHistory } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import type { PlatformComputeVariants } from '@harness-engineering-platform/hep-compute-variants'
import { PLATFORM_DOMAINS, type PlatformDomain } from '@harness-engineering-platform/hep-web/realtime'
import { assistantToolNames, createAssistant } from './assistant.ts'
import { createBrowserInspector } from './browser.ts'
import { createDocumentReader } from './documents.ts'
import { prepareAssistantHistory } from './history-cache.ts'
import { assistantMcp } from './mcp.ts'
import { bindNativeSessionAccess, bindNativeTerminalAccess } from './native-session.ts'
import { bindNativeSessionDownloads } from './native-session-download.ts'
import { bindManagementExecution } from './management-execution.ts'

export const name = 'hep-assistant-tools'
export const inject = ['platformWeb', 'platformContext', 'webServer', 'sessionController', 'sessionQuery', 'sessionPersistence', 'sessionData', 'sessions', 'tools', 'agents', 'sessionProjections', 'skills', 'attachments', 'fs']

export async function apply(ctx: Context) {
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
    authenticatedUser,
    canReadExistingManagementHistory,
    recordAudit: event => modules.recordAudit(event),
    computeVariants: (peer, signal, authorizeRecovery) => computeVariants?.forManagement(peer, signal, authorizeRecovery),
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
    record: async (session, type, value) => { const records = await runtimeModule('@deepseek-ai/dsh-session-store'); records.appendPluginRecord(session, type, value) },
    projections: services.sessionProjections, skills: services.skills,
    browser: createBrowserInspector(assetRoot, modules.dispatch), attachments: services.attachments,
    notify: (domains, ids) => notify(domains.filter((domain): domain is PlatformDomain => PLATFORM_DOMAINS.includes(domain as PlatformDomain)), ids),
  })
  await assistant.ready
  await bindManagementExecution(ctx, assetRoot, agent => assistant.executionTaskId(agent.session), assistantToolNames)
  const rememberHistory = await bindNativeSessionAccess(ctx, assistant)
  await bindNativeTerminalAccess(ctx, assistant)
  bindNativeSessionDownloads(ctx, assistant.nativeSessionScope)
  ctx.provide('authorizeManagementTool', assistant.withToolAuthorization)
  ctx.inject(['platformMcp'], child => {
    child.effect(() => {
      assistant.setMcp(assistantMcp(child.platformMcp, modules.dispatch))
      return () => assistant.setMcp(undefined)
    })
  })
  modules.register(ctx, 'assistant', assistant.handler)
  ctx.effect(() => {
    const controller = new AbortController()
    const work = background(ctx, 'assistant', '助手历史投影准备', async () => {
      const summary = await prepareAssistantHistory(assetRoot, ctx, controller.signal, rememberHistory)
      ctx.logger.info('助手历史投影准备：%o', summary)
    }, controller.signal)
    return async () => { controller.abort(); await work }
  })
  assistant.registerTools(services.tools)
  ctx.effect(() => () => assistant.dispose())
  ctx.on('session/event' as any, ((session: any, event: any) => {
    if (event.type === 'turn/end') assistant.finishTurn(session.id, session.snapshotEvents())
    notify(['assistant'], [session.id])
  }) as any)
  ctx.on('agent/status' as any, ((event: any) => notify(['assistant'], [event.agent.id])) as any)
}
