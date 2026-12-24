import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'

type ClientBytes = Uint8Array<ArrayBuffer>
type ClientScript = { body: ClientBytes; tag: string }
const revisionedClient = (url: URL, response: Response) =>
  response.status === 200 && /(?:[?&])rev=[a-f0-9]{12}(?:&|$)/.test(url.search)
  && /(?:^|,)\s*immutable(?:\s*,|$)/i.test(response.headers.get('cache-control') ?? '')
const scriptIdentity = (value: ClientBytes) => createHash('sha256').update(value).digest('hex')

function matchesScript(request: Request, tag: string) {
  return request.headers.get('if-none-match')?.split(',').some(value => {
    const candidate = value.trim()
    return candidate === '*' || candidate.replace(/^W\//, '') === tag.slice(2)
  }) ?? false
}

export class ClientScripts {
  private readonly clientSources = new Map<string, Promise<ClientScript>>()
  private clientWorker?: Worker
  private clientRequestId = 0
  private clientClosed = false
  private readonly clientRequests = new Map<number, { resolve(body: ClientBytes): void; reject(error: Error): void }>()

  constructor(private readonly productTitle?: string) {}

  dispose() {
    this.clientClosed = true
    const worker = this.clientWorker
    if (worker) this.failClientWorker(worker)
    return worker?.terminate()
  }

  private failClientWorker(worker: Worker): void {
    if (this.clientWorker !== worker) return
    this.clientWorker = undefined
    for (const request of this.clientRequests.values()) request.reject(new Error('客户端路径转换不可用'))
    this.clientRequests.clear()
  }

  private transformClient(source: ArrayBuffer): Promise<ClientBytes> {
    if (this.clientClosed) return Promise.reject(new Error('Web 服务已关闭'))
    if (!this.clientWorker) {
      const worker = this.clientWorker = new Worker(new URL('./client-urls-worker.mjs', import.meta.url), { workerData: { productTitle: this.productTitle } })
      worker.on('message', (result: { id: number; body?: ClientBytes }) => {
        const request = this.clientRequests.get(result.id)
        if (!request) return
        this.clientRequests.delete(result.id)
        if (result.body) request.resolve(result.body)
        else request.reject(new Error('客户端路径转换失败'))
        if (!this.clientRequests.size) worker.unref()
      })
      worker.on('error', () => this.failClientWorker(worker))
      worker.on('exit', () => this.failClientWorker(worker))
    }
    const worker = this.clientWorker, id = ++this.clientRequestId
    return new Promise<ClientBytes>((resolve, reject) => {
      this.clientRequests.set(id, { resolve, reject })
      worker.ref()
      try { worker.postMessage({ id, source }, [source]) }
      catch { this.failClientWorker(worker); void worker.terminate() }
    })
  }

  private clientScript(key: string, source: ArrayBuffer): Promise<ClientScript> {
    const cached = this.clientSources.get(key)
    if (cached) return cached
    const converted = this.transformClient(source).then(body => ({ body, tag: `W/"hep-js-${scriptIdentity(body)}"` }))
    this.clientSources.set(key, converted)
    void converted.catch(() => { if (this.clientSources.get(key) === converted) this.clientSources.delete(key) })
    if (this.clientSources.size > 16) this.clientSources.delete(this.clientSources.keys().next().value!)
    return converted
  }

  async response(request: Request, response: Response): Promise<Response> {
    if (!response.ok || !/(?:javascript|ecmascript)/.test(response.headers.get('content-type') ?? '')) return response
    const url = new URL(request.url)
    const versioned = revisionedClient(url, response)
    const key = url.pathname + url.search
    const headers = new Headers(response.headers)
    headers.set('cache-control', versioned ? 'private, no-cache' : 'no-store')
    headers.delete('content-length')
    headers.delete('etag')
    headers.delete('last-modified')
    let pending = versioned ? this.clientSources.get(key) : undefined
    if (pending) await response.body?.cancel()
    else if (request.method !== 'HEAD' && response.body) {
      const source = await response.arrayBuffer()
      pending = this.clientScript(versioned ? key : `${key}:source:${scriptIdentity(new Uint8Array(source))}`, source)
    }
    const script = await pending
    if (versioned && script) {
      headers.set('etag', script.tag)
      if (matchesScript(request, script.tag)) return new Response(null, { status: 304, headers })
    }
    const body = request.method === 'HEAD' || !script ? null : new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(script.body); controller.close() },
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers })
  }

}
