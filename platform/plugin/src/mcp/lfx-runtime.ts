import { background } from '../background.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { programRoot } from '../workspace.ts'
import type { CompositionConfig } from './compositions.ts'
import type { CompositionWorkflow, WorkflowContext } from './extension.ts'
import { freezeLfxBundle, lfxCanvas, lfxDigest, loadLfxBundle, type LfxBundle } from './lfx-assets.ts'
import { lfxHttpError } from './lfx-http.ts'
import { serverFetch } from './http.ts'
import type { Soc } from './action-api.ts'
import { validateCompositionValue, type CompositionContract } from './composition-contract.ts'

const moduleDigest = (source: string) => createHash('sha256').update(source).digest('hex')
export async function typedWorkflow(bundle: LfxBundle, invoke: Soc): Promise<CompositionWorkflow | undefined> {
  if (!bundle.typescript) return undefined
  const module = await import('data:text/javascript;base64,' + Buffer.from(bundle.typescript).toString('base64'))
  return module.create(invoke)
}

/** 每个节点独立派发；缓存与重试必须由了解业务语义的组件决定。 */
export function lfxCallbacks(config: any, context: WorkflowContext, invoke: Soc, components: Record<string, CompositionWorkflow['components']> = {},
  childContracts?: ReadonlyMap<string, CompositionContract>) {
  return async (value: any) => {
    if (value.action === 'child-input' || value.action === 'child-output') {
      const contract = childContracts?.get(value.key)
      if (!contract) throw new Error(`固定子编排合同未装载：${value.key}`)
      return validateCompositionValue(contract, value.action === 'child-input' ? 'input' : 'output', value.value)
    }
    if (value.action === 'invoke') {
      if (!Object.values(config.connections ?? {}).includes(value.connection)) throw new Error('LFX 使用了未绑定的连接')
      return context.call(() => invoke(value.connection, value.operation, value.arguments, context.signal, context.shared?.connection_fingerprints?.[value.connection]))
    }
    if (value.action === 'component') {
      const module = Object.hasOwn(components, value.module_digest ?? '') && components[value.module_digest]
      const component = module && Object.hasOwn(module, value.name ?? '') && module[value.name]
      if (typeof component !== 'function' || typeof value.node_id !== 'string') throw new Error('LFX TypeScript 组件未登记在当前冻结包中')
      return component(value.input, config, { ...context, nodeId: value.node_id })
    }
    if (value.action === 'progress') {
      const { node_id, action: _action, ...progress } = value
      context.progress.call({ ...context, nodeId: node_id }, progress)
      return
    }
    throw new Error('未知 LFX 回调')
  }
}
let processState: { process: ChildProcess; url: string; key: string } | undefined
let starting: Promise<NonNullable<typeof processState>> | undefined

