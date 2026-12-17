import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { SdkMachineRegistration } from '@harness-engineering-platform/hep-business-control/contract'
import { nativeMcpGroupIds } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { withoutPlatformInjectedModelCredential } from '@harness-engineering-platform/hep-context/model-credential'
import { ensureDirectory } from '@harness-engineering-platform/hep-context/directory-layout'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { programRoot, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { workspaceOwnsInstance } from '@harness-engineering-platform/hep-instances/registration-identity'
import { instanceModelSelection } from '@harness-engineering-platform/hep-context/business-default'
import { readInstanceRegistration } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { readSdkControlReceipt } from '@harness-engineering-platform/hep-instances/sdk-control-receipt'
import { sdkOperationId, sdkOperationPath, sdkOperationsRelative, sdkOperationScratchPath } from '@harness-engineering-platform/hep-instances/sdk-operation-paths'
import { allocateCommandScratch } from '@harness-engineering-platform/hep-deploy/temporary-gc'
import { openSdkControlChannel, type SdkControlAuthority } from './control-channel.ts'

export type SdkOperation = {
  id: string; request_id: string; fingerprint: string; workspace_id: string; source: string; instance_id: string
  status: 'starting' | 'running' | 'completed' | 'failed' | 'stopping' | 'stopped' | 'unknown'
  created_at: string; updated_at: string; worker_pid?: number; session_id?: string; final_response?: string
  events: unknown[]; error?: string; runtime_started?: boolean
}
export type SdkModelPolicy = (agentId: string, selected?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string, instance?: string) => Promise<{ policy: unknown; environment: Record<string, string> }>
type StoredSdkOperation = SdkOperation & { temporary?: string }
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ACTIVE = new Set(['starting', 'running', 'stopping', 'unknown'])
const startKeys = new Set(['source', 'request_id', 'instance_id', 'input', 'session_id'])
const reportControlCleanupFailure = () => console.warn('SDK 宿主控制资源回收尚未确认')
const publicOperation = ({ temporary: _temporary, ...operation }: StoredSdkOperation): SdkOperation => operation
type SdkScratch = ReturnType<typeof allocateCommandScratch>

function closeSdkScratch(scratch: SdkScratch) {
  try { scratch.close() } catch { reportControlCleanupFailure() }
}

async function disposeSdkLaunch(scratch: SdkScratch, control: Awaited<ReturnType<typeof reserveSdkControl>>) {
  try { await control?.dispose() } catch { reportControlCleanupFailure() }
  finally { closeSdkScratch(scratch) }
}

export function saveSdkOperation(directory: string, operation: StoredSdkOperation, scratch: string) {
  operation.updated_at = new Date().toISOString()
  const temporary = join(scratch, `operation-${randomUUID()}.json`)
  try {
    writeFileSync(temporary, JSON.stringify(operation), { flag: 'wx', mode: 0o600 })
    renameSync(temporary, join(directory, 'operation.json'))
  } finally { rmSync(temporary, { force: true }) }
}
export function readSdkOperation(directory: string): StoredSdkOperation {
  return JSON.parse(readFileSync(join(directory, 'operation.json'), 'utf8'))
}
export async function sdkInstance(root: string, operation: SdkOperation, program = programRoot()): Promise<Record<string, any> | undefined> {
  return await readInstanceRegistration(program, root, operation.instance_id) ?? undefined
}
function assertSdkInstance(root: string, operation: SdkOperation, current: Record<string, any>) {
  if (!workspaceOwnsInstance(root, current) || current.profile !== 'sdk' || current.source_id !== operation.source
    || current.sdk_operation_id !== operation.id) throw new Error('实例已被替换或不属于本次 SDK 执行，未停止当前实例；请核对原操作结果')
}
export async function stopSdkInstance(root: string, operation: SdkOperation, stopCli: string, environment: NodeJS.ProcessEnv) {
  const current = await sdkInstance(root, operation)
  if (current) {
    assertSdkInstance(root, operation, current)
    await promisify(execFile)(process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath,
      [stopCli, '--repo', root, 'stop', operation.instance_id, '--expected-sdk-operation-id', operation.id],
      { env: environment, timeout: 30_000 })
  } else {
    const format = '{"name":{{json .Names}},"workspace":{{json (.Label "io.hep.workspace")}},"instance":{{json (.Label "io.hep.instance")}}}'
    const result = await promisify(execFile)('docker', ['ps', '-a', '--format', format], { timeout: 10_000 })
    const matches = result.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)).some(container =>
      container.workspace
        ? container.workspace === operation.workspace_id && container.instance === operation.instance_id
        : container.name === operation.instance_id)
    if (matches) throw new Error('同名容器缺少本次 SDK 归属登记，未停止该容器')
  }
}
function text(body: Record<string, unknown>, name: string) {
  if (typeof body[name] !== 'string' || !body[name].trim()) throw new Error(`缺少 ${name}`)
  return body[name] as string
}
function operationId(value: unknown): string {
  if (typeof value !== 'string' || !sdkOperationId.test(value)) throw new Error('操作标识格式无效')
  return value
}
function workerAlive(operation: SdkOperation, directory: string) {
  if (!operation.worker_pid) return false
  try {
    return readFileSync(`/proc/${operation.worker_pid}/cmdline`, 'utf8').split('\0').includes(directory)
  } catch { return false }
}

