import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Duplex } from 'node:stream'
import { promisify } from 'node:util'
import { composeProcessEnvironment } from '@harness-engineering-platform/hep-context/docker-process-environment'
import { isolatedPtcTemporaryRoot, isolatedPtcWorkerBootstrap, isolatedPtcWorkerDeadlineMs } from './ptc-worker-bootstrap.ts'

export interface IsolatedPtcWorker {
  control: Duplex
  done: Promise<void>
  close(): Promise<void>
}

const execute = promisify(execFile)
const dockerDeadlineMs = 12_000
const clientStopDeadlineMs = 1000
const sha256Pattern = /^sha256:[a-f0-9]{64}$/
const containerPattern = /^[a-f0-9]{64}$/
const ownerLabel = 'io.hep.sdk-ptc.owner'
const containerUser = '1000:1000'
const node = '/usr/local/bin/node'
const work = isolatedPtcTemporaryRoot
const tmpfsOptions = 'rw,nosuid,nodev,noexec,mode=1777,size=16m'
const dockerConnectionOverrides = ['DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR'] as const

function workerDockerEnvironment(dockerEnvironment?: NodeJS.ProcessEnv) {
  const overrides: NodeJS.ProcessEnv = {}
  for (const key of dockerConnectionOverrides) {
    const value = dockerEnvironment?.[key]
    if (value !== undefined) overrides[key] = value
  }
  return composeProcessEnvironment(overrides)
}

type Boundary = {
  id: string; name: string; image: string; owner: string; user: string; network: string;
  readOnly: boolean; privileged: boolean; capabilities: string[] | null; security: string[] | null;
  binds: string[] | null; mounts: { Type: string; Destination: string }[]; tmpfs: Record<string, string> | null;
}

type Runtime = { name: string; owner: string; imageId: string; programDigest: string; cliVersion: string; env: NodeJS.ProcessEnv; id?: string }

async function docker(env: NodeJS.ProcessEnv, args: string[], signal?: AbortSignal) {
  const { stdout } = await execute('docker', args, { env, encoding: 'utf8', timeout: dockerDeadlineMs, maxBuffer: 128 * 1024, signal })
  return stdout.trim()
}

async function assertImageHasNoVolumes(runtime: Runtime, signal: AbortSignal) {
  let volumes: unknown
  try { volumes = JSON.parse(await docker(runtime.env, ['image', 'inspect', '--format', '{{json .Config.Volumes}}', runtime.imageId], signal)) }
  catch {
    signal.throwIfAborted()
    throw new Error('无法核对受控 PTC 的已固定镜像')
  }
  if (volumes !== null && (typeof volumes !== 'object' || Array.isArray(volumes) || Object.keys(volumes).length)) {
    throw new Error('受控 PTC 不允许镜像声明挂载卷')
  }
}

async function inspect(runtime: Runtime, id: string): Promise<Boundary> {
  const format = `{"id":{{json .Id}},"name":{{json .Name}},"image":{{json .Image}},"owner":{{json (index .Config.Labels "${ownerLabel}")}},` +
    '"user":{{json .Config.User}},"network":{{json .HostConfig.NetworkMode}},"readOnly":{{json .HostConfig.ReadonlyRootfs}},' +
    '"privileged":{{json .HostConfig.Privileged}},"capabilities":{{json .HostConfig.CapDrop}},"security":{{json .HostConfig.SecurityOpt}},' +
    '"binds":{{json .HostConfig.Binds}},"mounts":{{json .Mounts}},"tmpfs":{{json .HostConfig.Tmpfs}}}'
  try { return JSON.parse(await docker(runtime.env, ['container', 'inspect', '--format', format, id])) }
  catch { throw new Error('无法核对受控 PTC 容器身份') }
}

function owned(runtime: Runtime, id: string, observed: Boundary) {
  return observed?.id === id && observed.owner === runtime.owner && observed.image === runtime.imageId
}

function assertBoundary(runtime: Runtime, id: string, observed: Boundary) {
  if (!owned(runtime, id, observed) || observed.name !== '/' + runtime.name || observed.user !== containerUser || observed.network !== 'none'
    || observed.readOnly !== true || observed.privileged !== false || !Array.isArray(observed.capabilities) || !observed.capabilities.includes('ALL')
    || !Array.isArray(observed.security) || !observed.security.some(option => option === 'no-new-privileges' || option === 'no-new-privileges:true')
    || (observed.binds !== null && (!Array.isArray(observed.binds) || observed.binds.length)) || !Array.isArray(observed.mounts)
    || observed.tmpfs?.[work] !== tmpfsOptions || Object.keys(observed.tmpfs).length !== 1
    || observed.mounts.some(mount => mount.Type !== 'tmpfs' || mount.Destination !== work)) {
    throw new Error('受控 PTC 容器身份或隔离边界与宿主启动合同不符')
  }
}

