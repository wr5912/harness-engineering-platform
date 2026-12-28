import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Button, Modal, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  FeedbackDialogInjected, FeedbackDialogProps, FeedbackDialogTarget, MessageFeedbackActionProps, MessageFeedbackInjected,
} from '@deepseek-ai/dsh-client-ui-message-feedback/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import { businessFeedbackPath } from '@harness-engineering-platform/hep-business-feedback/path'
import type { FeedbackResolution, FeedbackSelection, FeedbackSelectionRequest } from '@harness-engineering-platform/hep-business-feedback/evidence'

export const name = 'hep-business-feedback-client'
export const inject = ['slots', 'feedbackUi']

type MessageTarget = Extract<FeedbackDialogTarget, { kind: 'message' }>
type Target = Pick<FeedbackSelectionRequest, 'session_id' | 'message_id'>
type Submission = FeedbackSelectionRequest & { native_version: string }
type DialogProps = FeedbackDialogProps & {
  sessionId: SessionId
  nativeState: FeedbackDialogInjected['hooks']['dialog']
  currentFeedback: MessageFeedbackInjected['current']
}
type Form = {
  count: number
  resolution: FeedbackResolution | ''
  settings?: boolean
  reading?: boolean
  preview?: FeedbackSelection
  error?: string
}
type HeldDraft = { submission?: Submission; confirmation?: FeedbackSelection; error?: string; editSelection?: boolean }
type Committed = { target: MessageTarget; version: string }

const overlaySlot = 'conversation.input.overlay'
const actionsSlot = 'conversation.chat.assistant-actions'
const validCount = (count: number) => Number.isSafeInteger(count) && count >= 1 && count <= 20

