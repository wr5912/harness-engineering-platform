import { useEffect, useRef, useState } from 'react'
import { background } from '../background.ts'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { CHANNEL, type PlatformPageProps } from '../protocol.ts'
import { withUiRequestTimeout } from '../ui-request.ts'
import type { FeedbackRecord } from '../../../store/feedback.mts'

type FeedbackRow = Omit<FeedbackRecord, 'turn_evidence'> & { evidence_available: boolean }
const stateLabels: Record<FeedbackRecord['state'], string> = { received: '待查看', 'pending-review': '复核中', accepted: '已收录', rejected: '暂不采用', retryable: '待重试' }
const resolutionLabels = { resolved: '已解决', unresolved: '尚未解决', unverified: '还没验证' }

export function FeedbackQueue({ rpc, agentId, onClose, onDraft, onCase }: PlatformPageProps & {
  agentId: string; onClose(): void; onDraft(id: string): void; onCase(id: string): void
}) {
  const dialog = useRef<HTMLDialogElement>(null), epoch = useRef(0)
  const [rows, setRows] = useState<FeedbackRow[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  async function read() {
    const request = ++epoch.current
    setLoading(true); setError('')
    try {
      const response = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/feedback/list', { agent_id: agentId }), '读取评测反馈')
      if (!response.ok) throw new Error(response.error.message)
      if (request === epoch.current) setRows((response.value as { items: FeedbackRow[] }).items)
    } catch (cause) { if (request === epoch.current) setError((cause as Error).message) }
    finally { if (request === epoch.current) setLoading(false) }
  }

  async function reject(id: string) {
    setBusy(id); setError('')
    try {
      const response = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/feedback/reject', { feedback_id: id }), '保存反馈复核状态')
      if (!response.ok) throw new Error(response.error.message)
      await read()
    } catch (cause) { setError((cause as Error).message) }
    finally { setBusy('') }
  }

  useEffect(() => {
    dialog.current?.showModal()
    background('evaluation/feedback/read', read)
    return () => { epoch.current++ }
  }, [agentId])

  return <dialog ref={dialog} className="harness-eval-decision-dialog" aria-labelledby="evaluation-feedback-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose() }}>
    <div className="harness-eval-section-heading"><h2 id="evaluation-feedback-title">评测反馈</h2><button type="button" onClick={onClose} disabled={!!busy}>关闭</button></div>
    <div className="harness-eval-dialog-body">
      {error && <p role="alert">{error} <button type="button" disabled={loading || !!busy} onClick={() => { background('evaluation/feedback/read', read) }}>重新读取</button></p>}
      {loading ? <LoadingIndicator label="读取评测反馈" block /> : !error && !rows.length && <p>此智能体暂无评测反馈。</p>}
      <ul className="harness-eval-turns">{rows.map(row => <li key={row.id}>
        <strong>{row.rating === 'positive' ? '点赞' : '点踩'}</strong> · {row.instance_id} · {stateLabels[row.state]}
        {row.user_resolution && <p>用户报告 {resolutionLabels[row.user_resolution]}</p>}
        {row.note && <p>{row.note}</p>}
        {!row.evidence_available && <p>缺少原生轮次证据。</p>}
        <div className="harness-eval-actions">
          {row.applied_case_id && <button type="button" disabled={!!busy} onClick={() => onCase(row.applied_case_id!)}>查看 {row.applied_case_id}</button>}
          {['received', 'pending-review'].includes(row.state) && <>
            <button type="button" disabled={!!busy || !row.evidence_available} onClick={() => onDraft(row.id)}>整理用例</button>
            <button type="button" disabled={!!busy} onClick={() => { background('evaluation/feedback/reject', () => reject(row.id)) }}>暂不采用</button>
          </>}
        </div>
      </li>)}</ul>
    </div>
  </dialog>
}
