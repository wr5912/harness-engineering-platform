import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import type { Receipt } from './client.tsx'
import { InstanceReceiptLink } from './access-protocol.tsx'

const statusLabels = {
  success: '成功', failed: '失败', unknown: '结果未知，请查询回执',
  running: '正在执行，等待回执', queued: '排队中', not_dispatched: '未派发',
}

export function registrationMatchesReceipt(item: Receipt) {
  const observed = item.registration?.observed
  if (item.registration?.status !== 'verified') return false
  if (item.operation === 'delete') return !observed
  if (!observed || item.requested_source_id && observed.source_id !== item.requested_source_id) return false
  if (item.operation === 'reload') {
    const loaded = (item.value as { value?: { asset_status?: typeof observed.asset_status } })?.value?.asset_status?.loaded
    const registered = observed.asset_status?.loaded
    return observed.state === 'running' && observed.asset_status?.status === 'current' && Boolean(loaded && registered
      && loaded.digest === registered.digest && loaded.container_id === registered.container_id && loaded.started_at === registered.started_at)
  }
  return item.operation === 'stop' ? observed.state === 'absent' : observed.state === 'running'
}

function RegistrationResult({ registration, showsSource, stateLabels }: {
  registration: Receipt['registration']; showsSource: boolean; stateLabels: Record<string, string>
}) {
  if (registration?.status === 'checking') return '正在核对…'
  if (registration?.status === 'unknown') return '未知，登记读取未完成'
  if (registration?.status !== 'verified') return '等待操作完成后核对'
  const observed = registration.observed
  if (!observed) return '未找到此实例登记'
  const state = stateLabels[observed.state || 'unknown'] || '状态待核对'
  const source = observed.source_id ? <code>{observed.source_id}</code> : '登记未记录来源'
  return showsSource ? <>{source}；登记状态：{state}</> : <>{state}{observed.source_id && <>；登记来源：{source}</>}</>
}

function RegistrationReadback({ item, stateLabels }: { item: Receipt; stateLabels: Record<string, string> }) {
  const { requested_source_id: source, registration } = item
  const checkedAt = registration?.checked_at ? `（核对于 ${new Date(registration.checked_at).toLocaleString('zh-CN')}）` : ''
  return <div className="instance-muted">
    {source ? <>提交来源：<code>{source}</code>；当前登记来源</> : '当前登记状态'}{checkedAt}：
    <RegistrationResult registration={registration} showsSource={Boolean(source)} stateLabels={stateLabels} />
  </div>
}

function SuccessfulReceipt({ item }: { item: Receipt }) {
  const registration = item.registration
  return <>
    {registration?.status === 'unknown' && <div role="alert">操作回执已成功，但当前实例登记未知。请重新读取登记核对；不会再次执行操作。</div>}
    {registration?.status === 'verified' && !registrationMatchesReceipt(item) && <div role="alert">操作回执已成功，但当前登记与本次操作预期不一致。请重新读取登记核对。</div>}
    {item.operation === 'create' && <InstanceReceiptLink url={item.access_url ?? registration?.observed?.access_url} />}
  </>
}

function ReceiptError({ error, failed }: { error: Receipt['error']; failed: boolean }) {
  const { details } = error ?? {}
  return <>
    {error?.message && <div>{error.message}</div>}
    {details?.stage && <div>失败阶段：{details.stage === 'candidate-assets' ? '来源资产预检' : details.stage}；路径：<code>{details.path}</code></div>}
    {details?.reason && <div>{details.reason}</div>}
    {failed && <div>{details?.next_action || '请查看失败说明并刷新实例状态，处理后重新预览再执行。'}</div>}
  </>
}

type ReceiptLabels = {
  operations: Record<Receipt['operation'], string>
  stateLabels: Record<string, string>
  modelLabel: (model: ModelSelection) => string
}

function ReceiptItem({ item, operations, stateLabels, modelLabel }: ReceiptLabels & { item: Receipt }) {
  const status = item.status ?? (item.ok ? 'success' : 'failed')
  const success = status === 'success'
  const inProgress = status === 'running' || status === 'queued'
  const command = (item.value as { value?: Record<string, unknown> } | null | undefined)?.value
  const port = typeof command?.port === 'number' ? command.port : '尚未确认'
  const runtimeLabel = item.registration?.observed?.business_gateway ? '内部 Runtime ' : ''
  return <div className={success || inProgress ? 'instance-receipt-ok' : 'instance-receipt-bad'}>
    <strong>{item.name}</strong> · {operations[item.operation]} · {statusLabels[status]}
    <ReceiptError error={item.error} failed={status === 'failed'} />
    {item.port && <div className="instance-muted">{runtimeLabel}预览端口：{item.port}；执行回执端口：{port}</div>}
    {item.model_selection && <div className="instance-muted">提交默认模型：{modelLabel(item.model_selection)}；当前实例登记与实际模型调用请分别核对。</div>}
    {(item.requested_source_id || success && item.registration) && <RegistrationReadback item={item} stateLabels={stateLabels} />}
    {success && <SuccessfulReceipt item={item} />}
  </div>
}

export function InstanceReceipts({ items, ...labels }: ReceiptLabels & { items: Receipt[] }) {
  return <div className="instance-receipt-items">{items.map((item, index) =>
    <ReceiptItem key={`${item.operation}-${item.name}-${index}`} item={item} {...labels} />)}</div>
}
