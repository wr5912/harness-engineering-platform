import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { join, resolve } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { authenticatedPlatformRole } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { readBusinessAssetContract, readBusinessManifest } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { businessAgentsRoot, managementSessionRoots, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { DOMAIN_PREFIXES, agentManagementRoute, isEvaluationAction, type Inventory, type RunAsset } from '@harness-engineering-platform/hep-context/platform-rpc'
import { assertFrozenSourceIdentity, evaluationRunOwner, frozenBusinessRunIdentity } from '@harness-engineering-platform/hep-evaluation/run-owner'
import { currentAccount } from './account.ts'
import type { PlatformModules, PlatformRoute } from './host-services.ts'

const RUN_ID = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function homeExample(repository: string): Inventory['home_example'] {
  try {
    const contract = readBusinessAssetContract(repository)
    if (!contract) return
    const manifest = readBusinessManifest(repository, contract)
    const example = manifest?.home_example
    if (example && manifest?.agents?.some(agent => agent.agent_id === example.agent_id && agent.status === 'active')) return example
  } catch {   }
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
    } catch {   }
    runs.push({ id: entry.name, experiment_id: source, path: `evolution/runs/${entry.name}` })
  }
  return runs
}

async function readInventory(assetRoot: string) {
  let runs: RunAsset[] | undefined
  try {
    const owner = await evaluationRunOwner()
    if (owner) {
      const store = await owner.loadRuns()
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

function currentAccountReply(payload: unknown, peer: Parameters<ConnectionRpcHandler>[3]) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) return failure('invalid_request', '当前账号查询不接受参数')
  const account = currentAccount(peer)
  return account ? { ok: true as const, value: account } : failure('forbidden', '当前账号查询要求已认证的登录身份')
}

function observeAgentDetail(endpoint: string, payload: unknown) {
  return endpoint === 'agents/detail'
    && !(payload !== null && typeof payload === 'object' && 'include_instances' in payload && payload.include_instances === false)
}

function setInstanceObservation(value: unknown, instances: Awaited<ReturnType<ConnectionRpcHandler>>) {
  const detail = value as { agent: { id: string }; experiment: { id: string }; loaded_instance: unknown }
  if (!instances.ok) {
    detail.loaded_instance = { status: 'unknown', reason: instances.error.message }
    return
  }
  const observed = (instances.value as { instances: { agent_id?: string; source_id: string }[] }).instances
  detail.loaded_instance = { status: 'observed',
    instances: observed.filter(instance => instance.source_id === `experiment:${detail.experiment.id}`),
    agent_instances: observed.filter(instance => instance.agent_id === detail.agent.id),
    note: '实例与只读挂载来自 Docker 观察；具体能力是否生效仍需相应 Session/Run 证据。' }
}

function domainAction(endpoint: string): { route: PlatformRoute; action: string } | undefined {
  const prefix = DOMAIN_PREFIXES.find(value => endpoint.startsWith(value))
  if (!prefix) return
  const action = endpoint.slice(prefix.length)
  if (prefix === 'agents/') {
    if (action.startsWith('sdk/')) return { route: 'sdk', action: action.slice(4) }
    if (action.startsWith('deployment/')) return { route: 'delivery', action: action.slice(11) }
    if (action.startsWith('feedback/')) return { route: 'feedback', action }
    if (isEvaluationAction(action)) return { route: 'evaluation', action }
    return { route: agentManagementRoute(action), action }
  }
  if (prefix === 'mcp/' && action.startsWith('control/')) return { route: 'control', action }
  return { route: prefix.slice(0, -1) as PlatformRoute, action }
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
  const home: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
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
  const dispatch: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    if (signal.aborted) return failure('aborted', '请求已取消')
    if (endpoint === 'auth/current') return currentAccountReply(payload, peer)
    if (endpoint === 'modules') {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) return failure('invalid_request', '模块状态不接受查询参数')
      return { ok: true, value: modules?.snapshot() ?? [] }
    }
    if (endpoint === 'inventory' || endpoint === 'workspace') return readInventory(endpoint, payload, signal, peer)
    if (endpoint === 'home' || endpoint === 'home/runs') return home(endpoint, payload, signal, peer)
    const domain = domainAction(endpoint)
    if (!domain) return failure('not_found', '未知的平台操作')
    const result = await call(domain.route, domain.action, payload, signal, peer)
    if (result.ok && observeAgentDetail(endpoint, payload)) setInstanceObservation(result.value, await call('instances', 'list', {}, signal, peer))
    return result
  }
  return async (endpoint, payload, signal, peer) => {
    const role = authenticatedPlatformRole(peer)
    if (endpoint !== 'auth/current' && (role === 'member' || role === 'developer')) {
      return failure('forbidden', '该平台资源未授权给当前成员')
    }
    return dispatch(endpoint, payload, signal, peer)
  }
}
