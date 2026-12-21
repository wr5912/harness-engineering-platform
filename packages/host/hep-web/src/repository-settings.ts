import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import {
  businessRepositoryInfo, businessRepositoryLocation, businessRepositoryReceipt, prepareBusinessCheckout, previewBusinessRepository,
  publishBusinessCheckout, type BusinessRepositoryRequest, type BusinessRepositoryPlan,
} from '@harness-engineering-platform/hep-assets/business-repository'
import { verifyBusinessCatalog, verifyBusinessImports } from '@harness-engineering-platform/hep-assets/source'
import { authenticatedManagementUser, authenticatedPrimaryAdministrator } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { allocatePublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { declaredBusinessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'

const previewLifetime = 5 * 60_000
type Peer = Parameters<ConnectionRpcHandler>[3]
type Pending = { token: string; actor: string; peer: Peer; expires: number; input: BusinessRepositoryRequest; plan: BusinessRepositoryPlan }

function record(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('业务仓接入请求包含无效参数')
  }
  return value as Record<string, unknown>
}

function selection(value: unknown): BusinessRepositoryRequest {
  const input = record(value, ['url', 'baseBranch', 'personalBranch', 'credentialRef'])
  if (typeof input.url !== 'string' || input.url.length > 1024 || typeof input.baseBranch !== 'string'
    || input.baseBranch.length > 256 || [input.personalBranch, input.credentialRef].some(value => value !== undefined
      && (typeof value !== 'string' || value.length > 256))) throw new Error('请核对业务远端、分支和凭据引用')
  return input as BusinessRepositoryRequest
}

function assertLiveBinding(data: string) {
  const { target } = businessRepositoryLocation(data)
  const declared = declaredBusinessAgentsRoot(data)
  if (declared && declared !== target) throw new Error('平台的实际业务仓绑定与工作区目录合同不一致')
}

async function repositorySettingsStatus(data: string, payload: unknown, writable: boolean) {
  record(payload, [])
  assertLiveBinding(data)
  const info = await businessRepositoryInfo(data)
  return { ...info, credentialRef: writable ? info.credentialRef : '', writable }
}

async function applyRepository(data: string, pending: Pending, signal: AbortSignal, authorize: () => void) {
  assertLiveBinding(data)
  const plan = await previewBusinessRepository(data, pending.input, pending.actor, signal)
  if (JSON.stringify(plan) !== JSON.stringify(pending.plan)) throw new Error('业务仓来源或工作树在预览后变化，请重新预览')
  authorize()
  const scratch = allocatePublicationScratch(plan.owner, { deferCollection: true })
  try {
    const checkout = await prepareBusinessCheckout(plan, join(scratch.path, 'business'), signal)
    verifyBusinessCatalog(data, checkout)
    verifyBusinessImports(data, checkout)
    await publishBusinessCheckout(data, data, plan, checkout, { signal, authorize })
    return businessRepositoryReceipt(plan)
  } finally { scratch.close() }
}

export function createRepositorySettingsHandler(data: string, onApplied: () => void): ConnectionRpcHandler {
  let pending: Pending | undefined
  let applying = false

  return async (endpoint, payload, signal, peer) => {
    const user = authenticatedManagementUser(peer)
    if (!user) return failure('forbidden', '业务仓设置需要已认证的平台账号')
    const actor = authenticatedPrimaryAdministrator(peer)
    const operationSignal = AbortSignal.any([signal, peer.signal])
    const authorize = () => {
      operationSignal.throwIfAborted()
      if (!actor || authenticatedPrimaryAdministrator(peer) !== actor) throw new Error('主管理员授权已失效，请重新登录')
      assertLiveBinding(data)
    }
    try {
      if (endpoint === 'status') {
        return { ok: true, value: await repositorySettingsStatus(data, payload, Boolean(actor)) }
      }
      if (!actor) return failure('forbidden', '业务仓接入需要主管理员直接登录')
      if (applying) return failure('conflict', '业务仓接入正在执行，请等待结果')
      if (endpoint === 'preview') {
        pending = undefined
        const input = selection(payload)
        authorize()
        const plan = await previewBusinessRepository(data, input, actor, operationSignal)
        authorize()
        const token = randomUUID()
        pending = { token, input, plan, peer, actor, expires: Date.now() + previewLifetime }
        return { ok: true, value: { ...businessRepositoryReceipt(plan), token, action: plan.occupancy === 'existing' ? 'adopt' : 'clone' } }
      }
      if (endpoint !== 'apply') return failure('not_found', '未知的业务仓设置操作')
      const { token } = record(payload, ['token'])
      if (!pending || pending.peer !== peer || pending.actor !== actor || pending.token !== token || pending.expires <= Date.now()) {
        return failure('conflict', '业务仓预览无效或已过期，请重新预览')
      }
      const request = pending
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
