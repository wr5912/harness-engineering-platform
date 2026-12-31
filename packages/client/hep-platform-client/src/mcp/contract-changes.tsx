import type { PlatformNavigation } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { CompositionConfig, CompositionEntry } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import type { ContractImpact, ContractStatus } from '@harness-engineering-platform/hep-mcp/contract-catalog'

export type ImpactView = { contractImpacts?: { draft: ContractImpact[]; published: ContractImpact[] } }
const impactLabels = { review: '需复核', unverified: '暂无法核实', unaffected: '无影响', compatible: '已自动接收', accepted: '已确认合同' }

type Navigate = (target: PlatformNavigation) => void
export type ServiceContracts = { compositions?: (CompositionEntry & ImpactView)[]; connections?: { id: string; contract?: ContractStatus }[] }

export function serviceContracts({ connections = [], compositions: consumers = [] }: ServiceContracts, isVisibleMcpId: (id: string) => boolean, onNavigate?: Navigate) {
  const contractStatuses = Object.fromEntries(connections.flatMap(({ id, contract }) => contract ? [[id, contract]] : []))
  const contractImpacts = Object.fromEntries(Object.keys(contractStatuses).map(service => [service,
    consumers.filter(entry => isVisibleMcpId(entry.id)).flatMap(entry => {
      const version = entry.draft ? 'draft' : 'published'
      const impact = entry.contractImpacts?.[version].find(item => item.service === service)
      if (!impact) return []
      return [<button key={entry.id} type="button" onClick={() => onNavigate?.({ page: 'mcp', tab: 'composition',
        composition_id: entry.id, version, version_id: entry.publishedVersionId })}>
        {entry[version]?.title} · {version === 'draft' ? '草稿' : '发布'} · {impactLabels[impact.state]}
      </button>]
    })]))
  return { contractStatuses, contractImpacts }
}

export function renderCompositionTitle(value: CompositionConfig, impacts?: ContractImpact[]) {
  return <>
    <span>{value.title}</span><small>{value.toolName}</small>
    {impacts?.map(impact => <small key={impact.service}>{impact.service} · {impactLabels[impact.state]}</small>)}
  </>
}

export function renderCompositionImpact({ error, config, hiddenEditor, hiddenSelection, editing, impacts: byVersion, viewingDraft, onNavigate }: {
  error: string; config?: CompositionConfig; hiddenEditor: boolean; hiddenSelection: boolean; editing: boolean; impacts?: ImpactView['contractImpacts']; viewingDraft: boolean; onNavigate?: Navigate
}) {
  const impacts = byVersion?.[viewingDraft ? 'draft' : 'published'] ?? []
  const blocked = impacts.some(item => item.state === 'review' || item.state === 'unverified')
  return <>
    {error && !hiddenSelection && !hiddenEditor && <p role="alert">{error}</p>}
    {config && !hiddenSelection && !editing && impacts.length > 0 && <details className="harness-notices" open={blocked}>
      <summary>上游接口 · {viewingDraft ? '当前草稿' : '当前发布'} · {[...new Set(impacts.map(item => impactLabels[item.state]))].join('、')}</summary>
      {impacts.map(item => <p key={item.service}>
        <button type="button" onClick={() => onNavigate?.({ page: 'mcp', tab: 'servers', server_id: item.service })}>{item.service}</button>
        {' '}{impactLabels[item.state]} · {item.state === 'unverified' ? '请管理员恢复探测后再发布' : item.state === 'review'
          ? '暂停发布，请在首页继续处理。涉及 ' + item.tools.join('、')
          : item.operations?.length === 0 ? '只核对来源，不调用工具' : '使用 ' + (item.operations?.join('、') ?? '该服务的工具目录')}
      </p>)}
    </details>}
  </>
}
