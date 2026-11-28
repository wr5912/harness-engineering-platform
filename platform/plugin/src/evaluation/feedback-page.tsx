import { useEffect, useState, type ReactNode } from 'react'
import { background } from '../background.ts'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { CHANNEL, type PlatformPageProps } from '../protocol.ts'
import { withUiRequestTimeout } from '../ui-request.ts'
import type { FeedbackCaseLink, FeedbackRecord } from '../../../store/feedback.mts'
import type { FeedbackTraceSnapshot, FeedbackTurn } from '../business-control/native-feedback.ts'
import { CaseCreationDialog, type CreatedCaseDocument } from './cases-editor.tsx'

type FeedbackRow = Omit<FeedbackRecord, 'turn_evidence'> & { evidence_available: boolean }
type FeedbackPreview = { feedback_id: string; candidate: { agent_id: string; instance_id: string; turn_evidence?: FeedbackTurn[] } }
type FeedbackList = { items: FeedbackRow[]; next?: string; instances?: string[] }
type Filter = { instance: string; rating: string; state: string }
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
  onReturnToInstance?(name: string): void
  onBusy?(busy: boolean): void
  onAssistant?(task: string, context: Record<string, unknown>): Promise<void>
}
const states: Record<FeedbackRecord['state'], string> = {
  received: '待处理', 'pending-review': '待确认', accepted: '已纳入用例', rejected: '暂不采用', retryable: '待重试',
}
const resolutions: Record<NonNullable<FeedbackRecord['user_resolution']>, string> = {
  resolved: '已确认解决', unresolved: '尚未解决', unverified: '还没验证',
}
const defaults: Filter = { instance: '', rating: '', state: '' }
const ratingLabel = (rating: FeedbackRecord['rating']) => rating === 'positive' ? '点赞' : '点踩'
const rowTitle = (row: FeedbackRow) => row.note?.trim().split(/\r?\n/, 1)[0] || (ratingLabel(row.rating) + '反馈')
const rowState = (row: FeedbackRow) => row.case_link_kind === 'evidence' ? '证据已关联'
  : !row.evidence_available && ['received', 'pending-review'].includes(row.state) ? '待补充' : states[row.state]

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
    <label>处理进度<select aria-label="筛选处理进度" value={filter.state} onChange={event => onChange({ ...filter, state: event.target.value })}>
      <option value="">全部进度</option>{Object.entries(states).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      <option value="missing">待补充</option>
    </select></label>
  </div>
}

function FeedbackTable({ rows, onOpen }: { rows: FeedbackRow[]; onOpen(id: string): void }) {
  return <div className="harness-table-scroll" role="region" aria-label="评测反馈列表，可横向滚动" tabIndex={0}>
    <table className="harness-eval-run-table harness-eval-feedback-table" aria-label="评测反馈列表">
      <thead><tr><th>反馈摘要</th><th>用户评价</th><th>处理进度</th><th>更新时间</th><th>操作</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td data-label="反馈摘要"><strong>{rowTitle(row)}</strong><small className="harness-eval-muted">{row.instance_id}</small></td>
        <td data-label="用户评价">{ratingLabel(row.rating)}{row.user_resolution && <small>用户报告{resolutions[row.user_resolution]}</small>}</td>
        <td data-label="处理进度"><span className="harness-eval-badge">{rowState(row)}</span></td>
        <td data-label="更新时间"><time dateTime={row.updated_at}>{new Date(row.updated_at).toLocaleString('zh-CN')}</time></td>
        <td data-label="操作"><button type="button" onClick={() => onOpen(row.id)} aria-label={'查看反馈 ' + rowTitle(row)}>查看反馈</button></td>
      </tr>)}</tbody>
    </table>
  </div>
}

type TraceReceipt = { feedback_id: string; status: 'unavailable' }
  | { feedback_id: string; status: 'archived'; trace_sha256: string; trace: FeedbackTraceSnapshot }

