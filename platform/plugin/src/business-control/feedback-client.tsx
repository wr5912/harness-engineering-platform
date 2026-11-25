import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { businessFeedbackPath } from './contracts.ts'
import type { FeedbackResolution, FeedbackSelection, NativeFeedbackItem } from './native-feedback.ts'

export const name = 'hep-business-feedback-client'
export const inject = ['slots']

type Props = PropsRuntime<'conversation.chat.assistant-actions'> & { sessionId: string }
type Preview = FeedbackSelection & { item?: NativeFeedbackItem }

function endpoint() {
  const base = /^(.*\/agents\/[a-z0-9-]+\/instances\/[a-z0-9-]+)\//.exec(window.location.pathname)?.[1]
  if (!base) throw new Error('当前页面没有业务实例路径')
  return base + businessFeedbackPath
}

function FeedbackAction({ sessionId, messageId }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const latestRead = useRef(0)
  const [open, setOpen] = useState(false)
  const [count, setCount] = useState(1)
  const [resolution, setResolution] = useState<FeedbackResolution | ''>('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  async function request(body: Record<string, unknown>) {
    const response = await fetch(endpoint(), { method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: sessionId, message_id: messageId, ...body }),
      signal: AbortSignal.timeout(9000) })
    const value = await response.json()
    if (!response.ok) throw new Error(value.error ?? '无法读取反馈')
    return value
  }

  async function read(turnCount: number) {
    const current = ++latestRead.current
    setReading(true); setError(''); setPreview(null)
    try {
      const value = await request({ turn_count: turnCount }) as Preview
      if (latestRead.current === current) setPreview(value)
    } catch (cause) { if (latestRead.current === current) setError((cause as Error).message) }
    finally { if (latestRead.current === current) setReading(false) }
  }

  async function save() {
    if (!preview?.item || reading || saving || saved) return
    setSaving(true); setError('')
    try {
      await request({ turn_count: count, native_version: preview.item.version, expected_selection_sha256: preview.selection_sha256,
        ...(resolution ? { user_resolution: resolution } : {}) })
      setSaved(true)
    } catch (cause) { setError((cause as Error).message) }
    finally { setSaving(false) }
  }

  function close() {
    if (saving) return
    latestRead.current++
    setOpen(false)
  }

  useEffect(() => {
    if (!open) return
    dialog.current?.showModal()
    void read(1)
    return () => { latestRead.current++ }
  }, [open, sessionId, messageId])

  return <><button type="button" aria-label="提交回复到评测" onClick={() => { setCount(1); setResolution(''); setSaved(false); setOpen(true) }}>用于评测</button>
    {open && createPortal(<dialog ref={dialog} aria-label="提交评测反馈" onCancel={event => { event.preventDefault(); close() }}
      style={{ maxWidth: 'min(38rem, 92vw)', maxHeight: 'min(75vh, 48rem)', padding: '1.25rem', borderRadius: '0.75rem', background: 'Canvas', color: 'CanvasText' }}>
      <h2>提交评测反馈</h2>
      <label>以此回复为止的最近轮数 <input aria-label="最近轮数" type="number" min={1} max={20} value={count || ''} disabled={saving || saved}
        onChange={event => { latestRead.current++; setCount(Number(event.target.value)); setPreview(null); setReading(false) }} /></label>
      <button type="button" disabled={!Number.isInteger(count) || count < 1 || count > 20 || reading || saving || saved} onClick={() => { void read(count) }}>预览轮次</button>
      {reading && <p role="status">正在读取所选轮次</p>}
      {error && <p role="alert">{error}</p>}
      {preview && !preview.item && <p>请先使用这条回复的点赞或点踩保存评价，再打开此处。</p>}
      {preview && <ol>{preview.turns.map(turn => <li key={turn.id}><p>{turn.inputs.map(input => input.text).join('\n')}</p>
        {turn.replies.map(reply => <p key={reply.id}>{reply.text}</p>)}
        {turn.tools.length > 0 && <small>{turn.tools.length} 项工具调用</small>}</li>)}</ol>}
      {preview?.item && <label>任务结果（可选） <select aria-label="任务结果" value={resolution} disabled={saving || saved}
        onChange={event => setResolution(event.target.value as FeedbackResolution | '')}>
        <option value="">暂不填写</option><option value="resolved">已确认解决</option><option value="unresolved">尚未解决</option><option value="unverified">还没验证</option>
      </select></label>}
      {saved && <p role="status">已提交到平台评测反馈</p>}
      <div><button type="button" disabled={saving} onClick={close}>关闭</button>
        <button type="button" disabled={!preview?.item || reading || saving || saved} onClick={() => { void save() }}>{saving ? '正在提交' : '确认提交'}</button></div>
    </dialog>, document.body)}</>
}

export function apply(ctx: Context) {
  ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions', id: 'hep-evaluation-feedback', order: 20,
    inject: sessionId => ({ sessionId }),
  }, FeedbackAction))
}