async function removeOwnedContainer(runtime: Runtime) {
  const query = ['container', 'ls', '--all', '--quiet', '--no-trunc', '--filter']
  try {
    const id = await docker(runtime.env, [...query, runtime.id ? `id=${runtime.id}` : `name=^/${runtime.name}$`])
    if (!id) return
    if (!containerPattern.test(id) || runtime.id && id !== runtime.id) throw new Error()
    const observed = await inspect(runtime, id)
    if (!owned(runtime, id, observed) || !runtime.id && observed.name !== '/' + runtime.name) throw new Error()
    try { await docker(runtime.env, ['container', 'rm', '--force', id]) } catch { }
    if (await docker(runtime.env, [...query, `id=${id}`])) throw new Error()
  } catch {
    throw new Error('无法确认受控 PTC 容器已回收：' + runtime.name)
  }
}

function createArguments(runtime: Runtime) {
  return ['create', '--name', runtime.name, '--label', ownerLabel + '=' + runtime.owner,
    '--pull', 'never', '--interactive', '--init', '--read-only', '--network', 'none', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--no-healthcheck', '--log-driver', 'none', '--pids-limit', '48', '--cpus', '1',
    '--memory', '256m', '--memory-swap', '256m', '--shm-size', '16m', '--user', containerUser,
    '--tmpfs', work + ':' + tmpfsOptions, '--workdir', work, '--env', 'HOME=' + work, '--env', 'DSH_HOME=' + work,
    '--env', 'TMPDIR=' + work, '--env', 'TEMP=' + work, '--env', 'TMP=' + work,
    '--env', 'NODE_OPTIONS=', '--entrypoint', node, runtime.imageId,
    '--input-type=module', '-e', isolatedPtcWorkerBootstrap, '--', runtime.cliVersion, runtime.programDigest]
}

function waitForExit(exited: Promise<unknown>) {
  let timeout: NodeJS.Timeout | undefined
  return Promise.race([exited.then(() => true), new Promise<boolean>(resolve => { timeout = setTimeout(resolve, clientStopDeadlineMs, false) })])
    .finally(() => clearTimeout(timeout))
}

function attach(runtime: Runtime, id: string, signal: AbortSignal) {
  const child = spawn('docker', ['start', '--attach', '--interactive', id], { env: runtime.env, stdio: ['pipe', 'pipe', 'ignore'] })
  const control = Duplex.from({ readable: child.stdout, writable: child.stdin })
  control.on('error', () => {})
  const exited = new Promise<number | null>(resolve => {
    child.once('error', () => resolve(null))
    child.once('close', code => resolve(code))
  })
  const started = once(child, 'spawn')
  let stopping = false
  let cleanup: Promise<void> | undefined
  const abort = () => { void close().catch(() => {}) }
  async function reclaim() {
    signal.removeEventListener('abort', abort)
    try { await removeOwnedContainer(runtime) }
    finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      if (!await waitForExit(exited)) {
        child.kill('SIGKILL')
        if (!await waitForExit(exited)) throw new Error('无法确认受控 PTC Docker 客户端已退出：' + runtime.name)
      }
    }
  }
  function close() {
    stopping = true
    control.destroy()
    return cleanup ??= reclaim()
  }
  const done = exited.then(async code => {
    const expectedExit = stopping
    await (cleanup ??= reclaim())
    if (code !== 0 && !expectedExit) throw new Error('受控 PTC 容器执行失败')
  })
  void done.catch(() => {})
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  return { worker: { control, close, done }, started }
}

export async function startIsolatedPtcWorker(imageId: string, programDigest: string, signal: AbortSignal, cliVersion: string,
  dockerEnvironment?: NodeJS.ProcessEnv): Promise<IsolatedPtcWorker> {
  if (!sha256Pattern.test(imageId)) throw new Error('受控 PTC 需要当前 SDK 的不可变镜像 ID')
  if (!sha256Pattern.test(programDigest)) throw new Error('受控 PTC 需要已授权的程序摘要')
  if (typeof cliVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(cliVersion)) {
    throw new Error('受控 PTC 需要锁定的 DSH CLI 版本')
  }
  const active = AbortSignal.any([signal, AbortSignal.timeout(isolatedPtcWorkerDeadlineMs)])
  active.throwIfAborted()
  const runtime: Runtime = { name: 'hep-sdk-ptc-' + randomUUID(), owner: randomUUID(), imageId, programDigest, cliVersion,
    env: workerDockerEnvironment(dockerEnvironment) }
  await assertImageHasNoVolumes(runtime, active)
  active.throwIfAborted()

  let worker: IsolatedPtcWorker | undefined
  try {
    const id = await docker(runtime.env, createArguments(runtime))
    if (!containerPattern.test(id)) throw new Error('无法确认本次受控 PTC 容器 ID')
    runtime.id = id
    active.throwIfAborted()
    assertBoundary(runtime, id, await inspect(runtime, id))
    active.throwIfAborted()
    const attached = attach(runtime, id, active)
    worker = attached.worker
    await attached.started
    active.throwIfAborted()
    return worker
  } catch (error) {
    if (worker) await worker.close()
    else await removeOwnedContainer(runtime)
    if (active.aborted) active.throwIfAborted()
    if (error instanceof Error && !(error as NodeJS.ErrnoException).code) throw error
    throw new Error('受控 PTC 容器未能启动')
  }
}
