import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { request, type IncomingMessage } from 'node:http'
import type { CompositionConfig } from '../contracts/composition-catalog.ts'
import type { CompositionWorkflow, LfxBundle, Soc, WorkflowContext } from '../contracts/composition-runtime.ts'
import { freezeLfxBundle, lfxCanvas, loadLfxBundle } from './lfx-assets.ts'
import { lfxDigest } from '../contracts/lfx-bundle-digest.ts'
import { lfxWorker } from './lfx-worker.ts'
import { typedWorkflow } from './lfx-workflow-module.ts'
import { lfxHttpError } from './lfx-http.ts'
import { lfxBatchFailureReceipt, lfxFailureSummary } from './lfx-failure.ts'
import { serverFetch } from './http.ts'
import { validateCompositionValue, type CompositionContract } from '../contracts/composition-contract.ts'
import { canonical } from '../contracts/json-canonical.ts'
import { callLfxMcp, callLfxPythonMcp, openLfxCallbacks } from './lfx-callback-server.ts'
import { lfxPythonHooks } from '../contracts/lfx-python-assets.ts'
import { collectLfxPythonArtifacts, prepareLfxPython } from './lfx-python-hooks.ts'
import { lfxWorkflowCallbacks } from './lfx-workflow-callbacks.ts'
import { callLfxSourceMetadata, scopeLfxOperations } from './lfx-source-catalog.ts'
import { callLfxDiagnosticProposal } from './lfx-diagnostic-proposal.ts'

/** 宿主核对的调用归属只由执行器传给 Python 运行，不进入扩展提供方合同。 */
export type LfxWorkflowContext = WorkflowContext & { callerBinding?: string; nativeApprovalAt?: number }

type ComponentBinding = { components: CompositionWorkflow['components']; paths: readonly RegExp[] }
type ComponentBindingTree = { binding?: string; children: Record<string, ComponentBindingTree> }

