import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { AssetOperations } from '@harness-engineering-platform/hep-assets'
import { createAgentRpc, failure, ok, rootOf, RpcError } from '@harness-engineering-platform/hep-assets/asset-rpc'
import { readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { managedRpc } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import type {} from '@harness-engineering-platform/hep-context'
import type {} from '@harness-engineering-platform/hep-context/platform-web'
import { programPackageEntry } from '@harness-engineering-platform/hep-context/program-io'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import type {} from '@harness-engineering-platform/hep-evaluation'
import type { InstanceVariantSource } from '@harness-engineering-platform/hep-instances/variant-sources'
import type { PlatformPersistence } from '@harness-engineering-platform/hep-persistence-postgres/service'
import type {} from '@harness-engineering-platform/hep-persistence-postgres'
import {
  businessVariantPath,
  finalizeVariantGeneration,
  prepareVariantGeneration,
  recoverVariantRegistration,
  variantGenerationStatus,
  variantRecoveryStatus,
  verifyVariantAssets,
  type AuthorizeRecoverySession,
} from '@harness-engineering-platform/hep-compute-variants/variant-generation'
import { businessVariantList, businessVariantRuntime, registerBusinessVariant, renameBusinessVariant } from '@harness-engineering-platform/hep-compute-variants/variants'
import type { TrainingProvider } from '../contracts/training-provider.ts'
import { createTrainingServersHandler } from '../contracts/training-servers.ts'
export { variantGenerationInput } from '@harness-engineering-platform/hep-compute-variants/variant-generation'

export const name = 'hep-compute-variants'
export const inject = ['platformContext', 'platformAssets']

type TrainingAction = 'prepare' | 'submit' | 'status' | 'cancel' | 'readArtifact' | 'restore'
type TrainingRequestRepository = ReturnType<PlatformPersistence['trainingRequests']>
type NativeOptions = Record<string, string>
type GenerationInput = Parameters<typeof prepareVariantGeneration>[1]
type RunView = { run_id?: string; manifest?: { agent_id?: string; status?: string }; source?: { source_id?: string; source_ref?: string; candidate_sha256?: string } }
type ReadRun = (id: string) => Promise<unknown>
const trainingProvider = { owner: 'packages/host/hep-compute-variants', specifier: './training-provider',
  target: './contracts/training-provider.ts', historical: 'packages/host/hep-compute-variants/tools/kev-training-provider.mts', label: 'KEV 训练提供方' }

function requireParentRun(input: GenerationInput, id: string, value: unknown) {
  const run = value as RunView | undefined
  const parent = readBusinessIdentity(input.parent_source_id), source = readBusinessIdentity(run?.source?.source_id)
  if (!parent?.tag || run?.run_id !== id || run.manifest?.status !== 'completed' || run.manifest.agent_id !== input.agent_id
    || source?.id !== input.agent_id || source.variantId || source.tag && source.tag !== parent.tag
    || run.source?.source_ref !== 'git:' + parent.tag || run.source.candidate_sha256 !== input.parent_sha256) {
    throw Object.assign(new Error('代表 Run 未完成或与固定父版及资产摘要不一致'), { code: 'invalid_source' })
  }
}

interface VariantServices {
  requests?: () => TrainingRequestRepository
  program?: string
  access?: () => AssetOperations
  signal?: AbortSignal
  readRun?: ReadRun
  authorizeRecovery?: AuthorizeRecoverySession
}

export function createComputeVariants(root: string, { requests, program = programRoot(), access, signal, readRun, authorizeRecovery }: VariantServices = {}) {
  function current() { signal?.throwIfAborted(); return access?.() }
  function recoveryAccess(): AuthorizeRecoverySession {
    current()
    if (!authorizeRecovery) throw new RpcError('forbidden', '变体恢复须核对原始管理会话授权')
    return async (session, writable) => {
      await authorizeRecovery(session, writable)
      current()
    }
  }
  return {
    async prepareGeneration(input: GenerationInput, session: string) {
      current()?.resolveSource(input.parent_source_id)
      if (!readRun) throw Object.assign(new Error('评测服务当前不可用，无法核对代表 Run'), { code: 'evaluation_unavailable' })
      if (!Array.isArray(input.source_run_ids) || input.source_run_ids.length < 1 || input.source_run_ids.length > 50) throw new Error('生成前请选择代表 Run')
      for (const id of input.source_run_ids) requireParentRun(input, id, await readRun(id))
      signal?.throwIfAborted()
      return prepareVariantGeneration(root, input, session)
    },
    generationStatus(id: unknown, session: string) { current(); return variantGenerationStatus(root, id, session) },
    async recoveryStatus(input: Record<string, unknown>) { return variantRecoveryStatus(root, input, recoveryAccess(), signal) },
    async recoverRegistration(input: Record<string, unknown>, cancel?: AbortSignal) {
      return recoverVariantRegistration(root, input, recoveryAccess(), cancel ?? signal)
    },
    finalizeGeneration(input: Record<string, unknown>, session: string, cancel?: AbortSignal) {
      current(); return finalizeVariantGeneration(root, input, session, cancel ?? signal)
    },
    async training(action: TrainingAction, options: NativeOptions) {
      current()
      const entry = pathToFileURL(programPackageEntry(program, trainingProvider).file).href
      const provider: TrainingProvider = await import(entry)
      return provider.trainingOperation(action, root, options, requests?.(), signal)
    },
  }
}
export type ComputeVariants = ReturnType<typeof createComputeVariants>
type Peer = Parameters<ConnectionRpcHandler>[3]
export interface PlatformComputeVariants { forManagement(peer: Peer, signal: AbortSignal, authorizeRecovery?: AuthorizeRecoverySession): ComputeVariants }
declare module '@deepseek-ai/cordis' { interface Context { platformComputeVariants: PlatformComputeVariants } }

export function createComputeVariantRequest(assetRoot: string, onChange?: () => void): ConnectionRpcHandler {
  const root = rootOf(assetRoot)
  const trainingServers = createTrainingServersHandler(root)
  return createAgentRpc(async (endpoint, body, signal, peer) => {
    if (endpoint.startsWith('training-servers/')) return trainingServers(endpoint.slice('training-servers/'.length), body, signal, peer)
    switch (endpoint) {
      case 'compute-variants/list': return ok(businessVariantList(root, signal))
      case 'compute-variants/resolve': return ok(businessVariantPath(root, body))
      case 'compute-variants/register': {
        const value = await registerBusinessVariant(root, body, source => verifyVariantAssets(root, source, signal))
        onChange?.()
        return ok(value)
      }
      case 'compute-variants/rename': {
        const value = renameBusinessVariant(root, body)
        onChange?.()
        return ok(value)
      }
      default: return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
    }
  })
}

export function apply(ctx: Context) {
  const scope = ctx.platformContext.describe(), lifetime = new AbortController()
  const dataRoot = resolve(scope.dataRoot)
  let store: Context['platformPersistence'] | undefined
  let evaluation: Context['platformEvaluation'] | undefined
  ctx.inject(['platformEvaluation'], child => child.effect(() => {
    evaluation = child.platformEvaluation
    return () => { evaluation = undefined }
  }))
  ctx.inject(['platformPersistence'], child => child.effect(() => {
    store = child.platformPersistence
    return () => { store = undefined }
  }))
  ctx.effect(() => () => lifetime.abort(new Error('算力变体服务已卸载')))
  function sourceSignal(signal?: AbortSignal) {
    const active = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
    active.throwIfAborted()
    if (resolve(ctx.platformContext.describe().dataRoot) !== dataRoot) throw new Error('算力变体来源的工作区已变化')
    return active
  }
  ctx.provide('platformAssetVariantView', (signal?: AbortSignal) => ({
    variants: businessVariantList(dataRoot, sourceSignal(signal)).variants.map(({ source_id, agent_id, source_commit, variant_name }) =>
      ({ source_id, agent_id, source_commit, variant_name })),
  }))
  ctx.provide('platformInstanceVariantSources', {
    dataRoot,
    list(signal?: AbortSignal): InstanceVariantSource[] {
      const active = sourceSignal(signal)
      return businessVariantList(dataRoot, active).variants.map((variant): InstanceVariantSource => {
        active.throwIfAborted()
        const source = { source_id: variant.source_id, agent_id: variant.agent_id, source_ref: `git:${variant.source_commit}` as const,
          variant_name: variant.variant_name, compute_tier: variant.compute_tier }
        try { return { ...source, ...businessVariantRuntime(dataRoot, variant) } }
        catch (error) { return { ...source, error: (error as Error).message } }
      })
    },
  })
  ctx.provide('platformComputeVariants', {
    forManagement(peer, signal, authorizeRecovery) {
      const active = AbortSignal.any([lifetime.signal, signal])
      const assets = () => { active.throwIfAborted(); return ctx.platformAssets.forManagement(peer, active) }
      assets()
      return createComputeVariants(scope.dataRoot, {
        program: scope.programRoot, access: assets, signal: active, authorizeRecovery,
        requests() {
          if (!store) throw Object.assign(new Error('训练持久化服务未装载'), { code: 'unavailable' })
          return store.trainingRequests()
        },
        async readRun(id) {
          if (!evaluation) throw Object.assign(new Error('评测服务当前不可用，无法核对代表 Run'), { code: 'evaluation_unavailable' })
          const result = await evaluation.request('runs/show', { run_id: id }, active, peer)
          if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
          return result.value
        },
      })
    },
  })
  ctx.inject(['platformWeb'], child => {
    const { notify } = child.platformWeb
    const handler = createComputeVariantRequest(dataRoot, () => notify(['agents', 'catalog']))
    const secured = managedRpc(dataRoot, notify, 'agents', handler)
    child.platformWeb.register(child, 'computeVariants', async (endpoint, payload, signal, peer) => {
      if (lifetime.signal.aborted) return failure(new RpcError('unavailable', '算力变体服务已卸载'))
      return secured(endpoint, payload, AbortSignal.any([signal, lifetime.signal]), peer)
    })
  })
}
