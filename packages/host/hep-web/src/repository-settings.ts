import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import {
  businessRepositoryInfo, businessRepositoryLocation, businessRepositoryReceipt, prepareBusinessCheckout, previewBusinessRepository,
  publishBusinessCheckout, type BusinessRepositoryId, type BusinessRepositoryRequest, type BusinessRepositoryPlan,
} from '@harness-engineering-platform/hep-assets/business-repository'
import { verifyBusinessCatalog, verifyBusinessImports } from '@harness-engineering-platform/hep-assets/source'
import { authenticatedDeveloper, authenticatedManagementUser, authenticatedPrimaryAdministrator } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { developerRepositoryCommand } from '@harness-engineering-platform/hep-assets/developer-repositories'
import { platformDeveloper } from '@harness-engineering-platform/hep-context/platform-account-store'
import { businessPluginRepositoryId } from '@harness-engineering-platform/hep-context/business-plugin-source'
import { allocatePublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { declaredBusinessAgentsRoot, managerWorkspaceRoot } from '@harness-engineering-platform/hep-context/workspace'

const previewLifetime = 5 * 60_000
type Peer = Parameters<ConnectionRpcHandler>[3]
type Pending = { token: string; actor: string; peer: Peer; expires: number; input: BusinessRepositoryRequest; plan: BusinessRepositoryPlan }

function activePreview(pending: Pending | undefined, token: unknown, actor: string, peer: Peer) {
  if (pending?.peer === peer && pending.actor === actor && pending.token === token && pending.expires > Date.now()) return pending
}

function record(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('业务仓接入请求包含无效参数')
  }
  return value as Record<string, unknown>
}

function repositoryId(value: unknown): BusinessRepositoryId {
  if (value === undefined || value === 'business-agents') return 'business-agents'
  if (value === businessPluginRepositoryId) return value
  throw new Error('请选择业务智能体仓库或业务插件仓库')
}

function selection(value: unknown) {
  const { repositoryId: requested, ...input } = record(value, ['repositoryId', 'url', 'baseBranch', 'credentialRef'])
  if (typeof input.url !== 'string' || input.url.length > 1024 || typeof input.baseBranch !== 'string'
    || input.baseBranch.length > 256 || input.credentialRef !== undefined && (typeof input.credentialRef !== 'string' || input.credentialRef.length > 256)) {
    throw new Error('请核对业务远端、分支和凭据引用')
  }
  return { id: repositoryId(requested), input: input as BusinessRepositoryRequest }
}

function assertLiveBinding(data: string, id: BusinessRepositoryId) {
  const { target } = businessRepositoryLocation(data, id)
  const actual = id === businessPluginRepositoryId ? managerWorkspaceRoot(data) : declaredBusinessAgentsRoot(data)
  const expected = id === businessPluginRepositoryId ? dirname(target) : target
  if (actual && actual !== expected) throw new Error('平台的实际业务仓绑定与工作区目录合同不一致')
}

async function repositorySettingsStatus(data: string, payload: unknown, writable: boolean) {
  const id = repositoryId(record(payload, ['repositoryId']).repositoryId)
  assertLiveBinding(data, id)
  const info = await businessRepositoryInfo(data, id)
  return { ...info, credentialRef: writable ? info.credentialRef : '', writable }
}

async function prepareRepositoryPreview(data: string, payload: unknown, actor: string, peer: Peer, signal: AbortSignal, authorize: () => void) {
  const { id, input } = selection(payload)
  authorize()
  assertLiveBinding(data, id)
  const plan = await previewBusinessRepository(data, input, actor, signal, id)
  authorize()
  const token = randomUUID()
  const pending = { token, input, plan, peer, actor, expires: Date.now() + previewLifetime }
  return { pending, value: { ...businessRepositoryReceipt(plan), token, action: plan.occupancy === 'existing' ? 'adopt' : 'clone' } }
}

