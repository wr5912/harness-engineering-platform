import { useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  FeedbackDialogInjected, FeedbackDialogProps, FeedbackDialogState, FeedbackDialogTarget, MessageFeedbackInjected,
} from '@deepseek-ai/dsh-client-ui-message-feedback/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import { businessFeedbackPath } from './contracts.ts'
import type { FeedbackResolution, FeedbackSelection, FeedbackSelectionRequest } from './native-feedback.ts'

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
  target: MessageTarget
  count: number
  resolution: FeedbackResolution | ''
  settings?: boolean
  reading?: boolean
  preview?: FeedbackSelection
  error?: string
}
type HeldDraft = { view: FeedbackDialogState; submission?: Submission; confirmation?: FeedbackSelection; error?: string }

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
  if (!response.ok || !value) {
    throw Object.assign(new Error(value?.error ?? '无法保存或读取评测反馈'), { status: response.status })
  }
  return value as T
}

/** 通过原生无障碍标识定位当前表单，只在详情输入框后挂载自身的控件。 */
function useModalField(target: MessageTarget | undefined, title: string, detail: string) {
  const [mount, setMount] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!target) return
    const fields = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'))
      .filter(dialog => dialog.getAttribute('aria-label') === title)
      .flatMap(dialog => Array.from(dialog.querySelectorAll('textarea')))
      .filter(field => field.getAttribute('aria-label') === detail)
    if (fields.length !== 1) return
    const host = document.createElement('div')
    fields[0]!.after(host)
    setMount(host)
    return () => { host.remove() }
  }, [target, title, detail])
  return mount?.isConnected ? mount : null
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

