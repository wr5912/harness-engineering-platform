import { useEffect, useRef, useState, type ReactNode } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { navigationHash } from '@harness-engineering-platform/hep-web/navigation'
import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { withUiRequestTimeout } from '../ui-request.ts'
import type { FeedbackCaseLink, FeedbackRecord } from '@harness-engineering-platform/hep-feedback/record'
import type { FeedbackTraceSnapshot, FeedbackTurn } from '@harness-engineering-platform/hep-business-feedback/evidence'
import { CaseCreationDialog, type CreatedCaseDocument } from './cases-editor.tsx'

type FeedbackRow = Omit<FeedbackRecord, 'turn_evidence'> & { evidence_available: boolean }
type FeedbackPreview = { feedback_id: string; candidate: { agent_id: string; instance_id: string; turn_evidence?: FeedbackTurn[] } }
type FeedbackList = { items: FeedbackRow[]; next?: string; instances?: string[] }
type Filter = { instance: string; rating: string; association: string }
type CaseReceipt = { feedbackId: string; caseId: string; recovered: boolean; kind?: FeedbackCaseLink }
type Props = PlatformPageProps & {
  active: boolean
  agentId: string
  agentName: string
  agentPicker: ReactNode
  feedbackId: string
  instanceName: string
  onFeedback(id: string, instance: string): void
  onCase(id: string, feedbackId: string): void
  onEvaluate(id: string, feedbackId: string): void
  onReturnToInstance?(name: string, agentId: string, feedback?: Pick<FeedbackRow, 'id' | 'runtime_generation'>): void
  onBusy?(busy: boolean): void
  onAssistant?(task: string, context: Record<string, unknown>): Promise<void>
}
const resolutions: Record<NonNullable<FeedbackRecord['user_resolution']>, string> = {
  resolved: '已确认解决', unresolved: '尚未解决', unverified: '还没验证',
}
const defaults: Filter = { instance: '', rating: '', association: '' }
const ratingLabel = (rating: FeedbackRecord['rating']) => rating === 'positive' ? '点赞' : '点踩'
const rowTitle = (row: FeedbackRow) => row.note?.trim().split(/\r?\n/, 1)[0] || (ratingLabel(row.rating) + '反馈')
const resolutionLabel = (row: FeedbackRow) => row.user_resolution ? resolutions[row.user_resolution] : '未填写'
const caseStatus = (row: FeedbackRow) => row.applied_case_id ? '已关联' : row.state === 'rejected' ? '不收录为用例' : '未关联'

async function feedbackCall<T>(rpc: PlatformPageProps['rpc'], action: string, payload: Record<string, unknown>, timeout = '读取评测反馈'): Promise<T> {
  const reply = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/' + action, payload), timeout)
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.value as T
}

function useFeedbackData<T>(rpc: PlatformPageProps['rpc'], action: string,
  payload: Record<string, unknown> | undefined, active: boolean) {
  const value = payload === undefined ? '' : JSON.stringify(payload)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<{ value: string; attempt: number; data?: T; error?: string }>()
  useEffect(() => {
    if (!active || !value) return
    let current = true
    background('evaluation/feedback/' + action, async () => {
      try {
        const data = await feedbackCall<T>(rpc, action, JSON.parse(value))
        if (current) setState({ value, attempt, data })
      } catch (cause) {
        if (current) setState(previous => ({ value, attempt, data: previous?.value === value ? previous.data : undefined, error: (cause as Error).message }))
      }
    })
    return () => { current = false }
  }, [rpc, action, value, active, attempt])
  const scoped = state?.value === value ? state : undefined
  return {
    data: scoped?.data, error: scoped?.attempt === attempt ? scoped.error : undefined,
    loading: !!value && (!scoped || scoped.attempt !== attempt),
    reload: () => setAttempt(count => count + 1),
  }
}

