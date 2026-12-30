import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { businessGatewayEntry, effectiveBusinessAccess } from '../../hep-instances/contracts/business-access.ts'
import { BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION } from '../../hep-business-control/contracts/contract.ts'
import { background } from '../../hep-context/contracts/background.ts'
import { resolveBusinessInstance } from '../../hep-instances/contracts/business-instance.ts'
import { gatewayTlsDirectory } from '../../hep-business-control/contracts/gateway-https-control.ts'
import type { BusinessGatewayInstance } from '../../hep-business-control/contracts/contract.ts'

export { businessGatewayEntry }

export interface BusinessEntryCheck {
  url: string; ready: boolean; detail: string; httpStatus?: number; runtimeVersion?: string
}

function entryResponse(url: string, ca?: Buffer, cancellation?: AbortSignal): Promise<{ status: number; type: string; version?: string }> {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(5000)
    const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline
    const request = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, {
      method: 'GET', headers: { accept: 'text/html' }, signal, ...(ca ? { ca } : {}),
    }, response => {
      background('读取网关入口响应', async () => {
        const header = response.headers[BUSINESS_TRANSPORT_HEADER]
        let version = Array.isArray(header) ? header[0] : header
        const type = String(response.headers['content-type'] || '')
        try {
          if (!version && /^text\/html(?:;|$)/i.test(type)) {
            let html = ''
            for await (const chunk of response) {
              html += chunk.toString()
              version = new RegExp(`<meta name="${BUSINESS_TRANSPORT_HEADER}" content="([^"]+)">`).exec(html)?.[1]
              if (version || html.includes('</head>') || html.length > 262144) break
            }
          }
          resolve({ status: response.statusCode!, type, version })
        } catch (error) { reject(error) }
        finally { response.destroy() }
      }, { onError(type) { reject(new Error(`业务网关响应读取错误（${type}）`)) } })
    })
    request.on('error', reject)
    request.end()
  })
}

async function runtimeEntry(assetRoot: string, selected: BusinessGatewayInstance, url: string) {
  return `${(await resolveBusinessInstance(assetRoot, selected)).origin}${new URL(url).pathname}`
}

async function declinedEntry(assetRoot: string, selected: BusinessGatewayInstance, url: string,
  entry: Awaited<ReturnType<typeof entryResponse>>, signal?: AbortSignal): Promise<BusinessEntryCheck> {
  const { status, version } = entry
  const runtimeVersion = version ?? (status === 403 ? await runtimeEntry(assetRoot, selected, url)
    .then(value => entryResponse(value, undefined, signal)).then(value => value.version).catch(() => undefined) : undefined)
  const expected = selected.accessMode === 'anonymous' ? '无需认证的网页 HTTP 200' : '登录前 HTTP 401'
  const reload = status === 403 && runtimeVersion !== BUSINESS_TRANSPORT_VERSION
    ? `；Runtime 接入版本${runtimeVersion ? `为 ${runtimeVersion}` : '未报告'}，当前需要 ${BUSINESS_TRANSPORT_VERSION}，请重载该实例后重试` : ''
  return { url, ready: false, httpStatus: status, runtimeVersion, detail: `业务网关入口返回 HTTP ${status}，预期${expected}${reload}` }
}

function failedConnection(url: string, checkedUrl: string, stage: string, error: unknown): BusinessEntryCheck {
  const code = (error as NodeJS.ErrnoException).code
  const reason = code === 'ABORT_ERR' ? '检查超时（5 秒）' : code === 'ECONNREFUSED' ? '连接被拒绝' : '连接失败'
  return { url, ready: false, detail: `${stage}${reason}：${checkedUrl}${code ? `（${code}）` : ''}；请检查该地址的监听状态和启动日志` }
}

export async function checkBusinessGatewayEntry(assetRoot: string, agentId: string, instanceId: string, signal?: AbortSignal): Promise<BusinessEntryCheck> {
  signal?.throwIfAborted()
  const url = await businessGatewayEntry(assetRoot, agentId, instanceId)
  const access = effectiveBusinessAccess(assetRoot, JSON.parse(readFileSync(join(assetRoot, 'config/business-access.json'), 'utf8')))
  const selected = access.gateway.instances.find((item: { agentId: string; instanceId: string }) => item.agentId === agentId && item.instanceId === instanceId)
  let stage = '业务网关'
  let checkedUrl = url
  try {
    const ca = selected.accessProtocol === 'https-only' && access.gateway.https?.issuer.kind === 'internal'
      ? readFileSync(join(gatewayTlsDirectory(assetRoot), 'ca.crt')) : undefined
    const entry = await entryResponse(url, ca, signal)
    const anonymous = selected.accessMode === 'anonymous'
    if (entry.status !== (anonymous ? 200 : 401)) return declinedEntry(assetRoot, selected, url, entry, signal)
    if (anonymous && !/^text\/html(?:;|$)/i.test(entry.type)) return { url, ready: false, httpStatus: entry.status, detail: '业务网关入口未返回 HTML 网页，请检查实例 Web 配置' }
    stage = '业务 Runtime'
    if (!anonymous) checkedUrl = await runtimeEntry(assetRoot, selected, url)
    const runtime = anonymous ? entry : await entryResponse(checkedUrl, undefined, signal)
    if (runtime.version !== BUSINESS_TRANSPORT_VERSION) return { url, ready: false, httpStatus: runtime.status, runtimeVersion: runtime.version,
      detail: `Runtime 接入版本${runtime.version ? `为 ${runtime.version}` : '未报告'}，当前需要 ${BUSINESS_TRANSPORT_VERSION}；请重载该实例后重试` }
    return { url, ready: true, httpStatus: entry.status, runtimeVersion: runtime.version, detail: anonymous ? '无需认证的网页入口可用' : '登录入口及 Runtime 接入版本已核对' }
  } catch (error) { return failedConnection(url, checkedUrl, stage, error) }
}