function useRoundDraft(sessionId: SessionId, target: MessageTarget | undefined) {
  const [edited, setEdited] = useState<Form | null>(null)
  const reading = useRef<AbortController | null>(null)
  const form = target && (edited?.target === target ? edited : { target, count: 1, resolution: '' } satisfies Form)
  useLayoutEffect(() => () => reading.current?.abort(), [target])

  function update(patch: Partial<Form>) {
    if (!form) return
    if (patch.count !== undefined) {
      reading.current?.abort()
      patch = { ...patch, reading: false, preview: undefined, error: undefined }
    }
    setEdited(previous => ({ ...(previous?.target === target ? previous : form), ...patch }))
  }

  async function flipPreview() {
    if (!form || !validCount(form.count)) return
    reading.current?.abort()
    if (form.reading || form.preview) { update({ reading: false, preview: undefined }); return }
    const controller = new AbortController()
    reading.current = controller
    update({ reading: true, error: undefined })
    try {
      const preview = await capture<FeedbackSelection>({ session_id: sessionId, message_id: form.target.messageId,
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

async function storeSubmission(view: FeedbackDialogState, submission: Submission): Promise<HeldDraft | null> {
  const { session_id, message_id, turn_count } = submission
  const address = { session_id, message_id, turn_count }
  let expected = submission.expected_selection_sha256
  try {
    expected ??= (await capture<FeedbackSelection>(address)).selection_sha256
    await capture({ ...submission, expected_selection_sha256: expected })
    return null
  } catch (cause) {
    const { status, message } = cause as Error & { status?: number }
    const pending = { ...submission, expected_selection_sha256: expected }
    if (status === 409 && expected) {
      const current = await capture<FeedbackSelection>(address).catch(() => undefined)
      if (!current) return { view, submission: pending, error: '原生评价已保存。暂时无法核对所选轮次，请重试。' }
      if (current.selection_sha256 !== expected) return {
        view, confirmation: current, submission: { ...pending, expected_selection_sha256: current.selection_sha256 },
        error: '原生评价已保存。所选轮次已变化，请核对当前内容后确认。',
      }
    }
    const retryable = status === undefined || status >= 500 || status === 429 || status === 408
    return { view, ...(retryable ? { submission: pending } : {}), error: '原生评价已保存，评测反馈保存失败。' + message }
  }
}

function EvaluationDialog({ NativeDialog, ...props }: DialogProps & { NativeDialog: ComponentType<FeedbackDialogProps> }) {
  const native = props.useDialog(snapshot => snapshot)
  const [held, setHeld] = useState<HeldDraft | null>(null)
  const operation = useRef<{ dismissed: boolean } | null>(null)
  const view = held?.view ?? native
  const target = view.target?.kind === 'message' ? view.target : undefined
  const { form, update, flipPreview, cancelRead } = useRoundDraft(props.sessionId, target)
  const mount = useModalField(target, props.t('dialog.title'), props.t('dialog.detail'))

  async function retry() {
    if (!held?.submission || operation.current) return
    const attempt = { dismissed: false }
    operation.current = attempt
    setHeld({ view: held.view })
    try {
      const result = await storeSubmission(held.view, held.submission)
      if (!attempt.dismissed) setHeld(result)
    } finally { operation.current = null }
  }

  async function submit() {
    if (!form || !mount) return props.submit()
    if (operation.current || held) return
    if (!validCount(form.count)) { update({ error: '最近轮数须为 1 至 20 的整数' }); return }
    const attempt = { dismissed: false }
    operation.current = attempt
    cancelRead()
    update({ reading: false, error: undefined })
    setHeld({ view: native })
    const address = { session_id: props.sessionId, message_id: form.target.messageId, turn_count: form.count }
    let result: HeldDraft | null = null
    try {
      const previousVersion = props.currentFeedback(form.target.messageId)?.version
      await props.submit()
      const after = props.nativeState.getSnapshot()
      if (after.failure !== null || after.toast === native.toast) return
      const item = props.currentFeedback(form.target.messageId)
      if (!item || item.version === previousVersion || item.rating !== form.target.rating) {
        result = { view: native, error: '原生评价已保存，评测反馈未能核对本次评分版本。' }
        return
      }
      result = await storeSubmission(native, { ...address, native_version: item.version,
        expected_selection_sha256: form.preview?.selection_sha256, ...(form.resolution ? { user_resolution: form.resolution } : {}) })
    } catch (cause) {
      if (!attempt.dismissed) update({ error: (cause as Error).message })
    } finally {
      operation.current = null
      if (!attempt.dismissed) setHeld(result)
    }
  }

  function dismiss() {
    if (operation.current) operation.current.dismissed = true
    setHeld(null)
    props.dismiss()
  }

  const display = held ? { ...held.view, failure: null, toast: 0, submitting: true } : native
  return <>
    <NativeDialog {...props} useDialog={selector => selector(display)} submit={submit} dismiss={dismiss}
      t={held?.error ? (key, values) => key === 'submitting'
        ? (held.submission ? '评测反馈待保存' : '评测反馈未保存') : props.t(key, values) : props.t} />
    {mount && form && createPortal(<EvaluationFields form={form} held={held} retry={retry} flipPreview={flipPreview}
      update={update} />, mount)}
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
        // 复用锁定 DSH 注册的原生组件及同一个 Session 控制器。
        const NativeDialog = dialog.component as ComponentType<FeedbackDialogProps>
        const injectDialog = dialog.inject as unknown as (sessionId: SessionId) => FeedbackDialogInjected
        const injectActions = actions.inject as unknown as (sessionId: SessionId) => MessageFeedbackInjected
        const dispose = ctx.slots.register({
          name: overlaySlot, id: 'feedback-dialog', priority: -1, order: dialog.options.order, locale: 'feedback',
          inject: sessionId => {
            const original = injectDialog(sessionId)
            return { ...original, sessionId, nativeState: original.hooks.dialog, currentFeedback: injectActions(sessionId).current }
          },
        }, (props: DialogProps) => <EvaluationDialog {...props} NativeDialog={NativeDialog} />)
        active = { dialog, actions, dispose }
      })
    }
    const dispose = [ctx.slots.subscribe(overlaySlot, refresh), ctx.slots.subscribe(actionsSlot, refresh)]
    refresh()
    return () => { stopped = true; dispose.forEach(stop => stop()); active?.dispose() }
  }, '装配原生反馈弹窗的评测控件')
}
