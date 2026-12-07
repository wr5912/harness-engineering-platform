import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { AssetOperations } from './assets.ts'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {} from './context.ts'
import type {} from '../modules/evaluation.ts'
import { readBusinessIdentity } from '../business-identity.ts'
import type {} from './persistence-postgres.ts'
import type { TrainingRequestRepository } from '../../../store/compute-training.mts'
import { finalizeVariantGeneration, prepareVariantGeneration, recoverVariantRegistration, variantGenerationStatus, variantRecoveryStatus } from '../agents/variant-generation.ts'
import { programRoot } from '../workspace.ts'

export const name = 'hep-compute-variants'
export const inject = ['platformContext', 'platformAssets']

type TrainingAction = 'prepare' | 'submit' | 'status' | 'cancel' | 'readArtifact' | 'restore'
type NativeOptions = Record<string, string>
type GenerationInput = Parameters<typeof prepareVariantGeneration>[1]
type RunView = { run_id?: string; manifest?: { agent_id?: string; status?: string }; source?: { source_id?: string; source_ref?: string; candidate_sha256?: string } }
type ReadRun = (id: string) => Promise<unknown>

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
}

export function createComputeVariants(root: string, { requests, program = programRoot(), access, signal, readRun }: VariantServices = {}) {
  function current() { signal?.throwIfAborted(); return access?.() }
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
    recoveryStatus(input: Record<string, unknown>) { current(); return variantRecoveryStatus(root, input) },
    recoverRegistration(input: Record<string, unknown>, cancel?: AbortSignal) {
      current(); return recoverVariantRegistration(root, input, cancel ?? signal)
    },
    finalizeGeneration(input: Record<string, unknown>, session: string, cancel?: AbortSignal) {
      current(); return finalizeVariantGeneration(root, input, session, cancel ?? signal)
    },
    async training(action: TrainingAction, options: NativeOptions) {
      current()
      const entry = pathToFileURL(join(program, 'runtime/research/kev-training-provider.mts')).href
      const provider = await import(entry) as typeof import('../../../../runtime/research/kev-training-provider.mts')
      return provider.trainingOperation(action, root, options, requests?.(), signal)
    },
  }
}
export type ComputeVariants = ReturnType<typeof createComputeVariants>
type Peer = Parameters<ConnectionRpcHandler>[3]
export interface PlatformComputeVariants { forManagement(peer: Peer, signal: AbortSignal): ComputeVariants }
declare module '@deepseek-ai/cordis' { interface Context { platformComputeVariants: PlatformComputeVariants } }

export function apply(ctx: Context) {
  const scope = ctx.platformContext.describe(), lifetime = new AbortController()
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
  ctx.provide('platformComputeVariants', {
    forManagement(peer, signal) {
      const active = AbortSignal.any([lifetime.signal, signal])
      const assets = () => { active.throwIfAborted(); return ctx.platformAssets.forManagement(peer, active) }
      assets()
      return createComputeVariants(scope.dataRoot, {
        program: scope.programRoot, access: assets, signal: active,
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
}
