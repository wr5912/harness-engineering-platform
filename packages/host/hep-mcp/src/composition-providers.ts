import { compositionProviderReference, type CompositionConfig, type CompositionProviderReference } from '../contracts/composition-config.ts'
import { frozenWorkflowKey } from '../contracts/composition-definition.ts'
import type { CompositionProviderRegistration, CompositionProviderRegistry, CompositionProviderSelection, CompositionWorkflow } from '../contracts/composition-runtime.ts'

type Entry = CompositionProviderSelection & {
  scope: string; lfxWorkflows: ReadonlySet<string>; contractVersion: number; registrationId: number; ownerId: string; ownerGeneration: number
}
const identity = ({ namespace, id, version }: CompositionProviderReference) => `${namespace}/${id}@${version}`

function supports(entry: Entry, config: CompositionConfig) {
  const { runtime } = entry
  if (config.workflow) {
    if (config.engine === 'lfx') return entry.lfxWorkflows.has(config.workflow)
      && Boolean(runtime.lfxAdapter || runtime.loadFrozenWorkflow || runtime.frozenWorkflows?.has(frozenWorkflowKey(config)))
    const workflow = runtime.workflows?.[config.workflow]
    return typeof (config.kind === 'composite' ? workflow?.aggregate : workflow?.execute) === 'function'
  }
  if (config.kind === 'threat-stage') return Boolean(runtime.threat)
  if (config.flow) return Boolean(runtime.flow)
  return false
}

function captureWorkflow(workflow: CompositionWorkflow): CompositionWorkflow {
  return Object.freeze({ ...workflow, inputSchema: structuredClone(workflow.inputSchema), outputSchema: structuredClone(workflow.outputSchema),
    ...(workflow.components ? { components: Object.freeze({ ...workflow.components }) } : {}),
    ...(workflow.native ? { native: Object.freeze({ ...workflow.native, bundle: structuredClone(workflow.native.bundle) }) } : {}),
  })
}

export function createCompositionProviderRegistry(scope: string): CompositionProviderRegistry {
  const entries = new Map<string, Entry>()
  const digests = new Map<string, string>()
  const owners = new Map<string, number>()
  let nextRegistration = 0
  return {
    register(registration: CompositionProviderRegistration) {
      const reference = Object.freeze(compositionProviderReference(registration))
      const key = identity(reference)
      if (registration.contractVersion !== 1) throw new Error('组合提供方合同版本不受支持')
      if (typeof registration.ownerId !== 'string' || !registration.ownerId.trim()) throw new Error('组合提供方登记缺少所有者')
      if (entries.has(key)) throw new Error(`组合提供方 ${key} 已在当前工作区登记`)
      if (digests.has(key) && digests.get(key) !== reference.sourceDigest) throw new Error(`组合提供方 ${key} 的固定版本摘要不能替换`)
      if (registration.lfxWorkflows?.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(id))) throw new Error('组合提供方 LFX 能力声明无效')
      const { runtime, ownerId } = registration
      const { lfxAdapter, threat } = runtime
      const ownerGeneration = (owners.get(ownerId) ?? 0) + 1
      const entry = { reference, scope, ownerId, ownerGeneration, registrationId: ++nextRegistration, contractVersion: registration.contractVersion,
        lfxWorkflows: new Set(registration.lfxWorkflows), runtime: Object.freeze({ ...runtime, id: reference.id, sourceDigest: reference.sourceDigest,
          providerSnapshot: undefined, resolveComposition: undefined,
          ...(lfxAdapter ? { lfxAdapter: Object.freeze(Object.assign((...args: Parameters<typeof lfxAdapter>) => lfxAdapter(...args), lfxAdapter)) } : {}),
          ...(threat ? { threat: Object.freeze({ execute: threat.execute.bind(threat), inspect: threat.inspect.bind(threat), artifact: threat.artifact.bind(threat) }) } : {}),
          ...(runtime.flow ? { flow: Object.freeze({ ...runtime.flow }) } : {}),
          ...(runtime.workflows ? { workflows: Object.freeze(Object.fromEntries(Object.entries(runtime.workflows).map(([id, workflow]) => [id, captureWorkflow(workflow)]))) } : {}),
          ...(runtime.frozenWorkflows ? { frozenWorkflows: new Map([...runtime.frozenWorkflows].map(([id, workflow]) => [id, captureWorkflow(workflow)])) } : {}),
        }) }
      entries.set(key, entry)
      owners.set(ownerId, ownerGeneration)
      digests.set(key, reference.sourceDigest)
      return () => { if (entries.get(key) === entry) entries.delete(key) }
    },
    snapshot() {
      const snapshot = new Map(entries)
      const selected = ({ reference, runtime }: Entry): CompositionProviderSelection => ({ reference, runtime })
      return {
        list: () => [...snapshot.values()].map(({ reference, scope, ownerId, ownerGeneration, registrationId, contractVersion, lfxWorkflows, runtime }) => ({
          ...reference, scope, ownerId, ownerGeneration, registrationId, contractVersion, workflows: Object.keys(runtime.workflows ?? {}), lfxWorkflows: [...lfxWorkflows],
        })),
        select(config: CompositionConfig) {
          if (config.provider) {
            const key = identity(config.provider), entry = snapshot.get(key)
            if (entry?.reference.sourceDigest !== config.provider.sourceDigest || !supports(entry, config)) {
              throw new Error(`固定组合提供方 ${key} 或其能力未装载`)
            }
            return selected(entry)
          }
          const matches = [...snapshot.values()].filter(entry => supports(entry, config))
          if (matches.length > 1) throw new Error(`组合提供方冲突：${matches.map(entry => identity(entry.reference)).sort().join(', ')}，请选择固定版本`)
          return matches[0] && selected(matches[0])
        },
      }
    },
  }
}
