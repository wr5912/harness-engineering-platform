import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { load as loadYaml } from 'js-yaml'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { currentAccount } from './auth.ts'
import { failure } from './rpc-failure.ts'
import { DOMAIN_PREFIXES, isEvaluationAction, type Inventory, type RunAsset } from './protocol.ts'
import { businessAgentsRoot, managementSessionRoots, workspaceIdentity } from './workspace.ts'
import { readBusinessAssetContract, readBusinessManifest } from './business-asset-contract.ts'
import { assertFrozenSourceIdentity, frozenBusinessRunIdentity } from './evaluation/run-identity.ts'
import { evaluationRunOwner } from './evaluation/run-owner.ts'
import type { PlatformModules, PlatformRoute } from './modules/service.ts'

const RUN_ID = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function homeExample(repository: string): Inventory['home_example'] {
  try {
    const contract = readBusinessAssetContract(repository)
    if (!contract) return
    const manifest = readBusinessManifest(repository, contract)
    const example = manifest?.home_example
    if (example && manifest?.agents?.some(agent => agent.agent_id === example.agent_id && agent.status === 'active')) return example
  } catch { /* 可选展示资产有误时，原来的工作区清单仍可使用。 */ }
}

export function inventory(assetRoot: string, databaseRuns?: RunAsset[]): Inventory {
  const root = resolve(assetRoot)
  if (!statSync(root).isDirectory()) throw Object.assign(new Error('数据根不是目录'), { code: 'ENOTDIR' })
  const business = businessAgentsRoot(root)
  const agentsRoot = join(business, 'agents')
  let agentEntries: Dirent<string>[] = []
  try { agentEntries = readdirSync(agentsRoot, { withFileTypes: true, encoding: 'utf8' }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const agents = agentEntries
    .filter(entry => entry.isDirectory() && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => ({ id: entry.name, path: `business-agents/agents/${entry.name}` }))
  const example = homeExample(business)
  return {
    schema_version: '1.0',
    root,
    workspace: { ...workspaceIdentity(root), managementRoots: managementSessionRoots(root) },
    observed_at: new Date().toISOString(),
    agents,
    ...(example ? { home_example: example } : {}),
    // 旧 Experiment 资产已停用；该字段保留协议形状但永远不扫描旧目录。
    experiments: [],
    runs: databaseRuns ?? fileRuns(root),
  }
}

function fileRuns(root: string): RunAsset[] {
  const runs: RunAsset[] = []
  const runRoot = join(root, 'evolution', 'runs')
  let entries: Dirent<string>[] = []
  try { entries = readdirSync(runRoot, { withFileTypes: true, encoding: 'utf8' }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  for (const entry of entries.filter(entry => entry.isDirectory() && RUN_ID.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(runRoot, entry.name)
    let source = 'business:unknown'
    try {
      const read = (name: string) => {
        const file = join(path, name), stat = lstatSync(file)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('Run 身份文件不是有效的普通文件')
        const value = name.endsWith('.yaml') ? loadYaml(readFileSync(file, 'utf8')) : JSON.parse(readFileSync(file, 'utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Run 身份文件必须是对象')
        return value as Record<string, any>
      }
      const fail = (message: string): never => { throw new Error(message) }
      const manifests = ['run.yaml', 'run.json'].filter(name => existsSync(join(path, name))).map(read)
      if (!manifests.length) throw new Error('Run 清单尚未落盘')
      const identity = frozenBusinessRunIdentity(entry.name, manifests[0]!, fail)
      for (const manifest of manifests) {
        const current = frozenBusinessRunIdentity(entry.name, manifest, fail)
        if (current.experiment_id !== identity.experiment_id) throw new Error('Run 清单来源不一致')
      }
      if (existsSync(join(path, 'inputs.lock.json'))) assertFrozenSourceIdentity(read('inputs.lock.json'), identity, fail)
      source = identity.experiment_id
    } catch { /* 未完整落盘的 Run 仍只保留稳定目录标识，详情读取再报告未知。 */ }
    runs.push({ id: entry.name, experiment_id: source, path: `evolution/runs/${entry.name}` })
  }
  return runs
}

async function readInventory(assetRoot: string) {
  let runs: RunAsset[] | undefined
  try {
    const owner = await evaluationRunOwner()
    if (owner) {
      const url = pathToFileURL(join(owner.program, 'platform/store/evaluation.mts')).href
      const store: typeof import('../../store/evaluation.mts') = await import(url)
      runs = await store.evaluationInventory(assetRoot, owner.database)
    }
  } catch {
    return { ...inventory(assetRoot, []), evaluation_error: '评测数据服务不可用' }
  }
  return inventory(assetRoot, runs)
}

export function createInventoryHandler(assetRoot: string): ConnectionRpcHandler {
  return async (endpoint, payload, signal, peer) => {
    if (endpoint !== 'inventory' && endpoint !== 'workspace') return failure('not_found', '未知的资产查询操作')
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) {
      return failure('invalid_request', `${endpoint} 不接受查询参数`)
    }
    if (signal.aborted) return failure('aborted', '资产查询已取消')
    try {
      return { ok: true, value: endpoint === 'workspace' ? inventory(assetRoot, []) : await readInventory(assetRoot) }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
      return failure('asset_read_failed', '无法读取仓库资产', { filesystem_code: code })
    }
  }
}

export function createPlatformHandler(assetRoot: string, domains: Partial<Record<PlatformRoute, ConnectionRpcHandler>>, modules?: Pick<PlatformModules, 'snapshot'>): ConnectionRpcHandler {
  const readInventory = createInventoryHandler(assetRoot)
  const unavailable = (route: PlatformRoute) => failure('unavailable', '对应平台模块未就绪，请查看模块状态。', { route })
  const call = async (route: PlatformRoute, endpoint: string, payload: unknown, signal: AbortSignal, peer: Parameters<ConnectionRpcHandler>[3]) => {
    try { return await domains[route]?.(endpoint, payload, signal, peer) ?? unavailable(route) }
    catch {
      return signal.aborted ? failure('aborted', '请求已取消')
        : failure('module_request_failed', '模块操作失败，请查看模块日志。', { route })
    }
  }
  return async (endpoint, payload, signal, peer) => {
    if (signal.aborted) return failure('aborted', '请求已取消')
    if (endpoint === 'auth/current') {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) return failure('invalid_request', '当前账号查询不接受参数')
      try { return { ok: true, value: currentAccount(assetRoot) } }
      catch { return failure('account_read_failed', '无法读取当前账号') }
    }
    if (endpoint === 'modules') {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) return failure('invalid_request', '模块状态不接受查询参数')
      return { ok: true, value: modules?.snapshot() ?? [] }
    }
    if (endpoint === 'inventory' || endpoint === 'workspace') return readInventory(endpoint, payload, signal, peer)
    if (endpoint === 'home' || endpoint === 'home/runs') {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) {
        return failure('invalid_request', '首页查询不接受参数')
      }
      try {
        const assets = inventory(assetRoot, [])
        const recent = () => call('evaluation', 'recent', { agentIds: assets.agents.map(agent => agent.id) }, signal, peer)
        if (endpoint === 'home/runs') return await recent()
        const [runs, instances, mcp] = await Promise.all([
          recent(),
          call('instances', 'list', {}, signal, peer),
          call('mcp', 'list', {}, signal, peer),
        ])
        return { ok: true, value: { recent_runs: runs.ok ? runs.value : [], recent_runs_error: runs.ok ? undefined : runs.error.message, instances, mcp } }
      } catch {
        return failure('run_read_failed', '无法读取 Run 索引，请核对记录和 Python 环境。')
      }
    }
    const prefix = DOMAIN_PREFIXES.find(value => endpoint.startsWith(value))
    if (!prefix) return failure('not_found', '未知的平台操作')
    const action = endpoint.slice(prefix.length)
    if (prefix === 'agents/' && action.startsWith('sdk/')) return call('sdk', action.slice(4), payload, signal, peer)
    if (prefix === 'agents/' && action.startsWith('deployment/')) return call('delivery', action.slice(11), payload, signal, peer)
    const route = prefix === 'agents/' && action.startsWith('feedback/') ? 'feedback'
      : prefix === 'agents/' && isEvaluationAction(action) ? 'evaluation'
      : prefix === 'mcp/' && action.startsWith('control/') ? 'control' : prefix.slice(0, -1) as PlatformRoute
    const result = await call(route, action, payload, signal, peer)
    const omitInstances = endpoint === 'agents/detail' && payload !== null && typeof payload === 'object'
      && 'include_instances' in payload && payload.include_instances === false
    if (endpoint === 'agents/detail' && result.ok && !omitInstances) {
      const instances = await call('instances', 'list', {}, signal, peer)
      const value = result.value as { agent: { id: string }; experiment: { id: string }; loaded_instance: unknown }
      const observed = instances.ok ? (instances.value as { instances: { agent_id?: string; source_id: string }[] }).instances : []
      value.loaded_instance = instances.ok
        ? { status: 'observed', instances: observed.filter(instance => instance.source_id === `experiment:${value.experiment.id}`),
          agent_instances: observed.filter(instance => instance.agent_id === value.agent.id),
        note: '实例与只读挂载来自 Docker 观察；具体能力是否生效仍需相应 Session/Run 证据。' }
        : { status: 'unknown', reason: instances.error.message }
    }
    return result
  }
}
