import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import type { Socket } from 'node:net'
import { dirname, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import type { ConfinedArgv, SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { bindPtcRootRegistry, RuntimeHost } from '@harness-engineering-platform/hep-business-control-client/dsh-adapter'
import { openSdkPtcWorker, waitSdkPtcWorker, type SdkControlConnection } from './sdk-control-client.mts'

type Control = NonNullable<RuntimeHost['ptcRoot']>
type RootExecution = Parameters<Control['witness']>[0]
type Binding = { sessionId: string; bindingDigest: string }
type ApprovedResult = { value: unknown; content: ToolExecutionResult['content'] }
type Lease = { exec: RootExecution; socket: Socket; actionId: string; program: string; signal: AbortSignal;
  live: boolean; spec?: PtcRunSpec; spawned?: boolean; reclaimed?: boolean; result?: unknown }

const workerCwd = '/.tmp/ptc-work'
const node = '/usr/local/bin/node'
const workerEntry = '/opt/dsh/packages/ptc-runtime/ptc-runtime-node/lib/process.js'
const frameLimit = 1024 * 1024
const maxTimeoutMs = 50_000
const workerArgv = [node, '--max-old-space-size=128', '--experimental-vm-modules', workerEntry, String(frameLimit)]
const unavailable = () => new Error('SDK 隔离程序未完成本次授权执行')

export function sdkPtcProgramDigest(program: string): string {
  if (!program || !program.isWellFormed()) throw unavailable()
  const prefix = 'async function __dsh_program__() {\n'
  const suffix = '\n}'
  try {
    const source = stripTypeScriptTypes(prefix + program + suffix).slice(prefix.length, -suffix.length)
    return 'sha256:' + createHash('sha256').update(source).digest('hex')
  } catch { throw unavailable() }
}

async function nativePackages() {
  const entry = realpathSync(process.argv[1] ?? '')
  const installation = resolve(dirname(entry), '../../../..') + sep
  const fromCli = createRequire(entry)
  const base = realpathSync(fromCli.resolve('@deepseek-ai/dsh-base/package.json'))
  if (!base.startsWith(installation)) throw unavailable()
  const fromBase = createRequire(base)
  const load = (name: string) => {
    const path = realpathSync(fromBase.resolve(name))
    if (!path.startsWith(installation)) throw unavailable()
    return pathToFileURL(path).href
  }
  const [runtime, executor] = await Promise.all([
    import(load('@deepseek-ai/dsh-ptc-runtime-node')) as Promise<typeof import('@deepseek-ai/dsh-ptc-runtime-node')>,
    import(load('@deepseek-ai/dsh-tool-registry-ptc')) as Promise<typeof import('@deepseek-ai/dsh-tool-registry-ptc')>,
  ])
  if (typeof runtime.NodePtcRuntime !== 'function' || typeof executor.PtcToolRegistry !== 'function') throw unavailable()
  return { NodePtcRuntime: runtime.NodePtcRuntime, PtcToolRegistry: executor.PtcToolRegistry }
}

function subprocessHandle(lease: Lease, waitForWorker: (lease: Lease) => Promise<void>): SubprocessHandle {
  const socket = lease.socket
  const closed = new Promise<boolean>(resolve => socket.once('close', hadError => resolve(hadError)))
  const done = closed.then(hadError => ({ exitCode: hadError ? 1 : 0, signal: null }))
  let drained: Promise<boolean> | undefined
  queueMicrotask(() => socket.resume())
  return {
    stdin: undefined, stdout: Readable.from([]), stderr: Readable.from([]), control: socket, collected: {}, done,
    terminate: () => socket.destroy(),
    waitForExit: () => drained ??= closed.then(async hadError => {
      await waitForWorker(lease)
      if (hadError) throw unavailable()
      lease.reclaimed = true
      return true
    }),
  }
}

function mountRuntime(agentCtx: Context, { NodePtcRuntime, PtcToolRegistry }: Awaited<ReturnType<typeof nativePackages>>,
  current: () => Lease, waitForWorker: (lease: Lease) => Promise<void>) {
  const realm = agentCtx.isolate('ptcRuntime').isolate('subprocess').isolate('sandbox')
  class ControlledNodeRuntime extends NodePtcRuntime {
    override get sandboxMode() { return undefined }

    override resolve(request: PtcRunRequest) {
      const lease = current()
      if (lease.spec || request.program !== lease.program || request.stateOwner !== lease.exec.agent || request.sandboxPolicy !== undefined) throw unavailable()
      const spec = super.resolve({ ...request, cwd: workerCwd, stateOwner: undefined,
        sandboxPolicy: { mode: 'read-only', workspaceRoot: workerCwd } })
      lease.spec = spec
      return spec
    }

    override async run(spec: PtcRunSpec): Promise<PtcRunResult> {
      const lease = current()
      if (spec !== lease.spec || spec.program !== lease.program || lease.spawned || spec.signal?.aborted) throw unavailable()
      const result = await super.run(spec)
      if (result.error || !lease.reclaimed || lease.signal.aborted || result.sandbox?.enforcement !== 'full'
        || result.sandbox.mode !== 'read-only' || result.sandbox.denied) throw unavailable()
      lease.result = structuredClone({ logs: result.logs, ...(result.value !== undefined && { result: result.value }), sandbox: result.sandbox })
      return result
    }
  }
  const subprocess = {
    async resolveExecutable(command: string, _env: unknown, signal?: AbortSignal) {
      current()
      signal?.throwIfAborted()
      if (command !== node) throw unavailable()
      return node
    },
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      const lease = current()
      if (lease.spawned || lease.socket.destroyed || spec.cwd !== workerCwd || !isDeepStrictEqual(spec.argv, workerArgv)
        || !isDeepStrictEqual(spec.stdio, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', control: 'pipe' })) throw unavailable()
      lease.spawned = true
      return subprocessHandle(lease, waitForWorker)
    },
  }
  const sandbox = {
    async confine(argv: string[], policy: SandboxExecutionPolicy, signal: AbortSignal): Promise<ConfinedArgv> {
      current()
      signal.throwIfAborted()
      if (policy.mode !== 'read-only' || policy.workspaceRoot !== workerCwd || !isDeepStrictEqual(argv, workerArgv)) throw unavailable()
      return { argv, enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
    },
  }
  let registry: InstanceType<typeof PtcToolRegistry> | undefined
  const fiber = realm.plugin({ name: 'hep-sdk-isolated-ptc-runtime', async apply(ctx: Context) {
    ctx.provide('subprocess', subprocess as Context['subprocess'])
    ctx.provide('sandbox', sandbox as Context['sandbox'])
    await ctx.plugin(ControlledNodeRuntime, { executionMode: 'per-call', scriptPersistence: false,
      timeoutMs: maxTimeoutMs, maxTimeoutMs, maxMessageBytes: frameLimit, maxOutputBytes: 32 * 1024, maxOldGenerationSizeMb: 128,
      launch: { kind: 'node-script', executable: node, bootstrapPath: workerEntry } })
    await ctx.inject(['tools', 'systemPrompt', 'ptcRuntime', 'workingDirectory'], inner => {
      registry = new PtcToolRegistry(inner, { name: 'run_code' })
      inner.effect(() => () => { registry = undefined })
    })
  } })
  return { fiber, registry: () => registry }
}

function successfulResult(result: unknown, value: unknown): ToolExecutionResult & { isError: false } {
  const actual = result as ToolExecutionResult | undefined
  if (!actual || actual.isError !== false || value === undefined || !isDeepStrictEqual(actual.value, value) || !Array.isArray(actual.content)
    || Object.hasOwn(actual, 'meta') || Object.hasOwn(actual, 'additionalContexts') || Object.hasOwn(actual, 'concludesTurn')) throw unavailable()
  return actual
}

export async function installSdkPtcRuntime(agentCtx: Context, connection: SdkControlConnection, binding: Binding,
  bindRegistry: typeof bindPtcRootRegistry, admits: (exec: RootExecution) => boolean, lifetime: AbortSignal) {
  const installed = new AbortController()
  const signal = AbortSignal.any([lifetime, installed.signal])
  const roots = new AsyncLocalStorage<Lease>()
  const results = new WeakMap<symbol, { exec: RootExecution; snapshot: ApprovedResult }>()
  const consumed = new WeakSet<symbol>()
  let busy = false
  const current = () => {
    const lease = roots.getStore()
    if (!lease?.live || lease.signal.aborted) throw unavailable()
    return lease
  }
  const waitForWorker = ({ actionId }: Lease) => waitSdkPtcWorker(connection, binding, actionId, AbortSignal.timeout(15_000))
  signal.throwIfAborted()
  const packages = await nativePackages()
  signal.throwIfAborted()
  const mounted = mountRuntime(agentCtx, packages, current, waitForWorker)
  const { fiber } = mounted
  const dispose = async () => { installed.abort(); await fiber.dispose() }
  let registry: NonNullable<ReturnType<typeof mounted.registry>>
  let wrapped: ReturnType<typeof bindPtcRootRegistry>
  try {
    await fiber
    signal.throwIfAborted()
    const ptc = mounted.registry()
    if (!ptc) throw unavailable()
    registry = ptc
    wrapped = bindRegistry(registry, admits, signal)
  }
  catch (error) { await dispose(); throw error }
  const control: Control = {
    witness: wrapped.witness,
    async authorize(exec, dispatch) {
      if (busy || consumed.has(exec.token) || exec.agent?.session.id !== binding.sessionId || !wrapped.witness(exec)) throw unavailable()
      const raw = (exec.arguments as { code?: unknown } | null)?.code
      if (typeof raw !== 'string') throw unavailable()
      const actionId = randomUUID()
      const programDigest = sdkPtcProgramDigest(raw)
      const active = AbortSignal.any([signal, exec.signal])
      consumed.add(exec.token)
      busy = true
      try {
        const socket = await openSdkPtcWorker(connection, binding, { actionId, programDigest }, active)
        const lease: Lease = { exec, socket, actionId, program: raw, signal: active, live: true }
        try {
          const actual = await roots.run(lease, () => dispatch(active))
          active.throwIfAborted()
          if (!lease.reclaimed) throw unavailable()
          const committed = successfulResult(actual, lease.result)
          results.set(exec.token, { exec, snapshot: structuredClone({ value: committed.value, content: committed.content }) })
          return actual
        } finally {
          lease.live = false
          if (!socket.closed) {
            const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
            socket.destroy()
            await closed
          }
          if (!lease.reclaimed) await waitForWorker(lease)
        }
      } finally { busy = false }
    },
  }
  return {
    registry, control,
    parent(exec: RootExecution) {
      const lease = roots.getStore(), root = lease?.exec
      if (!root || !lease.live || !lease.spawned || lease.reclaimed || lease.signal.aborted || exec.signal.aborted) return
      if (exec.parent?.token === root.token && exec.rootCallId === root.callId && exec.callId && exec.callId !== root.callId
        && exec.agent === root.agent && exec.toolStep === root.toolStep && wrapped.witness(root)) return root
    },
    approvedResult(exec: RootExecution) {
      const result = results.get(exec.token)
      if (!signal.aborted && !exec.signal.aborted && result?.exec === exec) return structuredClone(result.snapshot)
    },
    dispose,
  }
}