async function runtime() {
  if (processState && processState.process.exitCode === null) return processState
  if (starting) return starting
  starting = new Promise<NonNullable<typeof processState>>((resolve, reject) => {
    const directory = join(programRoot(), 'platform/mcp/lfx')
    const python = process.env.HEP_LFX_PYTHON
    if (!python || !existsSync(python)) return reject(new Error('LFX 运行环境未准备；请执行 ./platform/hep platform prepare，启动入口会统一加载 HEP_LFX_PYTHON'))
    const key = randomUUID(), child = spawn(python, [join(directory, 'server.py')], { stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1', LANGFLOW_API_KEY: key, DO_NOT_TRACK: '1', LANGFLOW_DO_NOT_TRACK: 'true' } })
    const startup = new AbortController()
    const timer = setTimeout(() => fail(new Error('LFX 启动超时')), 60_000)
    child.stderr?.resume() // 第三方错误正文可能包含参数，不进入普通日志。
    const lines = createInterface({ input: child.stdout! })
    function fail(error: Error) {
      if (startup.signal.aborted) return
      clearTimeout(timer)
      startup.abort(error)
      child.kill()
      reject(error)
    }
    let checking = false
    lines.on('line', line => {
      if (checking || startup.signal.aborted) return
      let port: number
      try { port = JSON.parse(line)?.port } catch { return }
      if (!Number.isInteger(port) || port < 1 || port > 65_535) return
      checking = true
      background('核对 LFX Worker 就绪', async () => {
        const url = `http://127.0.0.1:${port}`
        for (let attempt = 0; attempt < 100; attempt++) {
          startup.signal.throwIfAborted()
          const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(1000)])
          try {
            const health = await serverFetch(url + '/health', { signal })
            await health.body?.cancel()
            if (health.ok) {
              startup.signal.throwIfAborted()
              clearTimeout(timer)
              processState = { process: child, url, key }
              child.unref(); (child.stdout as any)?.unref?.(); (child.stderr as any)?.unref?.()
              resolve(processState)
              return
            }
          } catch { /* 等待本次启动的 Worker 可响应。 */ }
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        fail(new Error('LFX 尚未就绪'))
      }, { signal: startup.signal, onError(type) { fail(new Error(`LFX 就绪检查失败（${type}）`)) } })
    })
    child.once('error', fail)
    child.once('exit', () => {
      if (processState?.process === child) processState = undefined
      fail(new Error('LFX 进程已退出'))
    })
    process.once('exit', () => child.kill())
  }).finally(() => { starting = undefined })
  return starting
}

async function execute(bundle: LfxBundle, input: any, config: any, context: WorkflowContext, invoke: Soc, childContracts?: ReadonlyMap<string, CompositionContract>) {
  const host = await runtime(), token = randomUUID(), runKey = randomUUID(), flowId = randomUUID()
  const components: Record<string, CompositionWorkflow['components']> = {}
  async function register(current: LfxBundle) {
    if (current.typescript) components[moduleDigest(current.typescript)] = (await typedWorkflow(current, invoke))?.components
    for (const child of Object.values(current.children)) await register(child)
  }
  await register(bundle)
  const callbacks = new AbortController()
  const callback = lfxCallbacks(config, { ...context, signal: AbortSignal.any([context.signal, callbacks.signal]) }, invoke, components, childContracts)
  let callbackError: string | undefined
  const server = createServer((request, response) => {
    background('处理 LFX Worker 回调', async () => {
      if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return }
      try {
        let text = ''; for await (const chunk of request) { text += chunk; if (text.length > 16 * 1024 * 1024) throw new Error('LFX 回调过大') }
        const value = JSON.parse(text)
        const result = await callback(value)
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: result ?? null }))
      } catch (error) {
        const message = error instanceof Error ? error.message : 'LFX 回调失败'
        callbackError ??= message
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ error: message }))
      }
    }, { onError(type) {
      callbackError ??= `LFX 回调处理异常（${type}）`
      response.destroy()
    } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as any).port
  const headers = { 'content-type': 'application/json', 'x-api-key': host.key }
  const api = async (path: string, body?: any, method = 'POST', signal = context.signal) => {
    const response = await serverFetch(host.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal })
    if (!response.ok) throw await lfxHttpError(response.status, method, path, response.body)
    return response.status === 204 ? null : response.json()
  }
  try {
    await api(`/hep/runs/${runKey}`, { bundle, input, shared: { ...context.shared, lfxBundle: undefined }, config,
      validate_child_contracts: !!childContracts, callback: `http://127.0.0.1:${port}`, token })
    await api('/flows/upload/', { name: config.title, id: flowId, data: bundle.flow.data })
    // 长节点可能数分钟没有 SSE 帧；由工作流 signal 控制时限，避免 fetch 的响应体空闲超时。
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const call = request(host.url + '/api/v2/workflows', { method: 'POST', headers: { ...headers, 'x-hep-run': runKey }, signal: context.signal }, resolve)
      call.once('error', reject)
      call.end(JSON.stringify({ flow_id: flowId, mode: 'stream', stream_protocol: 'langflow', expose_graph_state: true }))
    })
    if (response.statusCode !== 200) throw await lfxHttpError(response.statusCode ?? 0, 'POST', '/api/v2/workflows', response)
    response.setEncoding('utf8')
    const outputIds = new Set(bundle.flow.data.nodes.filter((node: any) => node.data.node.is_output).map((node: any) => node.id))
    let pending = '', result: any, ended = false
    for await (const chunk of response) {
      pending += chunk
      let boundary: number
      while ((boundary = pending.indexOf('\n\n')) >= 0) {
        const frame = pending.slice(0, boundary); pending = pending.slice(boundary + 2)
        const raw = frame.split('\n').find(line => line.startsWith('data: '))?.slice(6)
        if (!raw) continue
        const event = JSON.parse(raw)
        if (event.event === 'error') throw new Error(callbackError ?? 'LFX 流程执行失败，请查看节点进度')
        if (event.event === 'end_vertex') {
          const built = event.data?.build_data
          if (built?.valid === false) throw new Error(callbackError ?? 'LFX 节点执行失败，请查看节点进度')
          if (outputIds.has(built?.id)) {
            const values = Object.values(built.data?.artifacts ?? {}) as any[]
            result = values.find(value => value && Object.hasOwn(value, 'raw'))?.raw
          }
        }
        if (event.event === 'end') ended = true
      }
    }
    if (ended && result && typeof result === 'object') return result
    throw new Error('LFX 未返回结构化输出')
  } catch (error) {
    context.signal.throwIfAborted()
    throw error
  } finally {
    callbacks.abort()
    await Promise.allSettled([api(`/hep/runs/${runKey}`, undefined, 'DELETE', AbortSignal.timeout(3000)), api(`/flows/${flowId}`, undefined, 'DELETE', AbortSignal.timeout(3000))])
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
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

/** 发布解析器已经核验全部字节；准备、执行和产物生成保留这一份快照。 */
export function resolvedLfxWorkflow(root: string, config: CompositionConfig, bundle: LfxBundle, contract: CompositionContract,
  declared: CompositionWorkflow | undefined, invoke: Soc, childContracts: ReadonlyMap<string, CompositionContract>): CompositionWorkflow {
  const sourceDigest = config.flowDigest!
  return {
    sourceDigest, inputSchema: contract.inputSchema, outputSchema: contract.outputSchema,
    ...(contract.responseMode === 'complete' ? { responseMode: 'complete' } : {}),
    connections: declared?.connections ?? (value => Object.values(value.connections ?? {})),
    native: { digest: () => sourceDigest, bundle },
    structure: async () => lfxCanvas(bundle.flow),
    async prepare(input, selected, signal, context) {
      const runtime = await typedWorkflow(bundle, invoke)
      const snapshot = await runtime?.prepare?.(input, selected, signal, context)
      return { ...snapshot, asset_root: root, lfxBundle: bundle }
    },
    execute: (input, selected, context) => execute(bundle, input, selected, context, invoke, childContracts),
    ...(declared?.artifacts ? { async artifacts(result, context) {
      const runtime = await typedWorkflow(bundle, invoke)
      return await runtime?.artifacts?.(result, context) ?? []
    } } : {}),
  }
}