function FeedbackFilters({ instanceIds, filter, onChange }: { instanceIds: string[]; filter: Filter; onChange(value: Filter): void }) {
  const instances = [...new Set([...instanceIds, ...(filter.instance ? [filter.instance] : [])])].sort()
  return <div className="harness-eval-filters">
    <label>来源实例<select aria-label="筛选来源实例" value={filter.instance} onChange={event => onChange({ ...filter, instance: event.target.value })}>
      <option value="">全部实例</option>{instances.map(id => <option key={id} value={id}>{id}</option>)}
    </select></label>
    <label>用户评价<select aria-label="筛选用户评价" value={filter.rating} onChange={event => onChange({ ...filter, rating: event.target.value })}>
      <option value="">全部评价</option><option value="positive">点赞</option><option value="negative">点踩</option>
    </select></label>
    <label>用例关联<select aria-label="筛选用例关联" value={filter.association} onChange={event => onChange({ ...filter, association: event.target.value })}>
      <option value="">全部</option><option value="unlinked">未关联</option><option value="linked">已关联</option>
    </select></label>
  </div>
}

function FeedbackActions({ row, busy, onInstance, onAnalyze, onOrganize, onDelete }: {
  row: FeedbackRow; busy: boolean; onInstance?: () => void; onAnalyze?: () => void; onOrganize(): void; onDelete(): void
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = 'feedback-actions-' + row.id
  const linked = !!row.applied_case_id || row.state === 'accepted'
  useEffect(() => {
    const popover = menu.current
    const button = trigger.current
    if (!popover || !button) return
    const positionMenu = () => {
      if (!popover.matches(':popover-open')) return
      const anchor = button.getBoundingClientRect()
      const top = anchor.bottom + 4 + popover.offsetHeight <= window.innerHeight - 8
        ? anchor.bottom + 4 : Math.max(8, anchor.top - popover.offsetHeight - 4)
      popover.style.top = top + 'px'
      popover.style.left = Math.max(8, Math.min(anchor.right - popover.offsetWidth, window.innerWidth - popover.offsetWidth - 8)) + 'px'
      popover.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    }
    popover.addEventListener('toggle', positionMenu)
    return () => popover.removeEventListener('toggle', positionMenu)
  }, [])
  function run(action: () => void) {
    menu.current?.hidePopover()
    action()
  }
  return <>
    <button ref={trigger} type="button" {...{ popovertarget: id }} disabled={busy} aria-label={'操作 ' + rowTitle(row)}>
      操作 <span aria-hidden="true">▾</span>
    </button>
    <div ref={menu} id={id} {...{ popover: 'auto' }} role="group" aria-label={'反馈操作 ' + rowTitle(row)} className="harness-eval-feedback-menu">
      {onInstance && <button type="button" onClick={() => run(onInstance)}>打开实例</button>}
      {onAnalyze && <button type="button" onClick={() => run(onAnalyze)}>分析问题</button>}
      <button type="button" disabled={row.state === 'rejected'} onClick={() => run(onOrganize)}>
        {row.applied_case_id ? '查看关联用例' : '整理复测用例'}
      </button>
      <button type="button" className="harness-eval-delete" disabled={linked} onClick={() => run(onDelete)}>
        {linked ? '删除反馈（已关联用例）' : '删除反馈'}
      </button>
    </div>
  </>
}

function FeedbackTable({ rows, instance, busy, onOpen, actions }: {
  rows: FeedbackRow[]; instance: string; busy: boolean; onOpen(id: string): void; actions(row: FeedbackRow): ReactNode
}) {
  return <div className="harness-table-scroll" role="region" aria-label="评测反馈列表，可横向滚动" tabIndex={0}>
    <table className="harness-eval-run-table harness-eval-feedback-table" aria-label="评测反馈列表">
      <thead><tr><th>反馈摘要</th><th>用户评价</th><th>用户报告解决情况</th><th>用例关联</th><th>更新时间</th><th>操作</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td data-label="反馈摘要"><a className="harness-eval-feedback-link" href={navigationHash({
          page: 'evaluation', tab: 'feedback', agent_id: row.agent_id, feedback_id: row.id, instance_name: instance || undefined,
        })} onClick={event => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          if (!busy) onOpen(row.id)
        }}>{rowTitle(row)}</a><small className="harness-eval-muted">{row.instance_id}</small></td>
        <td data-label="用户评价">{ratingLabel(row.rating)}</td>
        <td data-label="用户报告解决情况">{resolutionLabel(row)}</td>
        <td data-label="用例关联"><span className="harness-eval-badge">{caseStatus(row)}</span>{row.applied_case_id && <small>{row.applied_case_id}</small>}</td>
        <td data-label="更新时间"><time dateTime={row.updated_at}>{new Date(row.updated_at).toLocaleString('zh-CN')}</time></td>
        <td data-label="操作">{actions(row)}</td>
      </tr>)}</tbody>
    </table>
  </div>
}