async function bindComponents(bundle: LfxBundle, invoke: Soc, bindings: Map<string, ComponentBinding>, prefixes: readonly string[]): Promise<ComponentBindingTree> {
  const childPrefixes = new Map<string, string[]>()
  const paths: RegExp[] = []
  function recordPaths(flow: LfxBundle['flow'], prefix: string) {
    for (const node of flow.data.nodes) {
      const path = `${prefix}/${String(node.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
      if (bundle.typescript) paths.push(new RegExp(`^${path}$`))
      const template = node.data.node.template
      if (node.data.type === 'HepBatch') recordPaths(template.body.value, `${path}\\[(?:0|[1-9][0-9]*)\\]`)
      if (node.data.type === 'HepChild') {
        const key = `${template.composition_id.value}:${template.version_id.value}`
        const matches = childPrefixes.get(key) ?? []
        matches.push(path)
        childPrefixes.set(key, matches)
      }
    }
  }
  for (const prefix of prefixes) recordPaths(bundle.flow, prefix)
  const components = (await typedWorkflow(bundle, invoke))?.components
  const binding = components && randomBytes(32).toString('hex')
  if (binding) bindings.set(binding, { components, paths })
  const children: ComponentBindingTree['children'] = {}
  for (const [key, child] of Object.entries(bundle.children)) {
    children[key] = await bindComponents(child, invoke, bindings, childPrefixes.get(key) ?? [])
  }
  return { ...(binding && { binding }), children }
}

function boundLfxComponent(request: Record<string, unknown>, bindings: ReadonlyMap<string, ComponentBinding>) {
  const { component_binding: id, name, node_id } = request
  const binding = typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) && !Object.hasOwn(request, 'module_digest') && bindings.get(id)
  const module = binding && typeof node_id === 'string' && binding.paths.some(path => path.test(node_id)) && binding.components
  const component = module && typeof name === 'string' && Object.hasOwn(module, name) && module[name]
  if (typeof component !== 'function') throw new Error('LFX TypeScript 组件未登记在当前冻结包中')
  return component
}

function lfxBatchPlan(value: { total: number; concurrency: number }, signal: AbortSignal) {
  signal.throwIfAborted()
  const { total, concurrency } = value
  if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    return { error: '批次要求列表输入及 1–8 的并发数' }
  }
  return { workers: Math.min(total, concurrency) }
}

function lfxChildValue(value: { action: string; key: string; value: unknown; cache_identity?: boolean },
  childContracts?: ReadonlyMap<string, CompositionContract>) {
  const contract = childContracts?.get(value.key)
  if (!contract) throw new Error(`固定子编排合同未装载：${value.key}`)
  const direction = value.action === 'child-input' ? 'input' : 'output'
  const validated = validateCompositionValue(contract, direction, value.value)
  if (direction !== 'input' || value.cache_identity !== true) return validated
  const input = JSON.parse(JSON.stringify(validated))
  return { value: input, cache_identity: createHash('sha256').update(canonical(input)).digest('hex') }
}

function lfxProgress(value: any, context: WorkflowContext, python: boolean) {
  const { node_id, action: _action, failure, ...progress } = value
  if (progress.status === 'failed' && failure !== undefined) progress.error = lfxFailureSummary(failure)
  const nodeId = python && context.nodeId !== 'root' && typeof node_id === 'string'
    ? node_id.replace(/^root(?=\/|$)/, context.nodeId) : node_id
  context.progress.call({ ...context, nodeId }, progress)
}

export function lfxCallbacks(config: any, context: WorkflowContext, invoke: Soc, bindings: ReadonlyMap<string, ComponentBinding> = new Map(),
  childContracts?: ReadonlyMap<string, CompositionContract>, python = false, diagnosticProposal?: unknown) {
  const workflow = python ? lfxWorkflowCallbacks(config, context) : undefined
  return async (value: any, signal?: AbortSignal) => {
    const requestSignal = signal ? AbortSignal.any([context.signal, signal]) : context.signal
    switch (value.action) {
      case 'batch-plan': return lfxBatchPlan(value, context.signal)
      case 'batch-item-failure': {
        context.signal.throwIfAborted()
        return lfxBatchFailureReceipt(value.item, value.failure)
      }
      case 'child-input':
      case 'child-output': return lfxChildValue(value, childContracts)
      case 'invoke':
        return python && value.structured_errors === true
          ? callLfxPythonMcp(config, { ...context, signal: requestSignal }, invoke, value) : callLfxMcp(config, context, invoke, value)
      case 'source-catalog':
      case 'describe-operation':
        if (!python) throw new Error('当前 LFX 运行没有来源目录回调')
        return callLfxSourceMetadata(config, { ...context, signal: requestSignal }, invoke, value)
      case 'diagnostic-proposal':
        return callLfxDiagnosticProposal(config, { ...context, signal: requestSignal }, invoke, python ? diagnosticProposal : undefined, value)
      case 'component': {
        const component = boundLfxComponent(value, bindings)
        return component(value.input, config, { ...context, nodeId: value.node_id })
      }
      case 'progress': return lfxProgress(value, context, python)
      case 'failure-summary':
        return lfxFailureSummary(value.failure)
      default:
        if (workflow) return workflow(value, requestSignal)
        throw new Error('未知 LFX 回调')
    }
  }
}

async function* lfxEvents(response: IncomingMessage) {
  response.setEncoding('utf8')
  let pending = ''
  for await (const chunk of response) {
    pending += chunk
    let boundary: number
    while ((boundary = pending.indexOf('\n\n')) >= 0) {
      const frame = pending.slice(0, boundary)
      pending = pending.slice(boundary + 2)
      const raw = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6)
      if (raw) yield JSON.parse(raw)
    }
  }
}

async function lfxResult(response: IncomingMessage, bundle: LfxBundle, session: Pick<Awaited<ReturnType<typeof openLfxCallbacks>>, 'failure'>) {
  if (response.statusCode !== 200) throw await lfxHttpError(response.statusCode ?? 0, 'POST', '/api/v2/workflows', response)
  const outputIds = new Set(bundle.flow.data.nodes.filter((node: any) => node.data.node.is_output).map((node: any) => node.id))
  let result: any, ended = false
  for await (const event of lfxEvents(response)) {
    if (event.event === 'error') throw new Error(session.failure ?? 'LFX 流程执行失败，请查看节点进度')
    if (event.event === 'end') ended = true
    if (event.event !== 'end_vertex') continue
    const built = event.data?.build_data
    if (built?.valid === false) throw new Error(session.failure ?? 'LFX 节点执行失败，请查看节点进度')
    if (outputIds.has(built?.id)) {
      const values = Object.values(built.data?.artifacts ?? {}) as any[]
      result = values.find(value => value && Object.hasOwn(value, 'raw'))?.raw
    }
  }
  if (ended && result && typeof result === 'object') return result
  throw new Error('LFX 未返回结构化输出')
}

async function execute(bundle: LfxBundle, input: any, config: any, context: LfxWorkflowContext, invoke: Soc, childContracts?: ReadonlyMap<string, CompositionContract>) {
  context.signal.throwIfAborted()
  const host = await lfxWorker.ensure(), flowId = randomUUID()
  const bindings = new Map<string, ComponentBinding>()
  const componentBindings = await bindComponents(bundle, invoke, bindings, ['root'])
  const callbacks = new AbortController()
  const python = bundle.schemaVersion === 2 && bundle.typescript === undefined
  const callback = lfxCallbacks(config, { ...context, signal: AbortSignal.any([context.signal, callbacks.signal]) }, invoke,
    bindings, childContracts, python, bundle.flow.metadata?.hep?.diagnosticProposal)
  const session = await openLfxCallbacks(callback)
  const headers = { 'content-type': 'application/json', 'x-api-key': host.key }
  const api = async (path: string, body?: any, method = 'POST', signal = context.signal) => {
    const response = await serverFetch(host.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal })
    if (!response.ok) throw await lfxHttpError(response.status, method, path, response.body)
    return response.status === 204 ? null : response.json()
  }
  try {
    await api('/flows/upload/', { name: config.title, id: flowId, data: bundle.flow.data })
    const run = { bundle, input, shared: { ...context.shared, lfxBundle: undefined }, config, component_bindings: componentBindings,
      failure_details: true, batch_item_failure: true,
      validate_child_contracts: !!childContracts, child_cache_identity: !!childContracts, run_id: context.runId, node_root: context.nodeId,
      session_scoped: context.sessionScoped === true, caller_model: context.callerModel,
      caller_binding: context.callerBinding, native_approval_at: context.nativeApprovalAt,
      callback: session.url, token: session.token }
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const call = request(host.url + '/api/v2/workflows', { method: 'POST', headers: { ...headers, 'x-hep-run': '1' }, signal: context.signal }, resolve)
      call.once('error', reject)
      call.end(JSON.stringify({ flow_id: flowId, mode: 'stream', stream_protocol: 'langflow', expose_graph_state: true, hep_context: run }))
    })
    return await lfxResult(response, bundle, session)
  } catch (error) {
    context.signal.throwIfAborted()
    throw error
  } finally {
    callbacks.abort()
    await api(`/flows/${flowId}`, undefined, 'DELETE', AbortSignal.timeout(3000)).catch(() => {})
    await session.close()
  }
}

export function lfxWorkflow(root: string, id: string, previous: CompositionWorkflow, invoke: Soc,
  options?: { artifactsFromFrozenBundle?: boolean }): CompositionWorkflow {
  const workflow: CompositionWorkflow = { ...previous,
    native: { digest: config => lfxDigest(loadLfxBundle(root, id, config)), freeze: config => freezeLfxBundle(root, id, config) },
    structure: config => config.engine === 'lfx' ? Promise.resolve(lfxCanvas(loadLfxBundle(root, id, config).flow)) : previous.structure?.(config) ?? Promise.resolve({ nodes: [], edges: [] }),
    prepare: async (input, config, signal, context) => {
      const bundle = config.engine === 'lfx' ? loadLfxBundle(root, id, config) : undefined
      const workflow = bundle && await typedWorkflow(bundle, invoke) || previous
      const snapshot = await workflow.prepare?.(input, config, signal, context)
      return bundle ? { ...snapshot, asset_root: root, lfxBundle: bundle } : snapshot
    },
    execute: (input, config, context) => config.engine === 'lfx' ? execute(context.shared.lfxBundle, input, config, context, invoke) : previous.execute!(input, config, context),
  }
  if (options?.artifactsFromFrozenBundle) {
    workflow.artifacts = (result, context) => {
      if (!context || context.config.engine !== 'lfx') return previous.artifacts?.(result, context) ?? []
      const bundle = context.shared?.lfxBundle as LfxBundle | undefined
      const { flowDigest } = context.config
      const scope = `排故产物生成失败（${id}，Run ${context.runId}${flowDigest ? `，${flowDigest}` : ''}）`
      if (!bundle) throw new Error(`${scope}：缺少 Run 冻结包`)
      if (flowDigest && lfxDigest(bundle) !== flowDigest) throw new Error(`${scope}：冻结包与发布摘要不一致`)
      return typedWorkflow(bundle, invoke).then(frozen => {
        if (typeof frozen?.artifacts !== 'function') throw new Error(`${scope}：冻结包缺少产物函数`)
        return frozen.artifacts(result, context)
      })
    }
  }
  return workflow
}

export function resolvedLfxWorkflow(root: string, config: CompositionConfig, bundle: LfxBundle, contract: CompositionContract,
  declared: CompositionWorkflow | undefined, invoke: Soc, childContracts: ReadonlyMap<string, CompositionContract>): CompositionWorkflow {
  const sourceDigest = config.flowDigest!
  const scope = scopeLfxOperations(config, bundle, invoke)
  invoke = scope.invoke
  const hooks = bundle.typescript === undefined ? lfxPythonHooks(bundle) : {}
  const artifacts: CompositionWorkflow['artifacts'] = hooks.artifacts
    ? (result, context) => context ? collectLfxPythonArtifacts(bundle, result, context) : []
    : declared?.artifacts && (async (result, context) => {
      const runtime = await typedWorkflow(bundle, invoke)
      return await runtime?.artifacts?.(result, context) ?? []
    })
  return {
    sourceDigest, inputSchema: contract.inputSchema, outputSchema: contract.outputSchema,
    ...(contract.responseMode === 'complete' ? { responseMode: 'complete' } : {}),
    connections: declared?.connections ?? (value => Object.values(value.connections ?? {})),
    native: { digest: () => sourceDigest, bundle, operations: scope.operations },
    structure: async () => lfxCanvas(bundle.flow),
    async prepare(input, selected, signal, context) {
      const snapshot = hooks.prepare ? await prepareLfxPython(bundle, input, selected, signal, invoke, context)
        : await (await typedWorkflow(bundle, invoke))?.prepare?.(input, selected, signal, context)
      return { ...snapshot, asset_root: root, lfxBundle: bundle }
    },
    execute: (input, selected, context) => execute(bundle, input, selected, context, invoke, childContracts),
    ...(artifacts ? { artifacts } : {}),
  }
}