function awaitingWorker(operation: SdkOperation) {
  return operation.status === 'starting' || operation.status === 'stopping' && !operation.worker_pid
}

async function reserveSdkControl(root: string, operation: SdkOperation, agentId: string, directory: string,
  scratch: string, request: { input: string; session_id?: unknown }, authority?: SdkControlAuthority) {
  const instance = await sdkInstance(root, operation)
  const control = instance?.business_control
  if (control == null) return
  if (request.session_id !== undefined) throw new Error('受控 SDK 目前仅支持本次执行新建的 Session')
  if (!authority || !instance || !workspaceOwnsInstance(root, instance) || instance.profile !== 'sdk' || instance.name !== operation.instance_id
    || instance.workspace_id !== operation.workspace_id || instance.source_id !== operation.source || instance.agent_id !== agentId) {
    throw new Error('无法确认受控 SDK 的已登记实例或控制服务')
  }
  const { access_mode: accessMode, identity_mode: identityMode, source_digest: sourceDigest, provider_bindings: providers,
    sdk_machine_subject_id: subjectId, sdk_provider_binding_revision: revision } = control
  if (accessMode !== 'authenticated' || identityMode !== 'published' || typeof sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(sourceDigest)
    || typeof instance.source_ref !== 'string' || !/^git:[a-f0-9]{40}$/.test(instance.source_ref)
    || typeof instance.instance_id !== 'string' || !sdkOperationId.test(instance.instance_id) || typeof subjectId !== 'string' || !subjectId
    || !providers || typeof providers !== 'object' || Array.isArray(providers)
    || revision !== undefined && (typeof revision !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(revision))) {
    throw new Error('受控 SDK 的固定来源、机器主体或提供方绑定登记无效')
  }
  const groups = nativeMcpGroupIds(control.native_mcp_group_ids)
  if (control.native_mcp_group_ids !== undefined && groups === undefined) throw new Error('受控 SDK 的发布组登记无效')
  const expected: SdkMachineRegistration = {
    scope: { workspaceId: operation.workspace_id, agentId, instanceId: operation.instance_id,
      runtimeInstanceId: instance.instance_id, runtimeGeneration: operation.id, operationId: operation.id, sourceRef: instance.source_ref, sourceDigest },
    subjectId, providers: structuredClone(providers),
    ...(revision !== undefined ? { expectedProviderBindingRevision: revision } : {}),
    ...(groups !== undefined ? { nativeMcpGroupIds: [...groups] } : {}),
  }
  if (revision !== undefined && revision !== await authority.prepare?.({ agentId, instanceId: operation.instance_id, subjectId, providers: expected.providers })) {
    throw new Error('受控 SDK 已登记的提供方绑定变化，请核对登记与服务配置')
  }
  return openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: scratch }, expected, authority, request.input)
}

type SdkHandlerOptions = {
  modelPolicy?: SdkModelPolicy; worker?: string; cli?: string; stopCli?: string
  onChange?: () => void; control?: SdkControlAuthority
}

