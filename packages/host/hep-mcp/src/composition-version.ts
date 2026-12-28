import { existsSync } from 'node:fs'
import { dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { compositionBinding, compositionInputSchema, compositionOutputSchema, compositionWorkflow } from '../contracts/composition-definition.ts'
import { compositionVersionId, findCompositionVersion, validatedLegacyContract, versionConfig, type Catalog, type CompositionConfig } from '../contracts/composition-catalog.ts'
import { compositionContractDigest, validateCompositionContract, type CompositionContract } from '../contracts/composition-contract.ts'
import { lfxDependencies, loadLfxBundle, persistLfxBundle } from './lfx-assets.ts'
import { resolvedLfxWorkflow } from './lfx-runtime.ts'
import { lfxDigest } from '../contracts/lfx-bundle-digest.ts'
import type { CompositionExtension, CompositionWorkflow, LfxBundle, ResolvedCompositionBinding } from '../contracts/composition-runtime.ts'
import { typedWorkflow } from './lfx-workflow-module.ts'
import { validateLfxPythonBundle } from '../contracts/lfx-python-assets.ts'
import { retireFrozenLfxBundle } from '../contracts/lfx-frozen-assets.ts'
import { frozenBundlePath } from '../contracts/lfx-source-lock.ts'

export type ResolvedComposition = ResolvedCompositionBinding & {
  config: CompositionConfig
  extension: CompositionExtension
  bundle?: LfxBundle
}

const noUpstream = async () => { throw new Error('解析编排定义期间禁止调用上游') }

function contractOf(inputSchema: unknown, outputSchema: unknown, responseMode?: 'complete'): CompositionContract {
  return validateCompositionContract({ schemaVersion: 1, inputSchema, outputSchema, responseMode: responseMode ?? 'accepted' })
}

function frozenContract(bundle: LfxBundle, declared: CompositionWorkflow | undefined, historical: CompositionContract | undefined, candidate: boolean) {
  if (bundle.schemaVersion === 2) {
    const contract = validateCompositionContract(bundle.contract)
    if (declared && compositionContractDigest(contractOf(declared.inputSchema, declared.outputSchema, declared.responseMode)) !== compositionContractDigest(contract)) {
      throw new Error('冻结 LFX 合同与包内执行模块不一致')
    }
    return contract
  }
  if (candidate && !bundle.typescript) return validateCompositionContract(bundle.flow.metadata?.hep?.contract)
  if (!declared) {
    if (!historical) throw new Error('缺少可核验的历史编排合同')
    return historical
  }
  const input = declared.inputSchema
  const output = declared.outputSchema
  if (!input) throw new Error('冻结 LFX 执行模块缺少输入 Schema')
  return contractOf(candidate ? input : { type: 'object', ...input },
    candidate ? output : { type: 'object', ...output }, declared.responseMode)
}

function assertLegacyRuntime(config: CompositionConfig, extension: CompositionExtension, workflow: CompositionWorkflow | undefined) {
  if ((config.flow && !extension.flow) || (config.kind === 'threat-stage' && !extension.threat)) throw new Error('业务组合扩展尚未装载')
  if ((config.kind === 'workflow' && !workflow?.execute) || (config.kind === 'composite' && config.workflow && !workflow?.aggregate)) {
    throw new Error(`工作流尚未装载：${config.workflow}`)
  }
}

function legacyBinding(config: CompositionConfig, catalog: Catalog, extension: CompositionExtension, published: boolean): ResolvedCompositionBinding {
  const workflow = compositionWorkflow(config, extension)
  const legacy = published ? validatedLegacyContract(findCompositionVersion(catalog, config)) : undefined
  if (published && (config.implementation || config.workflow || config.flow) && !legacy) throw new Error('缺少可核验的历史编排合同')
  assertLegacyRuntime(config, extension, workflow)
  const contractSource = published && !legacy ? undefined : extension
  const contract = legacy?.contract ?? contractOf(compositionInputSchema(config, contractSource), compositionOutputSchema(config, contractSource), workflow?.responseMode)
  const contractDigest = compositionContractDigest(contract)
  const sourceDigest = workflow?.sourceDigest ?? ((config.flow || config.kind) ? extension.sourceDigest : undefined) ?? contractDigest
  if (legacy && legacy.sourceDigest !== sourceDigest) throw new Error('非 LFX 固定编排的运行器摘要已变化，请恢复原实现')
  return { contract, contractDigest, sourceDigest, ...(workflow ? { workflow: { ...workflow, responseMode: contract.responseMode === 'complete' ? 'complete' : undefined } } : {}) }
}

type Resolution = {
  root: string
  catalog: Catalog
  extension: CompositionExtension
  providers: ReturnType<NonNullable<CompositionExtension['providerSnapshot']>> | undefined
  bindings: Map<string, ResolvedCompositionBinding>
  childContracts: Map<string, CompositionContract>
  publishing?: boolean
}

type ResolutionOptions = { candidate?: boolean; published?: boolean; publishing?: boolean }
type Selection = { config: CompositionConfig; binding: ResolvedCompositionBinding; bundle?: LfxBundle }

export async function resolveComposition(root: string, config: CompositionConfig, catalog: Catalog, extension?: CompositionExtension,
  options: ResolutionOptions = {}): Promise<ResolvedComposition> {
  const resolved = options.candidate ? undefined : compositionBinding(config, extension)
  if (resolved && extension) return { ...resolved, config, extension, bundle: resolved.workflow?.native?.bundle }
  const bindings = new Map<string, ResolvedCompositionBinding>()
  const providers = extension?.providerSnapshot?.()
  const legacy = { ...extension, providerSnapshot: undefined, resolveComposition: undefined,
    ...(extension?.workflows ? { workflows: { ...extension.workflows } } : {}),
    ...(extension?.frozenWorkflows ? { frozenWorkflows: new Map(extension.frozenWorkflows) } : {}) }
  try {
    const selection = await resolveSelection({ root, catalog, extension: legacy, providers, bindings, childContracts: new Map(),
      publishing: options.publishing }, config, new Set(), options)
    const snapshot = { ...(selection.binding.runtime ?? legacy), resolveComposition: (value: CompositionConfig) => bindings.get(compositionVersionId(value)) }
    return { ...selection.binding, config: selection.config, bundle: selection.bundle, extension: snapshot }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`编排 ${config.toolName} 版本 ${compositionVersionId(config)}：${detail}`, { cause })
  }
}