type TraceReceipt = { feedback_id: string; status: 'unavailable' }
  | { feedback_id: string; status: 'archived'; trace_sha256: string; trace: FeedbackTraceSnapshot }

function Evidence({ rpc, active, row, turns, children }: PlatformPageProps & {
  active: boolean; row: FeedbackRow; turns?: FeedbackTurn[]; children?: ReactNode
}) {
  const [traceOpen, setTraceOpen] = useState(false)
  const trace = useFeedbackData<TraceReceipt>(rpc, 'feedback/selected-trace', traceOpen ? { feedback_id: row.id } : undefined, active)
  const receipt = trace.data?.feedback_id === row.id ? trace.data : undefined
  return <section aria-label="原始交互与证据" className="harness-eval-feedback-evidence">
    <h3>原始交互与证据</h3>
    {row.note && <><h4>用户反馈</h4><p>{row.note}</p></>}
    {children}
    {!!turns?.length && <small>提交时保存的脱敏轮次与工具摘要</small>}
    {turns?.length ? <ol className="harness-eval-turns">{turns.map((turn, index) => <li key={turn.id}>
      <h4>选中第 {index + 1} 轮</h4>
      <h5>用户输入</h5>{turn.inputs.map(message => <p key={message.id}>{message.text}{message.excerpt && <small>（摘录）</small>}</p>)}
      <h5>原回复</h5>{turn.replies.map(message => <p key={message.id}>{message.text}{message.excerpt && <small>（摘录）</small>}
        {message.id === row.message_id && <small>（被评回复）</small>}</p>)}
      {!!turn.tools.length && <details><summary>工具回执</summary><ul>
        {turn.tools.map(tool => <li key={tool.id}>{tool.name} · {tool.failed ? '执行失败' : tool.result_sha256 ? '已收到结果摘要' : '缺少执行结果'}</li>)}
      </ul></details>}
    </li>)}</ol> : turns && <p>此反馈缺少所选轮次证据。</p>}
    {!!turns?.length && <>
      <button type="button" aria-expanded={traceOpen} onClick={() => setTraceOpen(open => !open)}>{traceOpen ? '收起所选原始轨迹' : '查看所选原始轨迹'}</button>
      {traceOpen && <div role="region" aria-label="所选原始轨迹">
        {trace.loading ? <LoadingIndicator label="读取所选原始轨迹" />
          : trace.error ? <p role="alert">{trace.error} <button type="button" onClick={trace.reload}>重试</button></p>
          : receipt?.status === 'archived' ? <><small>显示截至被评回复的已选原生事件。文本已脱敏，附件仅留类型。</small>
            <pre className="harness-asset-content">{JSON.stringify(receipt.trace, null, 2)}</pre></>
          : <p>未封存此反馈的原始轨迹。上方的轮次与工具摘要仍可查看。</p>}
      </div>}
    </>}
    <details><summary>反馈提交时的实例版本与选轮</summary>
      <dl><dt>登记来源</dt><dd>{row.source_id}</dd><dt>登记来源摘要</dt><dd><code>{row.source_digest}</code></dd>
        <dt>运行代次</dt><dd>{row.runtime_generation}</dd><dt>原生反馈版本</dt><dd>{row.native_version}</dd><dt>会话</dt><dd>{row.session_id}</dd>
        <dt>被评回复</dt><dd>{row.message_id}</dd><dt>所选轮次</dt><dd>{row.selected_turn_ids.join('、')}</dd></dl>
    </details>
  </section>
}