function sdkOperationStore(root: string) {
  const base = join(root, sdkOperationsRelative)
  const workspace = workspaceIdentity(root)
  const newScratch = () => allocateCommandScratch(dirname(programRoot()), root)
  const save = (directory: string, operation: StoredSdkOperation) => {
    const scratch = newScratch()
    try { saveSdkOperation(directory, operation, scratch.path) }
    finally { closeSdkScratch(scratch) }
  }
  const read = (id: string) => {
    const directory = sdkOperationPath(root, id)
    const operation = readSdkOperation(directory)
    if (operation.id !== id || operation.workspace_id !== workspace.id) throw new Error('操作不属于当前工作区')
    const expectWorker = awaitingWorker(operation) ? Date.now() - Date.parse(operation.updated_at) > 30_000
      : ['running', 'stopping'].includes(operation.status)
    if (expectWorker && !workerAlive(operation, directory)) {
      operation.status = 'unknown'
      operation.error = '执行进程已断开，结果尚未核对；请停止原实例后再执行，平台不会自动重跑。'
      save(directory, operation)
    }
    return operation
  }
  const list = () => !existsSync(base) ? [] : readdirSync(base).filter(name => sdkOperationId.test(name)).flatMap(id => {
    try { return [read(id)] } catch { return [] }
  }).sort((a, b) => b.created_at.localeCompare(a.created_at))
  return { base, workspaceId: workspace.id, read, list, save, newScratch }
}

type SdkOperationStore = ReturnType<typeof sdkOperationStore>
type SdkSource = { source: string; agentId: string; candidate: string; unfrozenVariant: boolean }

function sdkSource(root: string, body: Record<string, unknown>): SdkSource {
  const source = text(body, 'source'), contract = runtimeSource(root, source)
  const candidate = dataPath(contract.repository_root, contract.asset_root)
  if (contract.profile !== 'sdk') throw new Error('该版本使用 Web 方式，请选择 TypeScript SDK 版本')
  return { source, agentId: contract.agent_id, candidate, unfrozenVariant: Boolean(contract.variant_id && !contract.source_commit) }
}

function sdkStartRequest(body: Record<string, unknown>, source: string) {
  if (Object.keys(body).some(key => !startKeys.has(key))) throw new Error('SDK 启动请求包含未知字段')
  const id = operationId(body.request_id), instance = text(body, 'instance_id'), input = text(body, 'input'), session = body.session_id
  if (!NAME.test(instance) || instance.length > 100) throw new Error('实例名必须是小写 kebab-case，且不超过 100 个字符')
  if (Buffer.byteLength(input) > 128 * 1024) throw new Error('调试输入超过 128 KiB，请缩短后重试')
  if (session !== undefined && (typeof session !== 'string' || !session.trim() || session.length > 256)) {
    throw new Error('Session 标识必须为不超过 256 个字符的非空字符串')
  }
  const request = { source, instance_id: instance, input, ...(session ? { session_id: session } : {}) }
  const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
  return { id, instance, fingerprint, request }
}

type SdkStart = ReturnType<typeof sdkStartRequest>
type SdkModelPreparation = PromiseSettledResult<Awaited<ReturnType<SdkModelPolicy>>>

