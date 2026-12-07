import { workspaceLocalPath } from '../../../paths.mts'
import { evaluationEnabled, evaluationStaging } from '../../../store/evaluation-registration.mts'
import { businessAgentsRoot, instanceStateRoot, workspaceConfigPath, workspaceIdentity } from '../workspace.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, statSync, watch } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { gatewayProjectionPath } from '../business-control/route-projection.ts'
import { PLATFORM_DOMAINS, type PlatformDomain } from './client.ts'

export type PlatformInvalidation = { revision: number; domains: PlatformDomain[]; ids: string[] }
type Options = { docker?: boolean; stateRoot?: string; minIntervalMs?: number }
const IGNORED = new Set(['node_modules', '.git', '.venv', '__pycache__', 'lib', 'dist', '.cache', 'cache', 'asset-file-cache.json', 'history', 'RuntimeHOME', 'dsh-home', 'sessions', 'attachments'])
const RUN_DIRECTORY = /^run-/
const INSTANCE_DIRECTORY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CONTAINER_LIFECYCLE_EVENTS = new Set(['create', 'start', 'stop', 'restart', 'die', 'destroy', 'kill', 'oom', 'pause', 'unpause', 'rename', 'health_status'])

/** 观察已有事实源；通知只含稳定标识，不携带文件内容、配置或运行日志。 */
export function createPlatformEvents(assetRoot: string, options: Options = {}) {
  const root = resolve(assetRoot)
  const minIntervalMs = options.minIntervalMs ?? 1000
  let revision = 0
  let started = false
  let disposed = false
  let lastSent = 0
  const listeners = new Set<(event: PlatformInvalidation) => void>()
  const watchers = new Map<string, { close(): void }>()
  const pollingDirectories = new Set<string>()
  const streams = new Set<() => void>()
  let rescan: ReturnType<typeof setTimeout> | undefined
  let docker: ChildProcess | undefined
  let dockerRetry: ReturnType<typeof setTimeout> | undefined
  let pending: ReturnType<typeof setTimeout> | undefined
  const pendingDomains = new Set<PlatformDomain>()
  const pendingIds = new Set<string>()
  const notify = (domains: readonly PlatformDomain[], ids: readonly string[] = []) => {
    if (disposed) return
    for (const domain of domains) pendingDomains.add(domain)
    for (const id of ids) if (/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) pendingIds.add(id)
    if (pending) return
    // 首次通知保留 100ms 合并窗口；持续写入时按最小间隔发送，避免把文件变化放大成每秒多帧。
    const wait = Math.max(100, lastSent + minIntervalMs - Date.now())
    pending = setTimeout(() => {
      pending = undefined
      lastSent = Date.now()
      const event = { revision: ++revision, domains: [...pendingDomains], ids: [...pendingIds] }
      pendingDomains.clear(); pendingIds.clear()
      for (const listener of listeners) listener(event)
    }, wait)
  }
  const stateRoot = instanceStateRoot(root, options.stateRoot)
  function relevant(path: string) {
    const parts = path.split(sep)
    return !parts.some(part => IGNORED.has(part) || part === 'credentials' || part.endsWith('.llm-api-key'))
      && !/\.(?:tmp|swp|log)$/.test(path)
  }
  function sourceFile(name: string) {
    return relevant(name) && /\.(?:md|ya?ml|jsonl?|[cm]?js|[jt]sx?|toml|txt|csv|py|sh|svg)$/.test(name)
  }
  const matches = (name: string, filename?: string | string[]) => !filename || (Array.isArray(filename) ? filename.includes(name) : name === filename)
  function entries(directory: string, filename?: string | string[]) {
    try {
      return readdirSync(directory, { withFileTypes: true }).filter(entry => relevant(entry.name)
        && matches(entry.name, filename) && (entry.isDirectory() || (entry.isFile() && sourceFile(entry.name))))
    } catch { return [] }
  }
  function metadata(path: string) {
    try { return statSync(path, { bigint: true, throwIfNoEntry: false }) }
    catch { return undefined }
  }
  function observeSnapshot(path: string, read: () => string, changed: () => void) {
    // start 返回前固定基线；首次异步 stat 若晚于写入，不能把刚出现的 Run 当成旧状态。
    let previous = read()
    const timer = setInterval(() => {
      const current = read()
      if (current === previous) return
      previous = current
      changed()
    }, 1000)
    timer.unref()
    watchers.set(path, { close: () => clearInterval(timer) })
  }
  function observePolling(directory: string, domains: PlatformDomain[], filename?: string | string[], runRoots = false) {
    if (disposed) return
    const selected = () => entries(directory, filename).filter(entry => !runRoots || (entry.isDirectory() && RUN_DIRECTORY.test(entry.name)))
    if (!watchers.has(directory)) {
      observeSnapshot(directory, () => {
        const stat = metadata(directory)
        return JSON.stringify([stat?.dev.toString(), stat?.ino.toString(), selected().map(entry => entry.name).sort()])
      }, () => {
        notify(domains)
        if (!rescan) rescan = setTimeout(() => { rescan = undefined; scan() }, 80)
      })
    }
    for (const entry of selected()) {
      if (!entry.isFile()) continue
      const file = join(directory, entry.name)
      if (watchers.has(file)) continue
      observeSnapshot(file, () => {
        const stat = metadata(file)
        return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : ''
      }, () => notify(domains))
    }
  }
  function observe(directory: string, domains: PlatformDomain[], recursive: boolean, filename?: string | string[]) {
    if (!existsSync(directory)) return
    if (pollingDirectories.has(directory)) observePolling(directory, domains, filename)
    else if (!watchers.has(directory)) {
      try {
        const watcher = watch(directory, (kind, name) => {
          const changed = name?.toString()
          if (changed && (!relevant(changed) || !matches(changed, filename))) return
          // 目录增删仍需刷新；二进制文件内容变化无需重读业务数据。
          if (changed && !sourceFile(changed) && kind !== 'rename') return
          notify(domains)
          if (kind === 'rename' && !rescan) rescan = setTimeout(() => { rescan = undefined; scan() }, 80)
        })
        watcher.on('error', () => {
          watcher.close(); watchers.delete(directory); pollingDirectories.add(directory)
          observePolling(directory, domains, filename); notify(domains)
        })
        watchers.set(directory, watcher)
      } catch {
        // 共享桌面主机可能用尽 inotify；降级只 stat 事实源，不改变宿主限制。
        pollingDirectories.add(directory)
        observePolling(directory, domains, filename)
      }
    }
    if (!recursive) return
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !relevant(entry.name)) continue
        // Run 列表只观察生命周期事实，跳过高频 trace 和工具证据。
        if (entry.name === 'runs') { observeRunRoots(join(directory, entry.name), domains); continue }
        observe(join(directory, entry.name), domains, true)
      }
    } catch { /* 删除或重命名期间，父目录通知会重新核对。 */ }
  }
  /** 观察目录增删及列表依赖的低频事实，支持先建目录后写清单的 CLI Run。 */
  function observeRunRoots(directory: string, domains: PlatformDomain[]) {
    if (!existsSync(directory)) return
    if (pollingDirectories.has(directory)) observePolling(directory, domains, undefined, true)
    else if (!watchers.has(directory)) try {
      const watcher = watch(directory, (kind, name) => {
        if (kind !== 'rename') return
        const changed = name?.toString()
        if (changed && !RUN_DIRECTORY.test(changed)) return
        notify(domains)
        if (!rescan) rescan = setTimeout(() => { rescan = undefined; scan() }, 80)
      })
      watcher.on('error', () => {
        watcher.close(); watchers.delete(directory); pollingDirectories.add(directory)
        observePolling(directory, domains, undefined, true); notify(domains)
      })
      watchers.set(directory, watcher)
    } catch {
      // 文件监听额度不足时只比较 runs 目录的直接项，不进入 run 内部。
      pollingDirectories.add(directory)
      observePolling(directory, domains, undefined, true)
    }
    for (const entry of entries(directory)) {
      if (entry.isDirectory() && RUN_DIRECTORY.test(entry.name)) {
        observe(join(directory, entry.name), domains, false, ['run.yaml', 'summary.json', 'inputs.lock.json', 'analysis.json'])
      }
    }
  }
  function scan() {
    if (disposed) return
    for (const [directory, watcher] of watchers) if (!existsSync(directory)) { watcher.close(); watchers.delete(directory) }
    const business = businessAgentsRoot(root)
    observe(business, ['catalog', 'agents'], false, 'manifest.yaml')
    observe(join(business, 'agents'), ['catalog', 'agents'], true)
    // 数据库模式只观察本地执行中的暂存写入，封存后的目录由存储接口读取。
    observeRunRoots(evaluationEnabled() ? evaluationStaging(root) : join(root, 'evolution/runs'), ['catalog', 'agents'])
    observe(join(root, 'evolution/evidence'), ['agents'], true)
    observe(join(root, 'evolution/decisions'), ['agents'], true)
    observe(join(root, 'releases'), ['catalog', 'agents'], true)
    // 登记与授权是接入列表的事实源；只发失效通知，不发送配置或凭据内容。
    const configRoot = dirname(workspaceConfigPath(root, 'external-instances.json'))
    const compositionRoot = dirname(workspaceConfigPath(root, 'mcp-compositions.json'))
    if (compositionRoot === configRoot) observe(configRoot, ['mcp', 'instances'], false, ['mcp-compositions.json', 'external-instances.json', 'business-access.json'])
    else {
      observe(compositionRoot, ['mcp'], false, ['compositions.json', 'manager.json'])
      observe(join(compositionRoot, 'compositions'), ['mcp'], true)
      observe(configRoot, ['instances'], false, ['external-instances.json', 'business-access.json'])
    }
    if (!existsSync(configRoot)) observe(root, ['instances'], false, basename(configRoot))
    // 凭据变更仅触发身份元数据回读；监听不读取或广播秘密文件内容。
    observePolling(workspaceLocalPath(root, 'agent-access'), ['instances'], 'state.json')
    observePolling(workspaceLocalPath(root, 'external-instances/records'), ['instances'])
    observe(stateRoot, ['instances', 'agents'], false)
    for (const entry of entries(stateRoot)) if (entry.isDirectory() && INSTANCE_DIRECTORY.test(entry.name)) {
      observe(join(stateRoot, entry.name), ['instances', 'agents'], false, ['instance.json', 'provider-rebind.json', 'runtime-image-switch.json'])
    }
    const projection = gatewayProjectionPath(root)
    observe(dirname(projection), ['instances'], false, basename(projection))
    // 尚无实例目录时，观察其既有父目录以捕获首次登记。
    if (!existsSync(stateRoot)) observe(resolve(stateRoot, '..'), ['instances', 'agents'], false, basename(stateRoot))
  }
  function followDocker() {
    if (disposed || options.docker === false) return
    const workspaceId = workspaceIdentity(root).id
    docker = spawn('docker', ['events', '--filter', 'type=container', '--filter', 'label=com.docker.compose.project', '--format', '{{json .}}'], { stdio: ['ignore', 'pipe', 'ignore'] })
    let remaining = ''
    let missing = false
    docker.on('error', error => { missing = (error as NodeJS.ErrnoException).code === 'ENOENT' })
    docker.stdout?.on('data', chunk => {
      remaining += chunk.toString()
      const lines = remaining.split('\n'); remaining = lines.pop() ?? ''
      for (const line of lines) {
        try {
          const event = JSON.parse(line)
          const labels = event.Actor?.Attributes
          const belongs = labels?.['io.hep.workspace'] === workspaceId
            || !labels?.['io.hep.workspace'] && labels?.['com.docker.compose.project']?.startsWith('dsh-dev-')
          const action = event.Action
          if (belongs && (CONTAINER_LIFECYCLE_EVENTS.has(action) || typeof action === 'string' && action.startsWith('health_status:'))) notify(['instances', 'agents'])
        } catch { /* Docker 的非 JSON 输出不进入客户端。 */ }
      }
      if (remaining.length > 64 * 1024) remaining = ''
    })
    docker.on('close', () => {
      docker = undefined
      if (disposed) return
      notify(['instances', 'agents'])
      if (!missing) { dockerRetry = setTimeout(followDocker, 3000); dockerRetry.unref() }
    })
  }
  const start = () => { if (started || disposed) return; started = true; scan(); followDocker() }
  const dispose = () => {
    disposed = true
    if (rescan) clearTimeout(rescan)
    if (pending) clearTimeout(pending)
    if (dockerRetry) clearTimeout(dockerRetry)
    docker?.kill()
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear()
    pollingDirectories.clear()
    for (const close of streams) close()
    streams.clear()
    listeners.clear()
  }
  const fetch = async (request: Request) => {
    const encoder = new TextEncoder()
    let cleanup = (_closeBody = true) => {}
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        const send = (event: PlatformInvalidation) => {
          if (!closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        }
        const heartbeat = setInterval(() => { if (!closed) controller.enqueue(encoder.encode(': keepalive\n\n')) }, 15_000)
        heartbeat.unref()
        cleanup = (closeBody = true) => {
          if (closed) return
          closed = true; clearInterval(heartbeat); listeners.delete(send); streams.delete(cleanup)
          request.signal.removeEventListener('abort', aborted)
          if (closeBody) controller.close()
        }
        listeners.add(send); streams.add(cleanup)
        const aborted = () => cleanup()
        request.signal.addEventListener('abort', aborted, { once: true })
        send({ revision, domains: [...PLATFORM_DOMAINS], ids: [] })
        if (request.signal.aborted) cleanup()
      },
      cancel() { cleanup(false) },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } })
  }
  return {
    notify, start, dispose, fetch,
    subscribe(listener: (event: PlatformInvalidation) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    register(ctx: Context) {
      // 此项控制请求体读取；GET 没有请求体，响应仍由原生桥持续流式发送。
      ctx.connection.fetch.register({ path: '/api/harness-platform/events', methods: ['GET'], requestBody: 'buffered', fetch })
      ctx.effect(() => { start(); return dispose })
    },
  }
}