function LinkedCase({ rpc, row, caseId, receipt, onCase, onEvaluate }: PlatformPageProps & {
  row: FeedbackRow; caseId: string; receipt?: CaseReceipt; onCase(): void; onEvaluate(): void
}) {
  const [checked, setChecked] = useState<{ caseId: string; title?: string; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let current = true
    if (!caseId) return
    const key = caseId
    setBusy(true)
    background('evaluation/feedback/case-readback', async () => {
      try {
        const result = await feedbackCall<CreatedCaseDocument>(rpc, 'cases/read', { experiment_id: 'business:' + row.agent_id, case_id: caseId }, '核对已写入的用例')
        if (result.case.id !== key) throw new Error('回读用例与反馈关联不一致')
        if (current) setChecked({ caseId: key, title: result.case.title })
      } catch (cause) {
        if (current) setChecked({ caseId: key, error: (cause as Error).message })
      } finally { if (current) setBusy(false) }
    })
    return () => { current = false }
  }, [rpc, caseId, row.agent_id, attempt])
  const result = checked?.caseId === caseId ? checked : undefined
  return <div className="harness-eval-feedback-receipt">
    {busy && <LoadingIndicator label="核对关联用例" />}
    {result?.error && !busy && <p role="alert">已写入，待核对。{result.error} <button type="button" onClick={() => setAttempt(count => count + 1)}>重新核对</button></p>}
    {result?.title && <>
      <h3>{(receipt?.kind ?? row.case_link_kind) === 'evidence' ? '证据已关联' : receipt && !receipt.recovered ? '已纳入用例 · 尚未复测' : '关联用例已回读'}</h3>
      <p>{result.title}</p>
      <div className="harness-eval-actions"><button type="button" onClick={onCase}>查看用例</button>
        <button type="button" className="harness-primary" onClick={onEvaluate}>预览评测</button></div>
    </>}
  </div>
}

function ExistingCaseChoice({ rpc, feedbackId, active, disabled, onChoose }: PlatformPageProps & {
  feedbackId: string; active: boolean; disabled: boolean; onChoose(caseId: string, kind: FeedbackCaseLink): void
}) {
  const [caseId, setCaseId] = useState('')
  const options = useFeedbackData<{ cases: { id: string; title: string }[] }>(rpc, 'feedback/case-options',
    { feedback_id: feedbackId }, active)
  const cases = options.data?.cases ?? []
  const canChoose = !disabled && !options.loading && !options.error && cases.some(item => item.id === caseId)
  return <>
    {options.loading && <LoadingIndicator label="读取已有用例" />}
    {options.error && <p role="alert">{options.error} <button type="button" onClick={options.reload}>重试</button></p>}
    {!options.loading && !options.error && !cases.length && <p>当前智能体暂无可关联用例。</p>}
    {!!cases.length && <>
      <label className="harness-eval-field">已有用例<select disabled={disabled} value={caseId} onChange={event => setCaseId(event.target.value)}>
        <option value="">选择用例</option>
        {cases.map(item => <option key={item.id} value={item.id}>{item.id} · {item.title}</option>)}
      </select></label>
    </>}
    <div className="harness-eval-actions"><button type="button" disabled={!canChoose} onClick={() => onChoose(caseId, 'evidence')}>仅关联证据</button>
      <button type="button" disabled={!canChoose} onClick={() => onChoose(caseId, 'amended')}>补充已有用例</button></div>
  </>
}

