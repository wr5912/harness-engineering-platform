import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { AssetOperations } from './assets.ts'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {} from './context.ts'
import type {} from './persistence-postgres.ts'
import type { TrainingRequestRepository } from '../../../store/compute-training.mts'
import { finalizeVariantGeneration, prepareVariantGeneration, recoverVariantRegistration, variantGenerationStatus, variantRecoveryStatus } from '../agents/variant-generation.ts'
import { programRoot } from '../workspace.ts'

export const name = 'hep-compute-variants'
export const inject = ['platformContext', 'platformAssets']

type TrainingAction = 'prepare' | 'submit' | 'status' | 'cancel' | 'readArtifact' | 'restore'
type NativeOptions = Record<string, string>
export function createComputeVariants(root: string, requests?: () => TrainingRequestRepository, program = programRoot(), access?: () => AssetOperations, signal?: AbortSignal) {
  function current() { signal?.throwIfAborted(); return access?.() }
  return {
    prepareGeneration(input: Parameters<typeof prepareVariantGeneration>[1], session: string) {
      current()?.resolveSource(input.parent_source_id)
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
      return createComputeVariants(scope.dataRoot, () => {
        if (!store) throw Object.assign(new Error('训练持久化服务未装载'), {code:'unavailable'})
        return store.trainingRequests()
      }, scope.programRoot, assets, active)
    },
  })
}