async function launchSdkOperation(root: string, store: SdkOperationStore, options: SdkHandlerOptions, source: SdkSource,
  { id, instance, fingerprint, request }: SdkStart, worker: string, model: SdkModelPreparation | undefined, signal?: AbortSignal) {
  const directory = sdkOperationPath(root, id), controlRoot = dirname(programRoot())
  ensureDirectory(controlRoot, relative(controlRoot, store.base))
  const scratch = store.newScratch()
  const now = new Date().toISOString()
  const operation: StoredSdkOperation = { id, request_id: id, fingerprint, workspace_id: store.workspaceId, source: source.source,
    instance_id: instance, status: 'starting', created_at: now, updated_at: now, events: [], temporary: basename(scratch.path) }
  let control: Awaited<ReturnType<typeof reserveSdkControl>> = undefined
  let workerStarted = false, reserved = false
  try {
    mkdirSync(directory, { mode: 0o700 })
    reserved = true
    saveSdkOperation(directory, operation, scratch.path)
    const { input, session_id } = request
    writeFileSync(join(scratch.path, 'input.json'), JSON.stringify({ input, session_id }), { mode: 0o600 })
    if (model?.status === 'rejected') throw model.reason
    const projected = model?.value
    control = await reserveSdkControl(root, operation, source.agentId, directory, scratch.path, request, options.control)
    if (existsSync(join(scratch.path, 'stop-requested'))) {
      operation.status = 'stopped'; saveSdkOperation(directory, operation, scratch.path)
      return operation
    }
    signal?.throwIfAborted()
    if (projected) writeFileSync(join(scratch.path, 'model-policy.json'), JSON.stringify(projected.policy), { mode: 0o600 })
    writeFileSync(join(scratch.path, 'worker.json'), JSON.stringify({ root, program: programRoot(), cli: options.cli, stopCli: options.stopCli,
      secret_env_keys: Object.keys(projected?.environment ?? {}), model_policy: Boolean(projected), controlFile: control?.controlFile }), { mode: 0o600 })
    const descriptor = openSync(join(directory, 'worker.log'), 'a', 0o600)
    try {
      const child = spawn(process.execPath, [worker, directory, scratch.path], { detached: true, stdio: ['ignore', descriptor, descriptor],
        cwd: root, env: { ...withoutPlatformInjectedModelCredential(), ...projected?.environment, HARNESS_PROGRAM_ROOT: programRoot(),
          HARNESS_ASSET_ROOT: root, TMPDIR: scratch.path, TMP: scratch.path, TEMP: scratch.path } })
      child.once('close', () => {
        if (workerStarted) disposeSdkLaunch(scratch, control).catch(reportControlCleanupFailure)
      })
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => { workerStarted = true; resolve() })
        child.once('error', reject)
      })
      child.unref()
    } finally { closeSync(descriptor) }
    options.onChange?.()
    return store.read(id)
  } catch (error) {
    if (!workerStarted && reserved) {
      operation.status = 'failed'; operation.error = redactText((error as Error).message)
      saveSdkOperation(directory, operation, scratch.path)
    }
    throw error
  } finally {
    if (!workerStarted) await disposeSdkLaunch(scratch, control)
  }
}

function sdkStarter(root: string, store: SdkOperationStore, options: SdkHandlerOptions) {
  const preparing = new Map<string, { instance: string; fingerprint: string; projection: ReturnType<SdkModelPolicy> }>()
  function previousStart({ id, fingerprint }: SdkStart) {
    if (!existsSync(join(store.base, id))) return
    const previous = store.read(id)
    if (previous.fingerprint !== fingerprint) throw new Error('同一请求标识已用于其他输入，请使用新的请求标识')
    return previous
  }
  function assertStartAvailable({ id, instance, fingerprint }: SdkStart) {
    const current = preparing.get(id)
    if (current && current.fingerprint !== fingerprint) throw new Error('同一请求标识已用于其他输入，请使用新的请求标识')
    if ([...preparing.entries()].some(([other, entry]) => other !== id && entry.instance === instance)
      || store.list().some(item => item.instance_id === instance && ACTIVE.has(item.status))) {
      throw new Error('该实例已有执行或待核对操作，请先查看或停止原操作')
    }
  }
  function prepareModel({ id, instance, fingerprint }: SdkStart, { agentId, candidate }: SdkSource, policy: SdkModelPolicy) {
    const previous = preparing.get(id)
    if (previous) return previous
    const projection = Promise.resolve().then(() => policy(agentId, instanceModelSelection(programRoot(), root, instance), candidate, instance))
    const entry = { instance, fingerprint, projection }
    preparing.set(id, entry)
    return entry
  }
  return async (body: Record<string, unknown>, source: SdkSource, signal?: AbortSignal) => {
    const start = sdkStartRequest(body, source.source)
    const previous = previousStart(start)
    if (previous) return previous
    if (source.unfrozenVariant) throw new Error('变体实例须使用已冻结的 Git 提交')
    assertStartAvailable(start)
    const worker = options.worker ?? fileURLToPath(new URL('./worker.js', import.meta.url))
    if (!existsSync(worker)) throw new Error('SDK 调试程序尚未构建，请先构建平台插件')
    const policy = options.modelPolicy
    const preparation = policy && prepareModel(start, source, policy)
    const model = preparation ? (await Promise.allSettled([preparation.projection]))[0] : undefined
    if (preparation && preparing.get(start.id) === preparation) preparing.delete(start.id)
    signal?.throwIfAborted()
    if (preparation) {
      const committed = previousStart(start)
      if (committed) return committed
      assertStartAvailable(start)
    }
    return launchSdkOperation(root, store, options, source, start, worker, model, signal)
  }
}

