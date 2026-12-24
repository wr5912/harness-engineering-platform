import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync, watch } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { managementReadResource } from '@harness-engineering-platform/hep-context/platform-web'
import { instanceStateRoot, localBusinessPaths, workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { businessAgentsRoot, workspaceConfigPath, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { gatewayProjectionPath } from '@harness-engineering-platform/hep-instances/route-projection'
import { evaluationEnabled, evaluationStaging } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'
import { PLATFORM_DOMAINS, PLATFORM_EVENT_CURSOR, type PlatformDomain } from '../contracts/realtime.ts'

export type PlatformInvalidation = { revision: number; domains: PlatformDomain[]; ids: string[] }
type Options = { docker?: boolean; stateRoot?: string; minIntervalMs?: number }
const IGNORED = new Set(['node_modules', '.git', '.venv', '__pycache__', 'lib', 'dist', '.cache', 'cache', 'asset-file-cache.json', 'history', 'RuntimeHOME', 'dsh-home', 'sessions', 'attachments'])
const RUN_DIRECTORY = /^run-/
const INSTANCE_DIRECTORY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CONTAINER_LIFECYCLE_EVENTS = new Set(['create', 'start', 'stop', 'restart', 'die', 'destroy', 'kill', 'oom', 'pause', 'unpause', 'rename', 'health_status'])

export function createPlatformEvents(assetRoot: string, options: Options = {}) {
  const root = resolve(assetRoot)
  const minIntervalMs = options.minIntervalMs ?? 1000
  const cursor = { generation: randomUUID(), revision: 0 }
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
    const wait = Math.max(100, lastSent + minIntervalMs - Date.now())
    pending = setTimeout(() => {
      pending = undefined
      lastSent = Date.now()
      const event = { revision: ++cursor.revision, domains: [...pendingDomains], ids: [...pendingIds] }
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
        pollingDirectories.add(directory)
        observePolling(directory, domains, filename)
      }
    }
    if (!recursive) return
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !relevant(entry.name)) continue
        if (entry.name === 'runs') { observeRunRoots(join(directory, entry.name), domains); continue }
        observe(join(directory, entry.name), domains, true)
      }
    } catch {   }
  }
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
    observeRunRoots(evaluationEnabled() ? evaluationStaging(root) : join(root, 'evolution/runs'), ['catalog', 'agents'])
    observe(join(root, 'evolution/evidence'), ['agents'], true)
    observe(join(root, 'evolution/decisions'), ['agents'], true)
    observe(join(root, 'releases'), ['catalog', 'agents'], true)
    const configRoot = dirname(workspaceConfigPath(root, 'external-instances.json'))
    const compositionRoot = dirname(workspaceConfigPath(root, 'mcp-compositions.json'))
    if (compositionRoot === configRoot) observe(configRoot, ['mcp', 'instances'], false, ['mcp-compositions.json', 'external-instances.json', 'business-access.json'])
    else {
      observe(compositionRoot, ['mcp'], false, ['compositions.json', 'manager.json'])
      observe(join(compositionRoot, 'compositions'), ['mcp'], true)
      observe(configRoot, ['instances'], false, ['external-instances.json', 'business-access.json'])
    }
    if (!existsSync(configRoot)) observe(root, ['instances'], false, basename(configRoot))
    const machineState = workspaceLocalPath(root, localBusinessPaths.machineState)
    observePolling(dirname(machineState), ['instances'], basename(machineState))
    observePolling(workspaceLocalPath(root, localBusinessPaths.externalRecords), ['instances'])
    observe(stateRoot, ['instances', 'agents'], false)
    for (const entry of entries(stateRoot)) if (entry.isDirectory() && INSTANCE_DIRECTORY.test(entry.name)) {
      observe(join(stateRoot, entry.name), ['instances', 'agents'], false, ['instance.json', 'provider-rebind.json', 'runtime-image-switch.json'])
    }
    const projection = gatewayProjectionPath(root)
    observe(dirname(projection), ['instances'], false, basename(projection))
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
        } catch {   }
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
        const send = (event: PlatformInvalidation & { generation?: string; snapshot?: true }) => {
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
        send({ ...cursor, domains: [...PLATFORM_DOMAINS], ids: [], snapshot: true })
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
      registerEventRoutes(ctx, fetch, cursor)
      ctx.effect(() => { start(); return dispose })
    },
  }
}

function registerEventRoutes(ctx: Context, fetch: (request: Request) => Promise<Response>, cursor: { generation: string; revision: number }) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/harness-platform/events', resource: managementReadResource(fetch) }))
  ctx.on('webserver/index-inject', table => {
    table.push({ kind: 'global', name: PLATFORM_EVENT_CURSOR, value: { ...cursor } })
  })
}
