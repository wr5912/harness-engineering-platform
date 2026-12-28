import { useState } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { RepositoryChoice, RepositorySyncPlan } from '@harness-engineering-platform/hep-assistant-tools/repositories'
import { CompositionDraftConfirmation, type CompositionDevelopmentView } from './composition-development.tsx'

function repositoryLabel(id: string) {
  return { data: '平台数据仓库', 'dsh-business-plugins': '业务插件源码仓库' }[id] ?? id
}

export function AssistantRepositoryPicker({ rpc, repositories, repositoryId, disabled, busy, onSelect, onApplied,
  sessionId, development, refresh }: Pick<PlatformPageProps, 'rpc'> & {
  repositories: RepositoryChoice[]
  repositoryId?: string
  disabled: boolean
  busy: boolean
  onSelect(id: string): void
  onApplied(): Promise<void>
  sessionId?: string
  development?: CompositionDevelopmentView
  refresh(): Promise<void>
}) {
  const [requestedSync, setRequestedSync] = useState('')
  const eligible = repositories.filter(item => item.available && (item.sync_only || ['data', 'business-agents'].includes(item.id)))
  const syncId = eligible.find(item => item.id === requestedSync)?.id
    ?? eligible.find(item => item.id === repositoryId)?.id ?? eligible[0]?.id
  return <>
    <label className="harness-assistant-context-row" htmlFor="harness-assistant-repository">
      <span>目标仓库</span>
      <select id="harness-assistant-repository" value={repositoryId ?? ''} disabled={disabled || !repositoryId} onChange={event => {
        try { onSelect(event.currentTarget.value) }
        catch (error) { window.alert(error instanceof Error ? error.message : '目标仓库选择失败') }
      }}>
        {(repositories ?? []).filter(item => item.available && !item.sync_only).map(item =>
          <option key={item.id} value={item.id}>{repositoryLabel(item.id)}</option>)}
      </select>
    </label>
    {syncId && <details>
      <summary>仓库同步</summary>
      <label className="harness-assistant-context-row" htmlFor="harness-sync-repository">
        <span>同步仓库</span>
        <select id="harness-sync-repository" value={syncId} disabled={busy} onChange={event => setRequestedSync(event.currentTarget.value)}>
          {eligible.map(item => <option key={item.id} value={item.id}>{repositoryLabel(item.id)}</option>)}
        </select>
      </label>
      <RepositorySync key={syncId} rpc={rpc} repositoryId={syncId} disabled={busy} onApplied={onApplied}/>
    </details>}
    {sessionId && development?.candidate && <CompositionDraftConfirmation key={development.candidate.candidate_sha256}
      sessionId={sessionId} development={development} refresh={refresh} rpc={rpc}/>}
  </>
}

function RepositorySync({ rpc, repositoryId, disabled, onApplied }: Pick<PlatformPageProps, 'rpc'> & {
  repositoryId: string
  disabled: boolean
  onApplied(): Promise<void>
}) {
  const [plan, setPlan] = useState<RepositorySyncPlan>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function run(confirmation?: string) {
    setBusy(true)
    setError('')
    setPlan(undefined)
    try {
      const result = confirmation
        ? await rpc.call(CHANNEL, 'assistant/repository-sync/apply', { confirmation })
        : await rpc.call(CHANNEL, 'assistant/repository-sync/preview', { repository_id: repositoryId, reuse_preview: !plan })
      if (!result.ok) throw new Error(result.error.message)
      const next = result.value as RepositorySyncPlan
      setPlan(next)
      if (next.action === 'pulled') await onApplied()
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '仓库同步失败')
    } finally { setBusy(false) }
  }

  return <div>
    <button type="button" disabled={disabled || busy} onClick={() => background('预览仓库同步', () => run())}>同步预览</button>
    {busy && <p role="status">正在核对工作树和远端提交…</p>}
    {error && <p role="alert" className="harness-assistant-error">{error}</p>}
    {plan && <RepositorySyncResult plan={plan} disabled={disabled || busy}
      apply={confirmation => background('快进工作树', () => run(confirmation))}/>}
  </div>
}

function RepositorySyncResult({ plan, disabled, apply }: { plan: RepositorySyncPlan; disabled: boolean; apply(confirmation: string): void }) {
  const confirmation = plan.action === 'would-pull' ? plan.confirmation : undefined
  return <div aria-live="polite">
    {plan.branch && <p>分支 <code>{plan.branch}</code></p>}
    {plan.commit && <p>当前提交 <code>{plan.commit}</code></p>}
    {plan.target_commit && <p>远端提交 <code>{plan.target_commit}</code></p>}
    {plan.paths.length > 0 && <details><summary>变更文件（{plan.paths.length}）</summary>
      <ul>{plan.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
    </details>}
    {plan.conflicts.length > 0 && <ul aria-label="冲突路径">{plan.conflicts.map(path => <li key={path}><code>{path}</code></li>)}</ul>}
    {plan.message && <p role="status">{plan.message}</p>}
    {plan.action === 'already-current' && <p role="status">当前分支已包含远端提交</p>}
    {plan.action === 'pulled' && <p role="status">已快进并核对工作树</p>}
    {confirmation && <button className="harness-primary" type="button" disabled={disabled}
      onClick={() => apply(confirmation)}>确认快进</button>}
  </div>
}
