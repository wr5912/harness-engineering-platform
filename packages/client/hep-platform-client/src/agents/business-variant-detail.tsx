import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DetailDrawer } from '../components/detail-drawer.tsx'
import { background } from '@harness-engineering-platform/hep-context/background'
import { CHANNEL, type PlatformNavigation, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { withUiRequestTimeout } from '../ui-request.ts'

export type BusinessVariant = {
  id: string
  agent_id: string
  variant_name: string
  compute_tier: 'medium' | 'low'
  source_id: string
  source_commit: string
  parent_source_id: string
  parent_commit: string
  source_path: string
  revision: string
}

type NameEditor = { identity: string; draft: string; name: string; revision: string; needsRead?: boolean }

function sameVariant(left: BusinessVariant | undefined, right: BusinessVariant) {
  return left?.id === right.id && left.agent_id === right.agent_id && left.source_id === right.source_id
    && left.parent_source_id === right.parent_source_id && left.compute_tier === right.compute_tier
    && left.source_commit === right.source_commit && left.parent_commit === right.parent_commit && left.source_path === right.source_path
    && typeof left.variant_name === 'string' && typeof left.revision === 'string' && !!left.revision
}

export function BusinessVariantDetail({ rpc, variant, agentName, active, onChanged, onNavigate,
  onOpenAssets, onOpenParent, onBackToList, onExport, onDirtyChange }: PlatformPageProps & {
  variant: BusinessVariant; agentName: string; active: boolean;
  onChanged(value: BusinessVariant): void; onNavigate?(value: PlatformNavigation): void;
  onOpenAssets(): void; onOpenParent(): void; onBackToList(): void; onExport?(): void; onDirtyChange?(dirty: boolean): void;
}) {
  const identity = `${variant.agent_id}:${variant.id}:${variant.source_id}:${variant.parent_source_id}`
  const [nameEditor, setNameEditor] = useState<NameEditor | null>(null)
  const [message, setMessage] = useState(''), [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0), sending = useRef(false), nameInput = useRef<HTMLInputElement>(null)
  const editor = nameEditor?.identity === identity ? nameEditor : null
  const editing = Boolean(editor)
  const dirty = active && !!editor && (editor.draft.trim() !== editor.name || busy)
  const versionChanged = !!editor && (editor.needsRead || editor.revision !== variant.revision)

  useLayoutEffect(() => {
    setBusy(false); setError(''); setMessage('')
    return () => { generation.current++; sending.current = false }
  }, [active, identity])
  useEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [dirty, onDirtyChange])
  useEffect(() => { if (editing && active) nameInput.current?.focus() }, [editing, active])

  const openNameEditor = () => {
    setNameEditor({ identity, draft: variant.variant_name, name: variant.variant_name, revision: variant.revision })
    setMessage(''); setError('')
  }
  const closeNameEditor = () => { setNameEditor(null); setMessage(''); setError('') }

  async function updateName(readOnly = false) {
    if (!active || !editor || sending.current || (!readOnly && (versionChanged || !editor.draft.trim() || editor.draft.trim() === editor.name))) return
    const at = generation.current
    const draft = editor.draft.trim()
    sending.current = true; setBusy(true); setMessage(''); setError('')
    if (!readOnly) setNameEditor({ ...editor, needsRead: true })
    try {
      if (readOnly) {
        const response = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/compute-variants/list', {}), '变体名称核对')
        if (generation.current !== at) return
        if (!response.ok) throw new Error(response.error.message)
        const latest = (response.value as { variants?: BusinessVariant[] }).variants?.find(item => sameVariant(item, variant))
        if (!latest) throw new Error('找不到当前变体，请刷新变体列表。')
        setNameEditor({ ...editor, name: latest.variant_name, revision: latest.revision, needsRead: false })
        setMessage(`当前保存的名称为“${latest.variant_name}”。输入草稿已保留，请核对后保存。`)
        onChanged(latest)
        return
      }
      const response = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/compute-variants/rename', {
        agent_id: variant.agent_id, variant_id: variant.id, variant_name: draft, expected_revision: editor.revision,
      }), '变体改名回执读取')
      if (generation.current !== at) return
      if (!response.ok) throw new Error(response.error.message)
      const latest = response.value as BusinessVariant
      if (!sameVariant(latest, variant) || latest.variant_name !== draft) throw new Error('改名回执与所选变体不一致。')
      setNameEditor(null); setMessage('变体名称已保存。')
      onChanged(latest)
    } catch (reason) {
      if (generation.current === at) setError(`${(reason as Error).message} 名称草稿已保留，请重新核对。`)
    } finally {
      if (generation.current === at) { sending.current = false; setBusy(false) }
    }
  }

  const evaluation = { page: 'evaluation', agent_id: variant.agent_id, experiment_id: variant.source_id } as const
  const tier = variant.compute_tier === 'medium' ? '中算力' : '低算力'
  return <section className="agent-identity" id="agent-identity" tabIndex={-1} aria-label="变体详情">
    <button type="button" className="agent-back-to-list" onClick={onBackToList}>← 返回变体列表</button>
    <div className="agent-identity-top">
      <div className="agent-identity-title"><span className="agent-identity-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9M8 5.25 16 9.8" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/></svg></span><h2>{agentName}</h2><span className="agent-badge">算力变体</span></div>
      <div className="agent-actions agent-main-actions">
        <button type="button" className="agent-primary" disabled={!onNavigate} onClick={() => onNavigate?.({ ...evaluation, tab: 'runs', intent: 'start_eval' })}>发起评测</button>
        <button type="button" onClick={onOpenAssets}>查看变体资产</button>
        <details className="agent-more-actions"><summary>更多操作</summary><div>
          <button type="button" disabled={!onNavigate} onClick={() => onNavigate?.({ ...evaluation, tab: 'runs' })}>查看评测</button>
          <button type="button" disabled={!onNavigate} onClick={() => onNavigate?.({ ...evaluation, tab: 'compare' })}>比较实际效果与资源</button>
          <button type="button" disabled={!onNavigate} onClick={() => onNavigate?.({ page: 'instances', agent_id: variant.agent_id, experiment_id: variant.source_id })}>查看实例</button>
          <button type="button" disabled={!onNavigate} onClick={() => onNavigate?.({ page: 'instances', agent_id: variant.agent_id, source_id: variant.source_id })}>创建实例</button>
          {onExport && <button type="button" onClick={onExport}>导出独立运行包</button>}
        </div></details>
      </div>
    </div>
    <div className="agent-variant-name"><h3>{variant.variant_name}</h3><span className="agent-badge">{tier}</span><button type="button" disabled={busy || editing} onClick={openNameEditor}>修改变体名称</button></div>
    {editor && <form className="agent-name-form" aria-label="修改变体名称" onSubmit={event => { event.preventDefault(); background('agents/business-variant-detail/updateName', updateName) }}>
      <label className="agent-field">变体名称<input ref={nameInput} aria-label="变体名称" value={editor.draft} disabled={busy} maxLength={120} onChange={event => setNameEditor({ ...editor, draft: event.target.value })} required /></label>
      <div className="agent-actions">
        <button type="submit" disabled={busy || versionChanged || !editor.draft.trim() || editor.draft.trim() === editor.name}>保存名称</button>
        <button type="button" disabled={busy} onClick={() => { background('agents/business-variant-detail/readName', () => updateName(true)) }}>重新核对</button>
        <button type="button" disabled={busy} onClick={closeNameEditor}>取消改名</button>
      </div>
      {versionChanged && !error && <p role="status">变体名称已更新，请重新核对后保存。</p>}
    </form>}
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    <div className="agent-variant-source">
      <DetailDrawer title="版本来源与继承" active={active} identity={identity}>
        <dl className="harness-fields">
          <div><dt>变体编号</dt><dd><code>{variant.id}</code></dd></div>
          <div><dt>业务仓目录</dt><dd><code>{variant.source_path}</code></dd></div>
          <div><dt>变体固定来源</dt><dd><code>{variant.source_id}</code></dd></div>
          <div><dt>直接父版</dt><dd><p><code>{variant.parent_source_id}</code></p><button type="button" onClick={onOpenParent}>查看父版详情</button></dd></div>
        </dl>
      </DetailDrawer>
    </div>
  </section>
}
