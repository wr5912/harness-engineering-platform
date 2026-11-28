import { useEffect, useRef, useState } from 'react'
import { CaseExpectedPreview } from './case-expected.tsx'
import { CHANNEL } from '../protocol.ts'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import type { PlatformPageProps } from '../protocol.ts'
import { background } from '../background.ts'
import { withUiRequestTimeout } from '../ui-request.ts'
import type { FeedbackCaseDraft, FeedbackCaseLink, FeedbackRecord } from '../../../store/feedback.mts'
import { currentCaseId, placeholderCaseId } from './case-ids.ts'

type Draft = { case_id: string; title: string; scene: string; inputs: string[]; expected_behavior: string; fast: boolean; conditions?: string; basis?: string }
export interface CreatedCaseDocument {
  case: { id: string; title: string; scene: string; inputs: string[]; expected_behavior: string; fast: boolean; tier: string }
  sha256: string
  path: string
  recovered?: boolean
  case_link_kind?: FeedbackCaseLink
}
export interface CaseCreationDialogProps extends PlatformPageProps {
  agentId: string
  experimentId: string
  sourceRun?: { run_id: string; case_id: string }
  sourceFeedback?: string
  caseLink?: { caseId: string; kind: FeedbackCaseLink }
  inline?: boolean
  active?: boolean
  onDirty?(dirty: boolean): void
  onBusy?(busy: boolean): void
  onSaved(document: CreatedCaseDocument): void | Promise<void>
  onClose(): void
}

function storedDraft(key: string | undefined, fallback: Draft): Draft {
  if (!key) return fallback
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) ?? 'null') as Partial<Draft> | null
    if (value && typeof value.case_id === 'string' && typeof value.title === 'string' && typeof value.scene === 'string'
      && typeof value.expected_behavior === 'string' && typeof value.fast === 'boolean'
      && (value.conditions === undefined || typeof value.conditions === 'string')
      && (value.basis === undefined || typeof value.basis === 'string')
      && Array.isArray(value.inputs) && value.inputs.length > 0 && value.inputs.every(input => typeof input === 'string')) return value as Draft
  } catch { /* 读取不到暂存内容时使用反馈原有建议。 */ }
  return fallback
}

