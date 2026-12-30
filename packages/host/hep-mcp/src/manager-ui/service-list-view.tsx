import { connectionIssue } from '../../contracts/connection-readiness.ts'
import type { ContractStage, ContractStatus } from '../../contracts/contract-catalog.ts'
import type { Capability, ManagerServer, ServiceCheck } from './manager-types.ts'

export const contractLabels = { ready: '合同探测通过', unreachable: '上游不可达', auth_failed: '授权失效',
  protocol_incompatible: '协议不兼容', spec_drift: '规范漂移', tool_error: '工具调用失败' }
export const contractStages: Partial<Record<ContractStage, string>> = { transport: '连接上游', initialize: '初始化 MCP', catalog: '列举 MCP 目录', specification: '读取 OpenAPI 规范' }

const verifiedLabels = { platform: '平台目录已读取', openapi: '规范已读取', mcp: '连接已验证', unknown: '连接已验证' }

function serviceBadge(server: ManagerServer, check: ServiceCheck | null, contract: ContractStatus | undefined, changed: boolean, wasChecked: boolean) {
  if (changed) return ['修改未保存', 'changed']
  if (server.enabled === false) return ['已停用', 'neutral']
  if (check?.pending) return ['检查中', 'neutral']
  const issue = connectionIssue(server)
  if (issue) return [issue, 'changed']
  if (contract && contract.state !== 'ready' && contractLabels[contract.state]) return [contractLabels[contract.state], 'failed']
  if (check?.failed) return ['检查失败', 'failed']
  if (check?.empty) return ['无可用接口', 'changed']
  if (check?.partial) return ['部分可用', 'changed']
  if (check) return [verifiedLabels[check.kind ?? 'unknown'], 'verified']
  if (contract?.state === 'ready') return [contractLabels.ready, 'verified']
  if (wasChecked) return ['配置已变，需重查', 'changed']
  return server.platformComposition ? ['平台服务', 'neutral'] : ['连接待检查', 'neutral']
}

type ServiceList = {
  shownServers: { server: ManagerServer; index: number }[]
  checks: Record<string, ServiceCheck>
  currentServerIndex: number
  serverQuery: string
  setServerQuery(value: string): void
  checkOf(server: ManagerServer): ServiceCheck | null
  contractOf(server: ManagerServer): ContractStatus | undefined
  serverDraftChanged(server: ManagerServer): boolean
  publishedToolsOf(server: ManagerServer): Capability[]
  addServer(): void
  select(index: number): void
}

export function renderServiceList(React: typeof import('react'), {
  shownServers, checks, currentServerIndex, serverQuery, setServerQuery, checkOf, contractOf, serverDraftChanged, publishedToolsOf, addServer, select,
}: ServiceList) {
  const keyword = serverQuery.trim().toLowerCase()
  const filteredServers = shownServers.filter(({ server }) =>
    `${server.serverName ?? ''} ${server.id ?? ''} ${server.description ?? ''}`.toLowerCase().includes(keyword))
  return <>
    <aside className="mcp-card mcp-sidebar" aria-label="服务器列表">
      <label className="mcp-service-search">查找服务<input type="search" value={serverQuery} onChange={event => setServerQuery(event.target.value)} placeholder="查找服务或用途" /></label>
      <span className="mcp-service-count">服务 · {shownServers.length}</span>
      {filteredServers.map(({ server, index }) => {
        const check = checkOf(server)
        const contract = contractOf(server)
        const badge = serviceBadge(server, check, contract, serverDraftChanged(server), Boolean(checks[server.id]))
        return <button key={index} className="mcp-list-item" data-server-id={server.id} type="button" aria-current={currentServerIndex === index ? 'true' : undefined} onClick={() => select(index)}>
          <span className="mcp-service-title">{server.platformComposition ? server.description || '工具组合编排' : server.serverName || server.id || '新服务器'}</span>
          {server.platformComposition ? <span className="mcp-service-desc">{publishedToolsOf(server).length} 个已发布编排 · {server.builtinTools?.length ?? 0} 个内置查询工具</span> : server.description?.trim() && server.description.trim() !== (server.serverName || server.id || '').trim() && <span className="mcp-service-desc">{server.description}</span>}
          <span className="mcp-service-badge" data-state={badge[1]}>{badge[0]}</span>
        </button>
      })}
      {shownServers.length > 0 && filteredServers.length === 0 && <p className="mcp-muted">没有匹配的服务，请调整搜索内容。</p>}
      <button className="mcp-add" type="button" onClick={addServer}>＋ 新增服务器</button>
    </aside>
    <div className="mcp-mobile-service-picker"><label>当前服务<select value={currentServerIndex} onChange={event => select(Number(event.target.value))}>
      <option value={-1}>请选择服务</option>{shownServers.map(({ server, index }) => <option key={index} value={index}>{server.platformComposition ? server.description || server.id : server.serverName || server.id || '新服务器'}</option>)}
    </select></label><button type="button" onClick={addServer}>接入服务</button></div>
  </>
}

export function renderContractChange(React: typeof import('react'), currentContract?: ContractStatus, impacts?: import('react').ReactNode[]) {
  return currentContract && (currentContract.change || impacts?.length) ? <details open={currentContract.state !== 'ready'}>
    <summary>最近接口变化与编排影响</summary>
    {currentContract.change && <div>
      <time dateTime={currentContract.change.at}>{new Date(currentContract.change.at).toLocaleString()}</time>
      {' · '}{currentContract.change.action === 'compatible_catalog_update' ? '兼容变化已自动接收'
        : currentContract.change.action === 'mcp_contract_accepted' ? '已确认新合同' : '需要服务管理员核对'}
      <p><code>{currentContract.change.previous}</code> → <code>{currentContract.change.current}</code></p>
      <ul>{currentContract.change.differences.map((text, index) => <li key={index}>{text}</li>)}</ul>
    </div>}
    {impacts}
  </details> : null
}
