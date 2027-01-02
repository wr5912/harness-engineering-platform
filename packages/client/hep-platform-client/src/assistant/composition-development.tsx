import { useState } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'

export interface CompositionDevelopmentView {
  receipt: { selection: { id: string; version: 'draft' | 'published' } }
  candidate?: { candidate_sha256: string; changed: { name: string; sha256: string }[] }
  applied?: { state: string; cleanup_error?: string }
}

export function CompositionDraftConfirmation({ rpc, sessionId, development, refresh }: Pick<PlatformPageProps, 'rpc'> & {
  sessionId: string
  development: CompositionDevelopmentView
  refresh(): Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const candidate = development.candidate
  if (!candidate) return null

  async function apply(sha256: string) {
    setBusy(true)
    setError('')
    try {
      const result = await rpc.call(CHANNEL, 'assistant/composition-development/apply', { session_id: sessionId, candidate_sha256: sha256 })
      if (!result.ok) throw new Error(result.error.message)
      await refresh()
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '草稿写回失败')
    } finally { setBusy(false) }
  }

  return <details>
    <summary>编排源码候选</summary>
    <p>编排 <code>{development.receipt.selection.id}</code></p>
    <p>候选摘要 <code>{candidate.candidate_sha256}</code></p>
    {!!candidate.changed.length && <ul aria-label="候选变更文件">{candidate.changed.map(file =>
      <li key={file.name}><code>{file.name}</code></li>)}</ul>}
    {development.applied && <p role="status">{development.applied.cleanup_error
      ?? (development.applied.state === 'saved' ? '已写回当前草稿' : '当前草稿已包含此候选')}</p>}
    {development.applied && <p>草稿尚未发布，需发布者在编排页单独确认。</p>}
    {development.receipt.selection.version === 'published' && <p>当前发布未改动。需要上线时，请先核对在途调用和父编排，再下架转为草稿，重新生成并验证候选。</p>}
    {error && <p className="harness-assistant-error" role="alert">{error}</p>}
    {development.receipt.selection.version === 'draft' && !development.applied && <button type="button"
      className="harness-primary" disabled={busy} onClick={() => background('写回编排草稿', () => apply(candidate.candidate_sha256))}>确认写回草稿</button>}
  </details>
}