export function CaseCreationDialog({ rpc, agentId, experimentId, sourceRun, sourceFeedback, caseLink, inline = false, active = true, onDirty, onBusy, onSaved, onClose }: CaseCreationDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const request = useRef(0)
  const associationOnly = caseLink?.kind === 'evidence'
  const draftKey = inline && sourceFeedback && !associationOnly
    ? `hep.feedback-draft.${agentId}.${sourceFeedback}${caseLink ? '.' + caseLink.caseId : ''}` : undefined
  const [document, setDocument] = useState<any>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [loadedDraft, setLoadedDraft] = useState('')
  const [preview, setPreview] = useState<any>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [verifyWrite, setVerifyWrite] = useState(false)
  const [message, setMessage] = useState('')
  const dirty = !!draft && JSON.stringify(draft) !== loadedDraft
  const caseId = draft?.case_id.trim() ?? ''
  const validCaseId = currentCaseId.test(caseId) && !placeholderCaseId(caseId)
  const conditionsRequired = !!sourceFeedback && !associationOnly && !document?.linked_case
  const missingFeedbackInputs = !!sourceFeedback && !associationOnly && (!draft?.inputs.length || draft.inputs.some(input => !input.trim()))
  const readyToPreview = validCaseId && !missingFeedbackInputs && (!conditionsRequired || !!draft?.conditions?.trim())
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false) }, [dirty])
  useEffect(() => { onBusy?.(busy || loading); return () => onBusy?.(false) }, [busy, loading])
  useEffect(() => { if (active) dialog.current?.showModal(); else dialog.current?.close() }, [active])

  async function call(operation: string, payload: Record<string, unknown>) {
    const result = await rpc.call(CHANNEL, `agents/${operation}`, payload)
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result.value as any
  }
  async function load(keepDraft = false) {
    const id = ++request.current
    setLoading(true); setError(''); setMessage(''); setPreview(null)
    try {
      if (verifyWrite && sourceFeedback) {
        const { items } = await withUiRequestTimeout(call('feedback/list', { agent_id: agentId, feedback_id: sourceFeedback }), '核对反馈保存记录') as { items: FeedbackRecord[] }
        if (id !== request.current) return
        const linked = items.find(item => item.id === sourceFeedback)
        const caseId = linked?.applied_case_id
        if (caseId) {
          const value = await withUiRequestTimeout(call('cases/read', { experiment_id: experimentId, case_id: caseId }), '核对已写入的用例') as CreatedCaseDocument
          if (id !== request.current) return
          if (value.case.id !== caseId) throw new Error('回读用例与反馈关联不一致')
          await saved({ ...value, recovered: true, case_link_kind: linked?.case_link_kind })
          return
        }
      }
      const value = await withUiRequestTimeout(sourceFeedback ? call('feedback/candidate-context', { feedback_id: sourceFeedback, ...(caseLink ? { case_id: caseLink.caseId } : {}) })
        : call(sourceRun ? 'cases/from-run' : 'cases/create-context', { experiment_id: experimentId, ...(sourceRun ?? {}) }), '读取当前用例与来源')
      if (id !== request.current) return
      if (value.agent_id !== agentId) throw new Error('invalid_request: 所选研究版本与智能体不一致')
      setDocument(value); setConflict(false); setVerifyWrite(false)
      if (!keepDraft) {
        const initial = storedDraft(draftKey, value.draft)
        setDraft(initial)
        setLoadedDraft(JSON.stringify(initial))
      }
      else {
        setDraft(current => !current || associationOnly ? value.draft : { ...current, case_id: caseLink?.caseId ?? value.case_id_suggestions?.[current.scene] ?? current.case_id })
        setMessage('已读取最新用例文件，请核对草稿后重新预览。')
      }
      if (inline && value.linked_case) setMessage('已读到现有用例。请预览并确认关联，以恢复反馈回执。')
    } catch (cause) { if (id === request.current) setError((cause as Error).message) }
    finally { if (id === request.current) setLoading(false) }
  }
  function remember(value: Draft) {
    if (!draftKey) return false
    try { window.sessionStorage.setItem(draftKey, JSON.stringify(value)); return true }
    catch { return false }
  }
  function update(next: Draft) {
    setDraft(next); setPreview(null); setMessage('')
    remember(next)
  }
  async function importSuggestion() {
    if (!draft || !sourceFeedback || busy || loading) return
    const id = request.current
    setBusy(true); setError(''); setMessage('')
    try {
      const value = await withUiRequestTimeout(call('feedback/draft-read', { feedback_id: sourceFeedback }), '读取助手草稿') as { draft?: FeedbackCaseDraft }
      if (id !== request.current) return
      if (!value.draft) { setMessage('助手草稿暂未保存。'); return }
      const hasEdits = draft.title.trim() || draft.expected_behavior.trim() || draft.conditions?.trim()
        || JSON.stringify(draft.inputs) !== JSON.stringify(document.draft.inputs)
      if (hasEdits && !window.confirm('使用助手草稿替换当前标题、复测条件、输入和预期？')) return
      update({ ...draft, ...value.draft })
      setMessage('助手草稿已回填，请核对证据、复测条件和预期行为。')
    } catch (cause) { if (id === request.current) setError((cause as Error).message) }
    finally { if (id === request.current) setBusy(false) }
  }
  async function saved(value: CreatedCaseDocument) {
    if (draftKey) try { window.sessionStorage.removeItem(draftKey) } catch { /* 用例已写入时不受浏览器存储影响。 */ }
    await onSaved({ ...value, ...(!value.recovered && caseLink ? { case_link_kind: caseLink.kind } : {}) })
    onClose()
  }
  function payload() {
    const { conditions, basis: _basis, ...fields } = draft!
    return { ...fields, case_id: caseId, experiment_id: experimentId, expected_sha256: document.sha256,
      ...(sourceFeedback && !associationOnly ? { conditions } : {}),
      ...(document.source_run_id ? { source_run_id: document.source_run_id, source_case_id: document.source_case_id } : {}) }
  }
  async function perform(save: boolean) {
    if (!draft || !document || !readyToPreview || busy || loading || conflict || verifyWrite || save && !preview) return
    const id = request.current
    setBusy(true); setError(''); setMessage('')
    try {
      const pending = sourceFeedback ? call(save ? 'feedback/candidate-apply' : 'feedback/candidate-preview', {
        feedback_id: sourceFeedback, source_digest: document.candidate.source_digest, draft: payload(),
        ...(caseLink ? { case_link_kind: caseLink.kind } : {}),
        ...(save ? { confirm: true, expected_preview_sha256: preview.sha256 } : {}),
      }) : call(save ? 'cases/create' : 'cases/create-preview', payload())
      let response = pending
      if (!save) response = withUiRequestTimeout(pending, '生成用例预览')
      else if (sourceFeedback) response = withUiRequestTimeout(pending, '保存反馈用例', 30_000)
      const value = await response
      if (id !== request.current) return
      if (save) { setLoadedDraft(JSON.stringify(draft)); await saved(value) }
      else { setPreview(value); setMessage(associationOnly ? '确认后将此反馈关联到用例。' : '差异预览已生成，尚未写入。') }
    } catch (cause) {
      if (id !== request.current) return
      const detail = (cause as Error).message
      setError(`${detail}；当前草稿已保留。`); setPreview(null)
      if (detail.startsWith('conflict:')) setConflict(true)
      else if (inline && save) setVerifyWrite(true)
    } finally { if (id === request.current) setBusy(false) }
  }
  function close() {
    if (busy || loading) return
    if (dirty && !(inline && draft && remember(draft)) && !window.confirm('关闭并放弃当前新增用例草稿？')) return
    onClose()
  }

  useEffect(() => {
    if (active) dialog.current?.showModal()
    background('evaluation/cases-editor/load', load)
    return () => { request.current++; dialog.current?.close() }
  }, [agentId, experimentId, sourceRun?.run_id, sourceRun?.case_id, sourceFeedback, caseLink?.caseId, caseLink?.kind])
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (dirty || busy) { event.preventDefault(); event.returnValue = '' } }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [dirty, busy])

  const titleId = inline ? 'feedback-case-edit-title' : 'evaluation-case-create-title'
  const scenesId = inline ? 'feedback-case-scenes' : 'evaluation-case-scenes'
  const caseIdHint = `${titleId}-case-id-hint`
  const grouping = draft && <>
    <label className="harness-eval-field">用例编号<input aria-label="新增用例编号" aria-describedby={caseIdHint} aria-invalid={!!caseId && !validCaseId} disabled={busy || loading} value={draft.case_id} placeholder="U-ASSET-001" onChange={event => update({ ...draft, case_id: event.target.value })} />
      <small id={caseIdHint}>{!document?.draft?.case_id && '当前场景没有可自动续用的编号。'}请填写 U-场景英文缩写-三位序号，例如 U-ASSET-001。场景缩写使用有业务含义的大写字母。</small></label>
    <label className="harness-eval-field">场景<input aria-label="新增用例场景" list={scenesId} disabled={busy || loading} value={draft.scene} onChange={event => update({ ...draft, scene: event.target.value, case_id: document?.case_id_suggestions?.[event.target.value] ?? '' })} /><datalist id={scenesId}>{document?.scenes?.map((scene: string) => <option key={scene} value={scene} />)}</datalist></label>
  </>
  const content = <>
    <div className="harness-eval-section-heading"><div><h2 id={titleId}>{associationOnly ? '仅关联证据' : caseLink ? '补充已有用例' : inline ? '预期草稿' : sourceRun ? '从运行记录整理测试用例' : '新增测试用例'}{loading && draft ? <LoadingIndicator label="刷新用例来源" /> : null}</h2>{!inline && <small>{agentId} · {experimentId}</small>}</div><button type="button" disabled={busy || loading} onClick={close}>{inline ? '收起草稿' : '关闭'}</button></div>
    <div className={inline ? undefined : 'harness-eval-dialog-body'}>
    {!inline && <p className="harness-eval-note">新增内容写入智能体共用的 evaluation.md；已启动和历史 Run 保留冻结口径。</p>}
    {sourceRun && <p className="harness-eval-note">来源：{sourceRun.run_id} / {sourceRun.case_id}。仅复制冻结输入，请调整为新的复现输入并独立填写预期行为；实际回答不会作为参考答案。</p>}
    {inline && document?.requires_input_review && <p role="status">请补齐留空的轮次，并核对附件等复测条件。</p>}
    {loading && !draft && <LoadingIndicator label="读取当前用例与来源" block />}
    {error && <p role="alert">{error}{!document && <button type="button" disabled={loading} onClick={() => { background('evaluation/cases-editor/load', load) }}>重新读取</button>}</p>}
    {(conflict || verifyWrite) && <p role="alert">{verifyWrite ? '先核对写入结果，再继续处理草稿。' : '用例文件已变化，请重新读取后核对。'}<button type="button" disabled={busy || loading} onClick={() => { background('evaluation/cases-editor/load', () => load(true)) }}>{verifyWrite ? '核对写入结果' : '保留草稿并重读最新版本'}</button></p>}
    {draft && caseLink && <p><strong>{caseLink.caseId}</strong> · {document?.original_case?.title}</p>}
    {associationOnly && draft && <CaseExpectedPreview text={document?.original_case?.expected_behavior ?? draft.expected_behavior} />}
    {draft && !associationOnly && <div className="harness-eval-editor">
      {!caseLink && (inline && document?.draft?.case_id ? <details><summary>场景与编号{!validCaseId && '（请核对编号）'}</summary>{grouping}</details> : grouping)}
      <label className="harness-eval-field">{inline ? '用例标题' : '名称'}<input aria-label="新增用例名称" disabled={busy || loading} value={draft.title} onChange={event => update({ ...draft, title: event.target.value })} /></label>
      {inline && <label className="harness-eval-field"><span>复测条件{conditionsRequired && <span aria-hidden="true">（必填）</span>}</span><textarea aria-label="复测条件" rows={3} required={conditionsRequired} disabled={busy || loading} value={draft.conditions ?? ''} placeholder="填写需要固定的数据、服务状态或其他前置条件。" onChange={event => update({ ...draft, conditions: event.target.value })} /></label>}
      {inline && draft.basis && <details><summary>助手提炼依据</summary><p>{draft.basis}</p></details>}
      <h3>多轮输入</h3>{draft.inputs.map((value, index) => <div className="harness-eval-input-turn" key={index}><label className="harness-eval-field">第 {index + 1} 轮<textarea aria-label={`新增用例第 ${index + 1} 轮输入`} rows={3} disabled={busy || loading} value={value} onChange={event => update({ ...draft, inputs: draft.inputs.map((item, at) => at === index ? event.target.value : item) })} /></label><button type="button" disabled={busy || loading || draft.inputs.length === 1} onClick={() => update({ ...draft, inputs: draft.inputs.filter((_, at) => at !== index) })}>移除第 {index + 1} 轮</button></div>)}
      <button type="button" disabled={busy || loading} onClick={() => update({ ...draft, inputs: [...draft.inputs, ''] })}>＋ 添加一轮输入</button>
      <label className="harness-eval-field">预期行为<textarea aria-label="新增用例预期行为" rows={5} disabled={busy || loading} value={draft.expected_behavior} placeholder="填写应如何判断正确行为，保留无法判断的条件。" onChange={event => update({ ...draft, expected_behavior: event.target.value })} /></label>
      <CaseExpectedPreview text={draft.expected_behavior} />
      <label className="harness-eval-check"><input type="checkbox" disabled={busy || loading} checked={draft.fast} onChange={event => update({ ...draft, fast: event.target.checked })} />纳入快速评测（fast）</label>
    </div>}
    {message && <p role="status">{message}</p>}{preview && <details open><summary>{caseLink ? '变更预览' : '新增用例差异'}</summary><pre className="harness-asset-content">{preview.diff || '已有用例与已确认草稿一致。'}</pre></details>}
    </div>
    {draft && <div className={inline ? 'harness-eval-actions' : 'harness-eval-actions harness-eval-dialog-footer'}>
      {inline && !associationOnly && <button type="button" disabled={busy || loading} onClick={() => { background('evaluation/cases-editor/import-suggestion', importSuggestion) }}>回填助手草稿</button>}
      {inline && !associationOnly && <button type="button" disabled={busy || loading} onClick={() => {
        if (remember(draft)) setMessage('草稿已暂存。')
        else setError('当前浏览器无法暂存草稿。')
      }}>暂存草稿</button>}
      {inline && preview ? <button type="button" disabled={busy} onClick={() => { setPreview(null); setMessage('') }}>返回修改</button>
        : <button type="button" disabled={busy || loading || conflict || verifyWrite || !readyToPreview} onClick={() => { background('evaluation/cases-editor/perform', () => perform(false)) }}>{busy ? '处理中…' : associationOnly ? '预览证据关联' : caseLink ? '预览补充差异' : inline ? '预览加入用例' : '预览差异'}</button>}
      {(!inline || preview) && <button type="button" className="harness-primary" disabled={busy || loading || conflict || verifyWrite || !readyToPreview || !preview} onClick={() => { background('evaluation/cases-editor/perform', () => perform(true)) }}>{associationOnly ? '确认关联证据' : caseLink ? '确认补充用例' : inline ? '确认加入用例' : '确认新增用例'}</button>}
    </div>}
  </>
  return inline ? <div className="harness-eval-feedback-editor">{content}</div>
    : <dialog ref={dialog} className="harness-eval-decision-dialog" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); close() }}>{content}</dialog>
}