async function applyRepository(data: string, pending: Pending, signal: AbortSignal, authorize: () => void) {
  const id = pending.plan.id
  assertLiveBinding(data, id)
  const plan = await previewBusinessRepository(data, pending.input, pending.actor, signal, id)
  if (JSON.stringify(plan) !== JSON.stringify(pending.plan)) throw new Error('业务仓来源或工作树在预览后变化，请重新预览')
  authorize()
  const scratch = allocatePublicationScratch(plan.owner, { deferCollection: true })
  try {
    const checkout = await prepareBusinessCheckout(plan, join(scratch.path, 'business'), signal)
    if (id === 'business-agents') {
      verifyBusinessCatalog(data, checkout)
      verifyBusinessImports(data, checkout)
    }
    await publishBusinessCheckout(data, data, plan, checkout, { signal, authorize: () => { authorize(); assertLiveBinding(data, id) } })
    return businessRepositoryReceipt(plan)
  } finally { scratch.close() }
}

function developerInput(payload: unknown, action: string) {
  const input = record(payload, action === 'commit' ? ['repositoryId', 'message', 'paths'] : ['repositoryId'])
  if (input.message !== undefined && typeof input.message !== 'string'
    || input.paths !== undefined && (!Array.isArray(input.paths) || !input.paths.every(path => typeof path === 'string'))) {
    throw new Error('提交文件或说明无效')
  }
  return { id: repositoryId(input.repositoryId), message: input.message as string | undefined, paths: input.paths as string[] | undefined }
}

function developerHandler(data: string, onApplied: () => void): ConnectionRpcHandler {
  const active = new Set<BusinessRepositoryId>()
  return async (action, payload, signal, peer) => {
    const subject = authenticatedDeveloper(peer)
    if (!subject) return failure('forbidden', '开发操作需要已绑定个人分支的账号')
    if (!['status', 'commit', 'pull', 'sync-main', 'push', 'pr'].includes(action)) return failure('not_found', '未知的开发仓操作')
    try {
      const { id, ...input } = developerInput(payload, action)
      if (active.has(id)) return failure('conflict', '此业务仓已有操作正在进行')
      active.add(id)
      try {
        const value = await developerRepositoryCommand(data, subject, id, action, input, AbortSignal.any([signal, peer.signal]))
        if (['commit', 'pull', 'sync-main'].includes(action)) onApplied()
        return { ok: true, value }
      } finally { active.delete(id) }
    } catch (error) { return failure('business_repository_failed', error instanceof Error ? error.message : '开发仓操作失败') }
  }
}

export function createRepositorySettingsHandler(data: string, onApplied: () => void): ConnectionRpcHandler {
  let pending: Pending | undefined
  let applying = false
  const developer = developerHandler(data, onApplied)

  return async (endpoint, payload, signal, peer) => {
    if (endpoint.startsWith('developer/')) return developer(endpoint.slice('developer/'.length), payload, signal, peer)
    const user = authenticatedManagementUser(peer)
    if (!user) return failure('forbidden', '业务仓设置需要已认证的平台账号')
    const actor = authenticatedPrimaryAdministrator(peer)
    const operationSignal = AbortSignal.any([signal, peer.signal])
    const authorize = () => {
      operationSignal.throwIfAborted()
      if (!actor || authenticatedPrimaryAdministrator(peer) !== actor) throw new Error('主管理员授权已失效，请重新登录')
    }
    try {
      if (endpoint === 'status') {
        return { ok: true, value: await repositorySettingsStatus(data, payload, Boolean(actor) && !platformDeveloper(data)) }
      }
      if (!actor) return failure('forbidden', '业务仓接入需要主管理员直接登录')
      if (platformDeveloper(data)) return failure('forbidden', '个人开发项目已启用，请通过项目迁移流程变更 Git 来源')
      if (applying) return failure('conflict', '业务仓接入正在执行，请等待结果')
      if (endpoint === 'preview') {
        pending = undefined
        const preview = await prepareRepositoryPreview(data, payload, actor, peer, operationSignal, authorize)
        pending = preview.pending
        return { ok: true, value: preview.value }
      }
      if (endpoint !== 'apply') return failure('not_found', '未知的业务仓设置操作')
      const { token } = record(payload, ['token'])
      const request = activePreview(pending, token, actor, peer)
      if (!request) return failure('conflict', '业务仓预览无效或已过期，请重新预览')
      pending = undefined
      applying = true
      try {
        const value = await applyRepository(data, request, operationSignal, authorize)
        onApplied()
        return { ok: true, value }
      } finally { applying = false }
    } catch (error) {
      if (operationSignal.aborted) return failure('aborted', '业务仓接入已取消')
      return failure('business_repository_failed', error instanceof Error ? error.message : '业务仓接入失败')
    }
  }
}