export function CaseFeedbackLink({ rpc, agentId, caseId, active, onOpen }: PlatformPageProps & {
  agentId: string; caseId: string; active: boolean; onOpen(id: string): void
}) {
  const list = useFeedbackData<FeedbackList>(rpc, 'feedback/list',
    agentId && caseId ? { agent_id: agentId, case_id: caseId, limit: 25 } : undefined, active)
  const linked = list.data?.items.filter(row => row.applied_case_id === caseId) ?? []
  if (linked.length === 1) return <button type="button" onClick={() => onOpen(linked[0]!.id)}>来源反馈</button>
  if (linked.length > 1) return <details><summary>来源反馈</summary><ul>
    {linked.map(row => <li key={row.id}><button type="button" onClick={() => onOpen(row.id)}>{rowTitle(row)}</button></li>)}
  </ul></details>
  return null
}

export function FeedbackPage(props: Props) {
  const { rpc, active, agentId, feedbackId, instanceName, onFeedback } = props
  const [scope, setScope] = useState({ agentId, instanceName, filter: { ...defaults, instance: instanceName } })
  const [organizing, setOrganizing] = useState('')
  const [editor, setEditor] = useState('')
  const [caseLink, setCaseLink] = useState<{ caseId: string; kind: FeedbackCaseLink }>()
  const [editorBusy, setEditorBusy] = useState(false)
  const [receipt, setReceipt] = useState<CaseReceipt>()
  const [action, setAction] = useState<{ id: string; agentId: string; busy?: boolean; error?: string; deleted?: boolean }>()
  const [pagination, setPagination] = useState<{ key: string; history: string[] }>()
  const heading = useRef<HTMLHeadingElement>(null)
  const filter = scope.agentId === agentId && (scope.instanceName === instanceName || (!!feedbackId && !instanceName))
    ? scope.filter : { ...defaults, instance: instanceName }
  const key = JSON.stringify([agentId, filter])
  const history = pagination?.key === key ? pagination.history : []
  const list = useFeedbackData<FeedbackList>(rpc, 'feedback/list', agentId && !feedbackId ? {
    agent_id: agentId, instance_id: filter.instance || undefined, rating: filter.rating || undefined,
    case_association: filter.association || undefined, limit: 25, after: history.at(-1), include_instances: true,
  } : undefined, active)
  const detail = useFeedbackData<FeedbackList>(rpc, 'feedback/list',
    agentId && feedbackId ? { agent_id: agentId, feedback_id: feedbackId } : undefined, active)
  const records = feedbackId ? detail : list
  const listAction = !feedbackId && action?.agentId === agentId ? action : undefined
  const rows = (list.data?.items ?? []).filter(item => !listAction?.deleted || item.id !== listAction.id)
  const row = detail.data?.items.find(item => item.id === feedbackId && item.agent_id === agentId)
  const preview = useFeedbackData<FeedbackPreview>(rpc, 'feedback/candidate-preview', row ? { feedback_id: row.id } : undefined, active)
  const evidence = preview.data && preview.data.feedback_id === row?.id && preview.data.candidate.agent_id === agentId
    && preview.data.candidate.instance_id === row.instance_id ? preview.data.candidate : undefined
  const evidenceReady = !!row?.evidence_available && !!evidence?.turn_evidence?.length && !preview.loading && !preview.error
  const selectedReceipt = receipt?.feedbackId === row?.id ? receipt : undefined
  const caseId = row?.applied_case_id
  const editing = !!row && editor === row.id && !caseId
  const organizingCase = !!row && organizing === row.id
  const checkingReceipt = !!selectedReceipt && caseId !== selectedReceipt.caseId
  const busy = !!action?.busy || editing && editorBusy
  useEffect(() => { props.onBusy?.(busy); return () => props.onBusy?.(false) }, [busy, props.onBusy])

  function navigate(id: string, organize = false) {
    if (busy) return
    setAction(undefined)
    setOrganizing(organize ? id : '')
    setEditor('')
    if (!id && row) list.reload()
    onFeedback(id, filter.instance)
  }

  function openInstance(selected: FeedbackRow) {
    props.onReturnToInstance?.(selected.instance_id, selected.agent_id, { id: selected.id, runtime_generation: selected.runtime_generation })
  }

  async function removeFeedback(selected: FeedbackRow) {
    if (!window.confirm(`删除反馈「${rowTitle(selected)}」？平台保存的反馈正文、归档证据及用例草稿会被清除，此操作无法撤销。`)) return
    const target = { id: selected.id, agentId: selected.agent_id }
    setAction({ ...target, busy: true })
    try {
      await feedbackCall(rpc, 'feedback/delete', { feedback_id: selected.id, confirm: true }, '删除反馈')
      setAction({ ...target, deleted: true })
      heading.current?.focus()
      if (rows.length === 1 && history.length) setPagination({ key, history: history.slice(0, -1) })
      list.reload()
    } catch (cause) {
      setAction({ ...target, error: (cause as Error).message })
    }
  }

  async function reject(selected: FeedbackRow) {
    setAction({ id: selected.id, agentId: selected.agent_id, busy: true })
    try {
      await feedbackCall(rpc, 'feedback/reject', { feedback_id: selected.id }, '保存反馈处理结果')
      setEditor('')
      detail.reload()
      setAction(undefined)
    } catch (cause) {
      setAction({ id: selected.id, agentId: selected.agent_id, error: (cause as Error).message })
    }
  }

  function didSave(id: string, result: CreatedCaseDocument) {
    setReceipt({ feedbackId: id, caseId: result.case.id, recovered: result.recovered === true, kind: result.case_link_kind })
  }

  async function startAssistant(selected: FeedbackRow, analysis: boolean) {
    setAction({ id: selected.id, agentId: selected.agent_id, busy: true })
    try {
      if (!analysis && selected.state === 'retryable') {
        const { feedback } = await feedbackCall<{ feedback: FeedbackRecord }>(rpc, 'feedback/mark-pending-review',
          { feedback_id: selected.id }, '恢复用例复核')
        detail.reload()
        if (feedback?.id !== selected.id || feedback.state !== 'pending-review') throw new Error('无法恢复用例复核，请重新核对反馈。')
      }
      await props.onAssistant?.(analysis
        ? '请只读分析这条评测反馈。用 agents/feedback/candidate-preview 按当前反馈编号读取保存的证据，必要时用 agents/feedback/selected-trace 读取同一反馈的已选轨迹。结合用户报告、被评回复和工具回执，分别说明观察到的事实、可能原因、证据缺口与下一步验证。实例已移除或证据缺失时，说明还能从哪些现有证据判断。请勿保存草稿、修改配置或文件、重试实例或启动评测。'
        : '用 evaluation-review 技能把这条反馈提炼成可复测的验收用例，保存草稿供我核对。', {
        page: 'evaluation', tab: 'feedback', agent_id: selected.agent_id, feedback_id: selected.id,
        instance_name: selected.instance_id, source_session_id: selected.session_id, source_message_id: selected.message_id,
        selected_turn_ids: selected.selected_turn_ids,
        ...(analysis ? { workflow: 'feedback-analysis', source_id: selected.source_id, source_digest: selected.source_digest,
          runtime_generation: selected.runtime_generation } : { skill: 'evaluation-review' }),
      })
      setAction(undefined)
    } catch (cause) {
      setAction({ id: selected.id, agentId: selected.agent_id, error: (cause as Error).message })
    }
  }

  return <section hidden={!active} role="tabpanel" id="evaluation-panel-feedback" aria-labelledby="evaluation-tab-feedback"
    className="harness-card harness-eval-feedback">
    <div className="harness-eval-section-heading"><h2 ref={heading} tabIndex={-1}>{feedbackId ? '反馈详情' : '评测反馈'}</h2>
      <div className="harness-eval-actions">
        {feedbackId ? <button type="button" disabled={busy} onClick={() => navigate('')}>返回反馈列表</button>
          : instanceName && props.onReturnToInstance && <button type="button" onClick={() => props.onReturnToInstance?.(instanceName, agentId)}>返回实例详情</button>}
        {!feedbackId && agentId && <button type="button" disabled={busy || list.loading} onClick={() => {
          setPagination(undefined)
          list.reload()
        }}>刷新反馈</button>}
      </div></div>
    <div className="harness-eval-filters">{props.agentPicker}</div>
    {!agentId && <p className="harness-eval-empty">选择智能体查看评测反馈。</p>}
    {records.error && <p role="alert">评测反馈读取失败。{records.error} <button type="button" onClick={records.reload}>重试</button></p>}
    {records.loading && !records.data && <LoadingIndicator label="读取评测反馈" block />}
    {!feedbackId && agentId && <>
      <FeedbackFilters instanceIds={list.data?.instances ?? []} filter={filter} onChange={next => {
        if (busy) return
        setPagination(undefined)
        setScope({ agentId, instanceName: next.instance, filter: next })
        if (next.instance !== filter.instance) onFeedback('', next.instance)
      }} />
      {listAction?.error && <p role="alert">{listAction.error}</p>}
      {listAction?.deleted && <p role="status">反馈已删除。</p>}
      {!!rows.length && <FeedbackTable rows={rows} instance={filter.instance} busy={busy} onOpen={navigate} actions={item =>
        <FeedbackActions row={item} busy={busy}
          onInstance={props.onReturnToInstance && (() => openInstance(item))}
          onAnalyze={props.onAssistant && (() => background('evaluation/feedback/analysis', () => startAssistant(item, true)))}
          onOrganize={() => {
            if (item.applied_case_id) props.onCase(item.applied_case_id, item.id)
            else navigate(item.id, true)
          }}
          onDelete={() => background('evaluation/feedback/delete', () => removeFeedback(item))} />} />}
      {!list.error && !list.loading && !rows.length && (filter.instance || filter.rating || filter.association
        ? <div className="harness-eval-empty">当前筛选无反馈
          <button type="button" onClick={() => {
            if (busy) return
            setPagination(undefined)
            setScope({ agentId, instanceName: '', filter: defaults })
            onFeedback('', '')
          }}>清除筛选</button></div>
        : <p className="harness-eval-empty">暂无评测反馈。可在开启评测反馈模式的开发实例中通过回复的赞踩提交。</p>)}
      {(history.length > 0 || list.data?.next) && <div className="harness-eval-actions" aria-label="反馈列表分页">
        <button type="button" disabled={busy || list.loading || !history.length}
          onClick={() => setPagination({ key, history: history.slice(0, -1) })}>上一页</button>
        <button type="button" disabled={busy || list.loading || !list.data?.next} onClick={() => {
          if (list.data?.next) setPagination({ key, history: [...history, list.data.next] })
        }}>下一页</button>
      </div>}
    </>}
    {feedbackId && agentId && !detail.loading && !detail.error && !row && <p role="status">当前智能体下未找到该反馈。</p>}
    {row && <>
      <h3>{rowTitle(row)}</h3>
      <div className="harness-eval-feedback-facts">
        <span>{props.agentName || row.agent_id} / {row.instance_id}</span>
        <span>用户评价 · {ratingLabel(row.rating)}</span>
        <span>用户报告解决情况 · {resolutionLabel(row)}</span>
        <span>用例关联 · {caseStatus(row)}{caseId && ' · ' + caseId}</span>
      </div>
      <div className="harness-eval-actions">
        {props.onReturnToInstance && <button type="button" disabled={busy} onClick={() => openInstance(row)}>打开实例</button>}
        {props.onAssistant && <button type="button" className="harness-primary" disabled={busy}
          onClick={() => background('evaluation/feedback/analysis', () => startAssistant(row, true))}>分析问题</button>}
        <button type="button" aria-controls="evaluation-feedback-case" aria-expanded={organizingCase || !!caseId}
          disabled={!evidenceReady || busy || detail.loading || !!detail.error || !!caseId || checkingReceipt || row.state === 'rejected' || editing}
          onClick={() => setOrganizing(organizingCase ? '' : row.id)}>整理复测用例</button>
      </div>
      {action?.id === row.id && action.error && <p role="alert">{action.error}</p>}
      <div className="harness-eval-feedback-grid">
        <Evidence key={row.id} rpc={rpc} active={active} row={row} turns={evidence && (evidence.turn_evidence ?? [])}>
          {preview.loading ? <LoadingIndicator label="读取反馈证据" block />
            : preview.error || !evidence ? <p role="alert">反馈证据读取失败。{preview.error ?? '读取结果与当前反馈不匹配。'} <button type="button" onClick={preview.reload}>重试</button></p>
            : null}
        </Evidence>
        <section id="evaluation-feedback-case" aria-label="复测用例"
          hidden={evidenceReady && !organizingCase && !caseId && !checkingReceipt && row.state !== 'rejected' && !editing}>
          {checkingReceipt ? detail.loading ? <LoadingIndicator label="核对反馈关联" />
            : <p role="alert">已收到用例写入回执，待核对反馈关联。 <button type="button" onClick={detail.reload}>重新核对</button></p>
            : caseId ? <LinkedCase key={caseId} rpc={rpc} row={row} caseId={caseId} receipt={selectedReceipt}
            onCase={() => props.onCase(caseId, row.id)} onEvaluate={() => props.onEvaluate(caseId, row.id)} />
            : row.state === 'rejected' ? <p>这条反馈已标记为不收录为用例。</p>
            : editing ? <CaseCreationDialog key={row.id} rpc={rpc} inline active={active} agentId={agentId}
              experimentId={'business:' + agentId} sourceFeedback={row.id} caseLink={caseLink} onSaved={result => didSave(row.id, result)}
              onBusy={setEditorBusy} onClose={() => { setEditor(''); detail.reload() }} />
            : organizingCase && evidenceReady ? <>
              <h3>整理复测用例</h3>
              <button type="button" className="harness-primary" disabled={busy || detail.loading || !!detail.error}
                onClick={() => { setCaseLink(undefined); setEditor(row.id) }}>新增用例</button>
              <ExistingCaseChoice key={row.id} rpc={rpc} active={active} feedbackId={row.id} disabled={busy || detail.loading || !!detail.error}
                onChoose={(caseId, kind) => { setCaseLink({ caseId, kind }); setEditor(row.id) }} />
            </> : !preview.loading && !evidenceReady && <p>整理用例需要可核对的轮次证据，可以先分析问题。</p>}
          {(organizingCase || (!preview.loading && !evidenceReady)) && !caseId && !checkingReceipt && row.state !== 'rejected' && <div className="harness-eval-actions">
            {organizingCase && props.onAssistant && evidenceReady && (!editing || caseLink?.kind !== 'evidence') && <button type="button" disabled={busy || detail.loading || !!detail.error}
              onClick={() => background('evaluation/feedback/assist', () => startAssistant(row, false))}>请管理助手提炼</button>}
            {!editing && <button type="button" disabled={busy || detail.loading || !!detail.error} onClick={() => {
              if (window.confirm('将此反馈标记为不收录为用例？之后仍可查看反馈和分析问题。')) background('evaluation/feedback/reject', () => reject(row))
            }}>不收录为用例</button>}
          </div>}
        </section>
      </div>
    </>}
  </section>
}