async function resolveSelection(state: Resolution, config: CompositionConfig, path: Set<string>,
  options: ResolutionOptions, embedded?: LfxBundle): Promise<Selection> {
  const { catalog, providers, bindings } = state
  if (config.provider && !providers) throw new Error('固定组合提供方登记表未装载')
  const provider = providers?.select(config)
  const extension = provider?.runtime ?? state.extension
  const providerBinding = provider ? { provider: provider.reference, runtime: provider.runtime } : {}
  if (options.candidate && provider && !config.provider) config = { ...config, provider: provider.reference }
  const key = compositionVersionId(config)
  if (path.has(key)) throw new Error('组合版本存在循环引用')
  if (embedded && lfxDigest(embedded) !== config.flowDigest) throw new Error(`固定子编排摘要不符：${config.toolName}`)
  const existing = bindings.get(key)
  if (existing) return { config, binding: existing, bundle: existing.workflow?.native?.bundle }
  const ancestors = new Set([...path, key])
  if (config.engine === 'lfx') return resolveLfxSelection(state, config, ancestors, options, extension, providerBinding, embedded)
  const binding = { ...legacyBinding(config, catalog, extension, options.published === true), ...providerBinding, runtime: extension }
  await resolveDependencies(state, config, ancestors)
  bindings.set(key, binding)
  return { config, binding }
}

async function resolveLfxSelection(state: Resolution, config: CompositionConfig, ancestors: Set<string>, options: ResolutionOptions,
  extension: CompositionExtension, providerBinding: Pick<ResolvedCompositionBinding, 'provider' | 'runtime'>, embedded?: LfxBundle): Promise<Selection> {
  const { root, catalog, childContracts, bindings } = state
  if (options.published && !config.flowDigest) throw new Error('已发布 LFX 编排缺少固定制品摘要')
  const candidate = options.candidate === true || !config.flowDigest
  const source = candidate ? { ...config, flowDigest: undefined } : config
  let bundle = embedded ?? loadLfxBundle(root, config.workflow!, source, catalog)
  if (state.publishing) validateLfxPythonBundle(bundle, programRoot())
  const declared = await typedWorkflow(bundle, noUpstream)
  const historical = validatedLegacyContract(findCompositionVersion(catalog, config))?.contract
  const contract = frozenContract(bundle, declared, historical, candidate)
  if (candidate) {
    bundle = { ...bundle, schemaVersion: 2, contract }
    config = { ...config, flowDigest: lfxDigest(bundle) }
  }
  await resolveDependencies(state, config, ancestors, bundle, extension)
  const sourceDigest = config.flowDigest!
  const workflow = extension.lfxAdapter
    ? resolvedLfxWorkflow(root, config, bundle, contract, declared, extension.lfxAdapter, childContracts)
    : bundle.schemaVersion === undefined && bundle.typescript && Object.keys(bundle.children).length === 0
      ? await extension.loadFrozenWorkflow?.(config) ?? compositionWorkflow(config, extension)
      : undefined
  if (!workflow?.execute) throw new Error('固定 LFX 运行适配器未装载，请更新业务扩展')
  const binding = { contract, contractDigest: compositionContractDigest(contract), sourceDigest, workflow, ...providerBinding, runtime: extension }
  bindings.set(compositionVersionId(config), binding)
  return { config, binding, bundle }
}

async function resolveDependencies(state: Resolution, config: CompositionConfig, path: Set<string>, bundle?: LfxBundle, inlineRuntime?: CompositionExtension) {
  const { root, catalog, childContracts } = state
  for (const step of lfxDependencies(root, config, bundle)) {
    const key = `${step.compositionId}:${step.versionId}`
    const entry = catalog.compositions.find(item => item.id === step.compositionId)
    if (entry && !entry.published) throw new Error(`子组合已下架或删除：${step.compositionId}`)
    const child = versionConfig(catalog, step.compositionId, step.versionId)
    const embedded = bundle?.children[key]
    const { binding } = await resolveSelection(state, child, path, { published: true }, embedded)
    if (embedded) {
      if (binding.runtime !== inlineRuntime) throw new Error(`LFX 内嵌子编排须与父流程使用同一固定提供方：${step.compositionId}`)
      childContracts.set(key, binding.contract)
    }
  }
}

export function prepareCompositionCandidate(root: string, resolved: ResolvedComposition, catalog: Catalog) {
  const { config, bundle } = resolved
  if (!bundle) return
  const digest = lfxDigest(bundle)
  if (digest !== config.flowDigest) throw new Error('待发布 LFX 制品与候选摘要不一致')
  const ref = { id: config.workflow!, flowDigest: digest }
  const file = dataPath(root, frozenBundlePath(ref))
  const existed = existsSync(file)
  const discard = () => {
    if (!existed && existsSync(file)) retireFrozenLfxBundle(root, ref, catalog, catalog)
  }
  try { persistLfxBundle(root, ref.id, bundle, catalog) }
  catch (error) { discard(); throw error }
  return discard
}