async function requestSdkStop(root: string, store: SdkOperationStore, options: SdkHandlerOptions, id: string) {
  const directory = sdkOperationPath(root, id), operation = store.read(id)
  if (!ACTIVE.has(operation.status)) return operation
  if (operation.status === 'unknown') {
    const current = await sdkInstance(root, operation)
    if (current) assertSdkInstance(root, operation, current)
  }
  const alive = workerAlive(operation, directory), pending = awaitingWorker(operation)
  if (alive || pending) {
    writeFileSync(join(sdkOperationScratchPath(root, operation.temporary), 'stop-requested'), '', { mode: 0o600 })
  }
  if (alive) process.kill(operation.worker_pid!, 'SIGTERM')
  else if (operation.status === 'starting') {
    operation.status = 'stopping'; store.save(directory, operation)
  } else if (!pending) {
    await stopSdkInstance(root, operation, options.stopCli ?? join(programRoot(), 'packages/runtime/hep-business-runtime/adapter/managed-instance-stop.mts'),
      { ...withoutPlatformInjectedModelCredential(), HARNESS_ASSET_ROOT: root })
    operation.status = 'stopped'; operation.final_response = ''; operation.error = undefined
    store.save(directory, operation)
  }
  options.onChange?.()
  return store.read(id)
}

function sdkGuide(workspaceId: string, { source, candidate }: SdkSource) {
  const readAsset = (file: string) => readFileSync(dataPath(candidate, file), 'utf8')
  return { workspace_id: workspaceId, profile: 'sdk', source,
    markdown: readAsset('sdk/README.md'), example: readAsset('sdk/example.ts') }
}

function sdkHistory(store: SdkOperationStore, source: unknown) {
  const operations = store.list()
  if (!source) return operations.map(publicOperation)
  const selector = String(source)
  const filter = /^(business|experiment):/.test(selector) ? selector : `experiment:${selector}`
  return operations.filter(item => item.source === filter).map(publicOperation)
}

export function createSdkHandler(root: string, options: SdkHandlerOptions = {}): ConnectionRpcHandler {
  const store = sdkOperationStore(root)
  const start = sdkStarter(root, store, options)
  return async (endpoint, payload, signal) => {
    try {
      signal?.throwIfAborted()
      const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {}
      switch (endpoint) {
        case 'status': {
          const operation = store.read(operationId(body.operation_id))
          const receipt = readSdkControlReceipt(sdkOperationPath(root, operation.id), operation.workspace_id, operation.instance_id, operation.id)
          return { ok: true, value: receipt ? { ...publicOperation(operation), control_ack: receipt } : publicOperation(operation) }
        }
        case 'list':
          return { ok: true, value: sdkHistory(store, body.source) }
        case 'guide':
          return { ok: true, value: sdkGuide(store.workspaceId, sdkSource(root, body)) }
        case 'start':
          return { ok: true, value: publicOperation(await start(body, sdkSource(root, body), signal)) }
        case 'stop':
          return { ok: true, value: publicOperation(await requestSdkStop(root, store, options, operationId(body.operation_id))) }
        default:
          throw new Error('未知 SDK 操作')
      }
    } catch (error) {
      if (signal?.aborted && error === signal.reason) return { ok: false, error: { code: 'aborted', message: 'SDK 操作已取消', details: {} } }
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
      return { ok: false, error: { code: missing ? 'not_found' : 'sdk_operation_failed', message: missing ? 'SDK 调试操作或接入资料不存在' : redactText((error as Error).message), details: {} } }
    }
  }
}
