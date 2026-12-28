import { useState } from 'react'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { background } from '@harness-engineering-platform/hep-context/background'
import { BUSINESS_VARIANT_ID, businessSelector } from '@harness-engineering-platform/hep-assets/business-identity'
import type { BusinessVariant } from './business-variant-detail.tsx'

type Agent = { id: string; name: string }
export type VariantRegistration = { agent_id: string; variant_id: string; variant_name: string; compute_tier: 'low' | 'medium'; source_id: string; parent_source_id: string; confirmed: true }

export function BusinessVariantList({ variants, agents, agentId, selected, search, loading, error, onSearch, onClearAgent, onSelect }: {
  variants: BusinessVariant[]; agents: Agent[]; agentId: string; selected?: BusinessVariant; search: string; loading: boolean; error: string
  onSearch(value: string): void; onClearAgent(): void; onSelect(value: BusinessVariant): void
}) {
  const name = (id: string) => agents.find(agent => agent.id === id)?.name || id
  const query = search.trim().toLowerCase()
  const visible = variants.filter(item => (!agentId || item.agent_id === agentId) &&
    [item.variant_name, item.id, item.source_id, item.parent_source_id, name(item.agent_id)].some(value => value.toLowerCase().includes(query)))
  return <>
    <div className="agent-list-heading"><h2>变体列表</h2><span>{loading && !variants.length ? '…' : `${visible.length} / ${variants.length}`}</span></div>
    <label className="agent-search"><span>搜索变体</span><input type="search" placeholder="变体名称、版本或来源 ID" value={search} onChange={event => onSearch(event.target.value)}/></label>
    {agentId && <div className="agent-variant-scope"><span>{name(agentId)} 的变体</span><button type="button" onClick={onClearAgent}>显示全部变体</button></div>}
    {error && <p className="agent-error" role="alert">{error}</p>}
    <div className="harness-agent-list-options" aria-label="变体条目">
      {visible.map(item => <button type="button" id={`agent-variant-card-${item.agent_id}-${item.id}`} className="agent-list-card agent-variant-card" key={`${item.agent_id}:${item.id}`}
        aria-pressed={item.id === selected?.id && item.agent_id === selected.agent_id} onClick={() => onSelect(item)}>
        <span className="agent-list-card-title"><strong>{item.variant_name}</strong><span className="agent-badge">{item.compute_tier === 'medium' ? '中算力' : '低算力'}</span></span>
        <span className="agent-id">{item.id}</span>
        <span className="agent-list-meta">{name(item.agent_id)}</span>
        <span className="agent-list-meta" title={item.parent_source_id}>父版：{item.parent_commit.slice(0, 12)}</span>
        <span className="agent-id" title={item.source_id}>{item.source_commit.slice(0, 12)}</span>
      </button>)}
      {loading && !variants.length && <LoadingIndicator label="读取变体列表" block/>}
      {!loading && !error && !visible.length && <p className="agent-empty">{variants.length ? '没有匹配的变体。' : '尚无已记录的算力变体。'}</p>}
    </div>
  </>
}

const commit = /^[a-f0-9]{40}$/i

export function RegisterBusinessVariant({ agents, defaultAgent, onSave, onClose }: {
  agents: Agent[]; defaultAgent: string; onSave(value: VariantRegistration): Promise<void>; onClose(): void
}) {
  const [agent, setAgent] = useState(defaultAgent || agents[0]?.id || '')
  const [name, setName] = useState(''), [tier, setTier] = useState<'low' | 'medium'>('low')
  const [source, setSource] = useState(''), [parent, setParent] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [id, setId] = useState('')
  const valid = !!agent && !!name.trim() && BUSINESS_VARIANT_ID.test(id.trim()) &&
    commit.test(source.trim()) && commit.test(parent.trim()) && source.trim().toLowerCase() !== parent.trim().toLowerCase()

  async function save() {
    if (busy || !valid) return
    setBusy(true); setError('')
    try {
      await onSave({ agent_id: agent, variant_id: id.trim(), variant_name: name.trim(), compute_tier: tier,
        source_id: businessSelector({ id: agent, variantId: id.trim(), tag: source.trim().toLowerCase() }),
        parent_source_id: businessSelector({ id: agent, tag: parent.trim().toLowerCase() }), confirmed: true })
    } catch (reason) { setError((reason as Error).message) }
    finally { setBusy(false) }
  }

  return <section className="agent-inline-form">
    <h2>登记已有变体</h2>
    <form aria-label="登记已有变体" onSubmit={event => { event.preventDefault(); background('agents/business-variant-list/save', save) }}>
      <label className="agent-field">所属智能体<select value={agent} onChange={event => setAgent(event.target.value)} disabled={busy} required><option value="">选择智能体</option>{agents.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
      <label className="agent-field">变体编号<input value={id} onChange={event => setId(event.target.value)} maxLength={95} disabled={busy} placeholder="已有目录名，以 VAR- 开头" required/></label>
      <label className="agent-field">变体名称<input value={name} onChange={event => setName(event.target.value)} disabled={busy} maxLength={120} required/></label>
      <label className="agent-field">算力类型<select value={tier} onChange={event => setTier(event.target.value as 'low' | 'medium')} disabled={busy}><option value="low">低算力</option><option value="medium">中算力</option></select></label>
      <label className="agent-field">父版本 Git 提交<input value={parent} onChange={event => setParent(event.target.value)} disabled={busy} placeholder="40 位提交号" required/></label>
      <label className="agent-field">变体 Git 提交<input value={source} onChange={event => setSource(event.target.value)} disabled={busy} placeholder="40 位提交号" required/></label>
      {error && <p role="alert">{error}</p>}
      <div className="agent-actions"><button type="submit" className="agent-primary" disabled={busy || !valid}>{busy ? '正在登记…' : '确认登记'}</button><button type="button" onClick={onClose} disabled={busy}>取消</button></div>
    </form>
  </section>
}