async function capture<T>(body: Target & Partial<FeedbackSelectionRequest>, signal?: AbortSignal): Promise<T> {
  const base = /^(.*\/agents\/[a-z0-9-]+\/instances\/[a-z0-9-]+)\//.exec(window.location.pathname)?.[1]
  if (!base) throw new Error('当前页面没有业务实例路径')
  const timeout = AbortSignal.timeout(9000)
  const response = await fetch(base + businessFeedbackPath, {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  const value = await response.json().catch(() => null)
  if (!response.ok) {
    throw Object.assign(new Error(value?.error ?? '无法保存或读取评测反馈'), { status: response.status })
  }
  if (!value) throw new Error('未收到可读取的评测反馈回执')
  return value as T
}

function RoundPreview({ preview }: { preview: FeedbackSelection }) {
  return <ol aria-label="选中轮次" style={{ marginBlock: '0.5rem', maxHeight: 'min(30vh, 16rem)', overflow: 'auto', overflowWrap: 'anywhere' }}>
    {preview.turns.map(turn => <li key={turn.id}>
      {turn.inputs.map(input => <p key={input.id}>{input.text}</p>)}
      {turn.replies.map(reply => <p key={reply.id}>{reply.text}</p>)}
      {turn.tools.length > 0 && <small>{turn.tools.length} 项工具调用</small>}
    </li>)}
  </ol>
}

function useRoundDraft(sessionId: SessionId, target: MessageTarget) {
  const [form, setForm] = useState<Form>({ count: 1, resolution: '' })
  const reading = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => reading.current?.abort(), [])

  function update(patch: Partial<Form>) {
    if (patch.count !== undefined) {
      reading.current?.abort()
      patch = { ...patch, reading: false, preview: undefined, error: undefined }
    }
    setForm(previous => ({ ...previous, ...patch }))
  }

  async function flipPreview() {
    if (!validCount(form.count)) return
    reading.current?.abort()
    if (form.reading || form.preview) { update({ reading: false, preview: undefined }); return }
    const controller = new AbortController()
    reading.current = controller
    update({ reading: true, error: undefined })
    try {
      const preview = await capture<FeedbackSelection>({ session_id: sessionId, message_id: target.messageId,
        turn_count: form.count }, controller.signal)
      if (!controller.signal.aborted) update({ preview })
    } catch (cause) {
      if (!controller.signal.aborted) update({ error: (cause as Error).message })
    } finally {
      if (!controller.signal.aborted) update({ reading: false })
    }
  }
  return { form, update, flipPreview, cancelRead: () => reading.current?.abort() }
}

function EvaluationFields({ form, held, update, flipPreview, retry }: {
  form: Form
  held: HeldDraft | null
  update: (patch: Partial<Form>) => void
  flipPreview: () => Promise<void>
  retry: () => Promise<void>
}) {
  const error = held?.error ?? form.error
  const report = (cause: Error) => update({ error: cause.message })
  return <>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
      <Button variant="outline" size="sm" aria-expanded={!!form.settings} disabled={!!held}
        onClick={() => update({ settings: !form.settings })}>轮次设定</Button>
      <Button variant="outline" size="sm" aria-expanded={!!(form.preview || form.reading)} disabled={!!held || !validCount(form.count)}
        onClick={() => { flipPreview().catch(report) }}>预览</Button>
    </div>
    {form.settings && <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem 1rem', marginBlockStart: '0.5rem' }}>
      <label>最近轮数 <input type="number" min={1} max={20} value={form.count || ''} disabled={!!held}
        style={{ width: '5em' }} onChange={event => update({ count: Number(event.target.value) })} /></label>
      <label>解决状态 <select value={form.resolution} disabled={!!held}
        onChange={event => update({ resolution: event.target.value as FeedbackResolution | '' })}>
        <option value="">暂不填写</option><option value="resolved">已确认解决</option>
        <option value="unresolved">尚未解决</option><option value="unverified">还没验证</option>
      </select></label>
    </div>}
    {form.reading && <p role="status">正在读取所选轮次</p>}
    {held?.confirmation ? <RoundPreview preview={held.confirmation} /> : form.preview && <RoundPreview preview={form.preview} />}
    {error && <p role="alert">{error}</p>}
    {held?.error && held.submission && <Button variant="outline" size="sm" onClick={() => { retry().catch(report) }}>
      {held.confirmation ? '确认当前轮次并保存' : '重试保存'}
    </Button>}
  </>
}

async function storeSubmission(submission: Submission): Promise<HeldDraft | null> {
  const { session_id, message_id, turn_count } = submission
  const address = { session_id, message_id, turn_count }
  let expected = submission.expected_selection_sha256
  try {
    expected ??= (await capture<FeedbackSelection>(address)).selection_sha256
    const receipt = await capture<{ status: string; feedback_id: string; native_version: string }>({ ...submission, expected_selection_sha256: expected })
    if (!['received', 'duplicate'].includes(receipt.status) || !receipt.feedback_id || receipt.native_version !== submission.native_version) {
      throw new Error('回执未确认本次评分版本，请核对后重试。')
    }
    return null
  } catch (cause) {
    const { status, message } = cause as Error & { status?: number }
    const pending = { ...submission, expected_selection_sha256: expected }
    if (status === 422) return { error: message, editSelection: true }
    if (status === 409 && expected) {
      const current = await capture<FeedbackSelection>(address).catch(() => undefined)
      if (!current) return { submission: pending, error: '原生评价已保存。暂时无法核对所选轮次，请重试。' }
      if (current.selection_sha256 !== expected) return {
        confirmation: current, submission: { ...pending, expected_selection_sha256: current.selection_sha256 },
        error: '原生评价已保存。所选轮次已变化，请核对当前内容后确认。',
      }
    }
    const retryable = status === undefined || status >= 500 || status === 429 || status === 408
    return { ...(retryable ? { submission: pending } : {}), error: '原生评价已保存，评测反馈保存失败。' + message }
  }
}

function FeedbackPanel({ sessionId, committed, close, saved }: {
  sessionId: SessionId
  committed: Committed
  close: () => void
  saved: () => void
}) {
  const { form, update, flipPreview, cancelRead } = useRoundDraft(sessionId, committed.target)
  const [held, setHeld] = useState<HeldDraft | null>(null)
  const active = useRef(false)
  const present = useRef(false)
  useLayoutEffect(() => { present.current = true; return () => { present.current = false } }, [])

  async function save() {
    if (active.current || (held && !held.submission)) return
    if (!validCount(form.count)) { update({ error: '最近轮数须为 1 至 20 的整数' }); return }
    active.current = true
    cancelRead()
    update({ reading: false, error: undefined })
    const submission = held?.submission ?? {
      session_id: sessionId, message_id: committed.target.messageId, native_version: committed.version,
      turn_count: form.count, expected_selection_sha256: form.preview?.selection_sha256,
      ...(form.resolution ? { user_resolution: form.resolution } : {}),
    }
    setHeld({})
    try {
      const result = await storeSubmission(submission)
      if (!present.current) return
      if (result?.editSelection) { setHeld(null); update({ error: result.error }); return }
      if (result) setHeld(result)
      else saved()
    } finally { active.current = false }
  }

  return <Modal open title="评测反馈" closeLabel="关闭评测反馈" onClose={close} description="原生评价已保存。请选择要随评测反馈保存的交互轮次。"
    footer={!held && <Button variant="primary" disabled={!validCount(form.count) || form.reading}
      onClick={() => { save().catch(cause => update({ error: (cause as Error).message })) }}>保存评测反馈</Button>}>
    <EvaluationFields form={form} held={held} retry={save} flipPreview={flipPreview} update={update} />
    {held && !held.error && <p role="status">正在保存评测反馈</p>}
  </Modal>
}

function EvaluationDialog({ NativeDialog, ...props }: DialogProps & { NativeDialog: ComponentType<FeedbackDialogProps> }) {
  const [committed, setCommitted] = useState<Committed | null>(null)
  const [notice, setNotice] = useState('')
  const operation = useRef<object | null>(null)
  useLayoutEffect(() => () => { operation.current = null }, [props.sessionId])

  async function submit() {
    const initial = props.nativeState.getSnapshot()
    const target = initial.target
    if (target?.kind !== 'message') return props.submit()
    if (operation.current || initial.submitting) return
    const attempt = {}
    operation.current = attempt
    const previous = props.currentFeedback(target.messageId)?.version
    try {
      await props.submit()
      if (operation.current !== attempt) return
      const current = props.nativeState.getSnapshot()
      if (current.target || current.failure !== null || current.toast === initial.toast) return
      const item = props.currentFeedback(target.messageId)
      if (item && item.version !== previous && item.rating === target.rating) {
        setNotice('')
        setCommitted({ target, version: item.version })
      } else setNotice('原生评价已保存，无法核对本次评分版本。')
    } finally { if (operation.current === attempt) operation.current = null }
  }

  return <>
    <NativeDialog {...props} submit={submit} dismiss={() => { operation.current = null; props.dismiss() }} />
    {committed && <FeedbackPanel key={committed.version} sessionId={props.sessionId} committed={committed}
      close={() => setCommitted(null)} saved={() => { setCommitted(null); setNotice('评测反馈已保存') }} />}
    {notice && <Toast text={notice} onDone={() => setNotice('')} />}
  </>
}

function SavedRatingAction(props: MessageFeedbackActionProps & { sessionId: SessionId }) {
  const allowed = props.useAccess('messageFeedback/put')
  const rating = props.useFeedback(view => view.items.get(props.messageId))
  const [opened, setOpened] = useState<Committed | null>(null)
  const [saved, setSaved] = useState(false)
  const seeded = useRef(false)
  const { ensure } = props
  useEffect(() => {
    if (!allowed || seeded.current) return
    seeded.current = true
    ensure().catch(() => { seeded.current = false })
  }, [allowed, ensure])
  if (!allowed || !rating) return null
  const open = () => {
    setSaved(false)
    setOpened({ target: { kind: 'message', messageId: props.messageId, rating: rating.rating }, version: rating.version })
  }
  return <>
    <Button size="sm" variant="ghost" onClick={open}>评测反馈</Button>
    {opened && <FeedbackPanel key={opened.version} sessionId={props.sessionId} committed={opened}
      close={() => setOpened(null)} saved={() => { setOpened(null); setSaved(true) }} />}
    {saved && <Toast text="评测反馈已保存" onDone={() => setSaved(false)} />}
  </>
}

function nativeEntry(entries: readonly StoredEntry[], id: string) {
  return entries.find(entry => entry.options.id === id && entry.locale === 'feedback'
    && (entry.options.priority ?? 0) === 0 && typeof entry.component === 'function' && entry.inject)
}

export function apply(ctx: Context) {
  ctx.effect(() => {
    let stopped = false
    let active: { dialog: StoredEntry; actions: StoredEntry; dispose: () => void } | undefined
    function refresh() {
      queueMicrotask(() => {
        if (stopped) return
        const dialog = nativeEntry(ctx.slots.entries(overlaySlot), 'feedback-dialog')
        const actions = nativeEntry(ctx.slots.entries(actionsSlot), 'feedback')
        if (active?.dialog === dialog && active?.actions === actions) return
        active?.dispose()
        active = undefined
        if (!dialog || !actions) return
        const NativeDialog = dialog.component as ComponentType<FeedbackDialogProps>
        const injectDialog = dialog.inject as unknown as (sessionId: SessionId) => FeedbackDialogInjected
        const injectActions = actions.inject as unknown as (sessionId: SessionId) => MessageFeedbackInjected
        const dispose = ctx.slots.register({
          name: overlaySlot, id: 'feedback-dialog', priority: -1, order: dialog.options.order, locale: 'feedback',
          inject: sessionId => {
            const original = injectDialog(sessionId)
            return { ...original, sessionId, nativeState: original.hooks.dialog, currentFeedback: injectActions(sessionId).current }
          },
        }, (props: DialogProps) => <EvaluationDialog key={props.sessionId} {...props} NativeDialog={NativeDialog} />)
        const disposeAction = ctx.slots.register({
          name: actionsSlot, id: 'hep-evaluation-feedback', order: (actions.options.order ?? 0) + 1, locale: 'feedback',
          inject: sessionId => ({ ...injectActions(sessionId), sessionId }),
        }, SavedRatingAction)
        active = { dialog, actions, dispose: () => { disposeAction(); dispose() } }
      })
    }
    const dispose = [ctx.slots.subscribe(overlaySlot, refresh), ctx.slots.subscribe(actionsSlot, refresh)]
    refresh()
    return () => { stopped = true; dispose.forEach(stop => stop()); active?.dispose() }
  }, '按原生评分版本打开评测反馈面板')
}