function Evidence({ rpc, active, row, turns }: PlatformPageProps & { active: boolean; row: FeedbackRow; turns: FeedbackTurn[] }) {
  const [traceOpen, setTraceOpen] = useState(false)
  const trace = useFeedbackData<TraceReceipt>(rpc, 'feedback/selected-trace', traceOpen ? { feedback_id: row.id } : undefined, active)
  const receipt = trace.data?.feedback_id === row.id ? trace.data : undefined
  return <section aria-label="原始交互与证据" className="harness-eval-feedback-evidence">
    <h3>原始交互与证据</h3>
    {turns.length > 0 && <small>提交时保存的脱敏轮次与工具摘要</small>}
    {row.note && <><h4>用户反馈</h4><p>{row.note}</p></>}
    {row.user_resolution && <p>用户报告{resolutions[row.user_resolution]}。平台待核验。</p>}
    {turns.length ? <ol className="harness-eval-turns">{turns.map((turn, index) => <li key={turn.id}>
      <h4>选中第 {index + 1} 轮</h4>
      <h5>用户输入</h5>{turn.inputs.map(message => <p key={message.id}>{message.text}{message.excerpt && <small>（摘录）</small>}</p>)}
      <h5>原回复</h5>{turn.replies.map(message => <p key={message.id}>{message.text}{message.excerpt && <small>（摘录）</small>}
        {message.id === row.message_id && <small>（被评回复）</small>}</p>)}
      {!!turn.tools.length && <details><summary>工具回执</summary><ul>
        {turn.tools.map(tool => <li key={tool.id}>{tool.name} · {tool.failed ? '执行失败' : tool.result_sha256 ? '已收到结果摘要' : '缺少执行结果'}</li>)}
      </ul></details>}
    </li>)}</ol> : <p>缺少所选轮次证据，整理用例前请核对来源。</p>}
    {turns.length > 0 && <>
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
        <dt>运行代次</dt><dd>{row.runtime_generation}</dd><dt>会话</dt><dd>{row.session_id}</dd>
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
  const [expanded, setExpanded] = useState(false)
  const [caseId, setCaseId] = useState('')
  const options = useFeedbackData<{ cases: { id: string; title: string }[] }>(rpc, 'feedback/case-options',
    { feedback_id: feedbackId }, active && expanded)
  const cases = options.data?.cases ?? []
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>使用已有用例</summary>
    {options.loading && <LoadingIndicator label="读取已有用例" />}
    {options.error && <p role="alert">{options.error} <button type="button" onClick={options.reload}>重试</button></p>}
    {!options.loading && !options.error && !cases.length && <p>当前智能体暂无可关联用例。</p>}
    {!!cases.length && <>
      <label className="harness-eval-field">已有用例<select disabled={disabled} value={caseId} onChange={event => setCaseId(event.target.value)}>
        <option value="">选择用例</option>
        {cases.map(item => <option key={item.id} value={item.id}>{item.id} · {item.title}</option>)}
      </select></label>
      <div className="harness-eval-actions"><button type="button" disabled={!caseId || disabled} onClick={() => onChoose(caseId, 'amended')}>补充已有用例</button>
        <button type="button" disabled={!caseId || disabled} onClick={() => onChoose(caseId, 'evidence')}>仅关联证据</button></div>
    </>}
  </details>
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
  const [editor, setEditor] = useState('')
  const [caseLink, setCaseLink] = useState<{ caseId: string; kind: FeedbackCaseLink }>()
  const [editorBusy, setEditorBusy] = useState(false)
  const [receipt, setReceipt] = useState<CaseReceipt>()
  const [action, setAction] = useState<{ id: string; busy?: boolean; error?: string }>()
  const [pagination, setPagination] = useState<{ key: string; history: string[] }>()
  const filter = scope.agentId === agentId && scope.instanceName === instanceName ? scope.filter : { ...defaults, instance: instanceName }
  const setFilter = (next: Filter) => setScope({ agentId, instanceName, filter: next })
  const key = JSON.stringify([agentId, filter])
  const history = pagination?.key === key ? pagination.history : []
  const list = useFeedbackData<FeedbackList>(rpc, 'feedback/list', agentId && !feedbackId ? {
    agent_id: agentId, instance_id: filter.instance || undefined, rating: filter.rating || undefined,
    state: filter.state || undefined, limit: 25, after: history.at(-1), include_instances: true,
  } : undefined, active)
  const detail = useFeedbackData<FeedbackList>(rpc, 'feedback/list',
    agentId && feedbackId ? { agent_id: agentId, feedback_id: feedbackId } : undefined, active)
  const records = feedbackId ? detail : list
  const rows = list.data?.items ?? []
  const row = detail.data?.items.find(item => item.id === feedbackId && item.agent_id === agentId)
  const preview = useFeedbackData<FeedbackPreview>(rpc, 'feedback/candidate-preview', row ? { feedback_id: row.id } : undefined, active)
  const evidence = preview.data && preview.data.feedback_id === row?.id && preview.data.candidate.agent_id === agentId
    && preview.data.candidate.instance_id === row.instance_id ? preview.data.candidate : undefined
  const evidenceReady = !!row?.evidence_available && !!evidence?.turn_evidence?.length && !preview.loading && !preview.error
  const selectedReceipt = receipt?.feedbackId === row?.id ? receipt : undefined
  const caseId = row?.applied_case_id ?? selectedReceipt?.caseId
  const editing = !!row && editor === row.id && !caseId
  const busy = action?.id === row?.id && !!action?.busy || editing && editorBusy
  useEffect(() => { props.onBusy?.(busy); return () => props.onBusy?.(false) }, [busy, props.onBusy])

  function navigate(id: string) {
    if (busy) return
    setAction(undefined)
    onFeedback(id, filter.instance)
  }

  async function reject(selected: FeedbackRow) {
    setAction({ id: selected.id, busy: true })
    try {
      await feedbackCall(rpc, 'feedback/reject', { feedback_id: selected.id }, '保存反馈处理结果')
      setEditor('')
      detail.reload()
      setAction(undefined)
    } catch (cause) {
      setAction({ id: selected.id, error: (cause as Error).message })
    }
  }

  function didSave(id: string, result: CreatedCaseDocument) {
    setReceipt({ feedbackId: id, caseId: result.case.id, recovered: result.recovered === true, kind: result.case_link_kind })
  }

  return <section hidden={!active} role="tabpanel" id="evaluation-panel-feedback" aria-labelledby="evaluation-tab-feedback"
    className="harness-card harness-eval-feedback">
    <div className="harness-eval-section-heading"><h2>{feedbackId ? '反馈详情' : '评测反馈'}</h2>
      <div className="harness-eval-actions">
        {feedbackId ? <button type="button" disabled={busy} onClick={() => navigate('')}>返回反馈列表</button>
          : instanceName && props.onReturnToInstance && <button type="button" onClick={() => props.onReturnToInstance?.(instanceName)}>返回实例详情</button>}
        {!feedbackId && agentId && <button type="button" disabled={list.loading} onClick={() => {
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
        setPagination(undefined)
        setScope({ agentId, instanceName: next.instance, filter: next })
        if (next.instance !== filter.instance) onFeedback('', next.instance)
      }} />
      {!!rows.length && <FeedbackTable rows={rows} onOpen={navigate} />}
      {!list.error && !list.loading && !rows.length && (filter.instance || filter.rating || filter.state
        ? <div className="harness-eval-empty">当前筛选无反馈
          <button type="button" onClick={() => { setPagination(undefined); setFilter(defaults); onFeedback('', '') }}>清除筛选</button></div>
        : <p className="harness-eval-empty">暂无评测反馈。可在开启评测反馈模式的开发实例中通过回复的赞踩提交。</p>)}
      {(history.length > 0 || list.data?.next) && <div className="harness-eval-actions" aria-label="反馈列表分页">
        <button type="button" disabled={list.loading || !history.length}
          onClick={() => setPagination({ key, history: history.slice(0, -1) })}>上一页</button>
        <button type="button" disabled={list.loading || !list.data?.next} onClick={() => {
          if (list.data?.next) setPagination({ key, history: [...history, list.data.next] })
        }}>下一页</button>
      </div>}
    </>}
    {feedbackId && agentId && !detail.loading && !detail.error && !row && <p role="status">当前智能体下未找到该反馈。</p>}
    {row && <>
      <h3>{rowTitle(row)}</h3>
      <div className="harness-eval-feedback-facts">
        <span>{props.agentName} / {row.instance_id}</span><span>{ratingLabel(row.rating)}</span>
        <span>原生评分已保存</span><span>平台已接收</span><span>{caseId ? '已关联用例' : rowState(row)}</span>
      </div>
      {action?.id === row.id && action.error && <p role="alert">{action.error}</p>}
      <div className="harness-eval-feedback-grid">
        {preview.loading ? <LoadingIndicator label="读取反馈证据" block />
          : preview.error || !evidence ? <p role="alert">反馈证据读取失败。{preview.error ?? '读取结果与当前反馈不匹配。'} <button type="button" onClick={preview.reload}>重试</button></p>
          : <Evidence key={row.id} rpc={rpc} active={active} row={row} turns={evidence.turn_evidence ?? []} />}
        <section aria-label="预期草稿与用例">
          {caseId ? <LinkedCase key={caseId} rpc={rpc} row={row} caseId={caseId} receipt={selectedReceipt}
            onCase={() => props.onCase(caseId, row.id)} onEvaluate={() => props.onEvaluate(caseId, row.id)} />
            : row.state === 'rejected' ? <p>这条反馈已标记为暂不采用。</p>
            : editing ? <CaseCreationDialog key={row.id} rpc={rpc} inline active={active} agentId={agentId}
              experimentId={'business:' + agentId} sourceFeedback={row.id} caseLink={caseLink} onSaved={result => didSave(row.id, result)}
              onBusy={setEditorBusy} onClose={() => { setEditor(''); detail.reload() }} />
            : <>
              <h3>预期草稿</h3>
              {!preview.loading && !evidenceReady && <p>需要可核对的轮次证据。</p>}
              <button type="button" className="harness-primary" disabled={!evidenceReady || busy || detail.loading || !!detail.error}
                onClick={() => { setCaseLink(undefined); setEditor(row.id) }}>整理用例</button>
              {evidenceReady && <ExistingCaseChoice key={row.id} rpc={rpc} active={active} feedbackId={row.id} disabled={busy || !!detail.error}
                onChoose={(caseId, kind) => { setCaseLink({ caseId, kind }); setEditor(row.id) }} />}
            </>}
          {!caseId && row.state !== 'rejected' && <div className="harness-eval-actions">
            {props.onAssistant && evidenceReady && <button type="button" disabled={busy}
              onClick={() => background('evaluation/feedback/assist', () => props.onAssistant!(
                '用 evaluation-review 技能把这条反馈提炼成可复测的验收用例，保存草稿供我核对。',
                {
                  page: 'evaluation', tab: 'feedback', skill: 'evaluation-review', agent_id: row.agent_id, feedback_id: row.id,
                  instance_name: row.instance_id, source_session_id: row.session_id,
                  source_message_id: row.message_id, selected_turn_ids: row.selected_turn_ids,
                }))}>请管理助手提炼</button>}
            {['received', 'pending-review'].includes(row.state) && <button type="button" disabled={busy || !!detail.error}
              onClick={() => background('evaluation/feedback/reject', () => reject(row))}>{busy ? '正在保存' : '暂不采用'}</button>}
          </div>}
        </section>
      </div>
    </>}
  </section>
}
