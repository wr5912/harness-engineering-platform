import { useEffect, useRef, useState } from 'react'
import type { BusinessRepositoryId, BusinessRepositoryReceipt, BusinessRepositoryRequest, businessRepositoryInfo } from '@harness-engineering-platform/hep-assets/business-repository'
import { background } from '@harness-engineering-platform/hep-context/background'
import { BUSINESS_REPOSITORY_RPC, CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'

type Rpc = PlatformPageProps['rpc']
type Status = Awaited<ReturnType<typeof businessRepositoryInfo>> & { writable: boolean }
type Preview = BusinessRepositoryReceipt & { token: string; action: 'adopt' | 'clone' }
const fields = [
  { key: 'url', label: '业务 Git 地址', required: true },
  { key: 'baseBranch', label: '远端基线分支', required: true },
  { key: 'personalBranch', label: '个人本地分支（可选）', required: false },
  { key: 'credentialRef', label: '凭据引用（可选）', required: false },
] as const

async function readRepository<T>(rpc: Rpc, action: string, payload: Record<string, unknown>, signal: AbortSignal) {
  const reply = await rpc.call(CHANNEL, BUSINESS_REPOSITORY_RPC + action, payload, signal)
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.value as T
}

function RepositoryPreview({ value }: { value: Preview }) {
  return <dl className="harness-repository-preview" aria-label="业务仓接入预览">
    <dt>接入方式</dt><dd>{value.action === 'clone' ? '克隆到工作区' : '接管已有工作树'}</dd>
    <dt>目标目录</dt><dd><code>{value.path}</code></dd>
    <dt>远端基线</dt><dd><code>{value.baseBranch}</code> <code>{value.baseCommit}</code></dd>
    <dt>本地分支</dt><dd><code>{value.branch}</code> <code>{value.commit}</code></dd>
    <dt>上游</dt><dd><code>{value.upstream}</code></dd>
    {value.credentialRef && <><dt>凭据引用</dt><dd><code>{value.credentialRef}</code></dd></>}
  </dl>
}

function repositoryDraft(status: Status): BusinessRepositoryRequest {
  return { url: status.url, baseBranch: status.baseBranch, credentialRef: status.credentialRef,
    personalBranch: status.branch === status.baseBranch ? '' : status.branch }
}

function RepositoryAttachment({ rpc, id, action, status, onSaved }: {
  rpc: Rpc; id: BusinessRepositoryId; action: string; status: Status; onSaved(value: BusinessRepositoryReceipt): void
}) {
  const [draft, setDraft] = useState(() => repositoryDraft(status))
  const [plan, setPlan] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const operation = useRef<AbortController | null>(null)
  useEffect(() => () => operation.current?.abort(), [])

  async function confirm(token?: string) {
    if (operation.current) return
    const active = new AbortController()
    operation.current = active
    setBusy(true); setError(''); setPlan(undefined)
    try {
      if (token) {
        const saved = await readRepository<BusinessRepositoryReceipt>(rpc, 'apply', { token }, active.signal)
        if (!active.signal.aborted) onSaved(saved)
      } else {
        const next = await readRepository<Preview>(rpc, 'preview', { ...draft, repositoryId: id }, active.signal)
        if (!active.signal.aborted) setPlan(next)
      }
    } catch (failure) {
      if (!active.signal.aborted) setError(failure instanceof Error ? failure.message : '业务仓接入失败')
    } finally {
      operation.current = null
      if (!active.signal.aborted) setBusy(false)
    }
  }

  return <details><summary>{action}</summary>
    <form onSubmit={event => { event.preventDefault(); background('预览业务仓接入', () => confirm()) }}>
      {fields.map(({ key, label, required }) => <label key={key}>{label}<input type="text" value={draft[key] ?? ''}
        required={required} disabled={busy} autoComplete="off" spellCheck={false}
        onChange={event => { setDraft({ ...draft, [key]: event.target.value }); setPlan(undefined); setError('') }} /></label>)}
      <div className="harness-repository-actions">
        <button type="submit" disabled={busy}>预览接入</button>
        {plan && <button type="button" className="harness-primary" disabled={busy}
          onClick={() => background('确认业务仓接入', () => confirm(plan.token))}>确认接入</button>}
      </div>
      {busy && <p role="status">正在核对业务仓，请稍候。</p>}
      {error && <p role="alert">{error}</p>}
      {plan && <RepositoryPreview value={plan}/>}
    </form>
  </details>
}

function RepositorySettingsCard({ rpc, id, title, action }: { rpc: Rpc; id: BusinessRepositoryId; title: string; action: string }) {
  const [status, setStatus] = useState<Status>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    const active = new AbortController()
    setError(''); setSaved(false)
    background('读取业务仓设置', async () => {
      try {
        const value = await readRepository<Status>(rpc, 'status', { repositoryId: id }, active.signal)
        if (!active.signal.aborted) setStatus(value)
      } catch (failure) { if (!active.signal.aborted) setError(failure instanceof Error ? failure.message : '业务仓状态暂不可用') }
    })
    return () => active.abort()
  }, [rpc, id, attempt])
  const attached = (value: BusinessRepositoryReceipt) => {
    setSaved(true)
    setStatus({ ...value, configured: true, writable: true, credentialRef: value.credentialRef ?? '' })
  }
  const registration = status?.configured ? status.commit ? '已登记' : '已登记，尚未检出' : '待接入'
  return <section className="harness-repository-settings" aria-label={title}>
    <h3>{title}</h3>
    {!status && !error && <p role="status">正在读取业务仓设置…</p>}
    {error && <div><p role="alert">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>重新读取</button></div>}
    {status && <p>{registration}{status.branch && <> · <code>{status.branch}</code></>}
      {status.commit && <> · <code>{status.commit}</code></>}</p>}
    {saved && <p role="status">已接入并登记业务仓。</p>}
    {status && !status.writable && <p>主管理员可接入业务仓。</p>}
    {status?.writable && !error && <RepositoryAttachment key={attempt} rpc={rpc} id={id} action={action} status={status} onSaved={attached}/>}
  </section>
}

export function BusinessRepositorySettingsRow({ rpc }: Pick<PlatformPageProps, 'rpc'>) {
  return <>
    <style>{`
      .harness-repository-settings{display:grid;gap:12px;color:var(--hep-text);font-size:14px}
      .harness-repository-settings h3,.harness-repository-settings p{margin:0;overflow-wrap:anywhere}
      .harness-repository-settings h3{font-size:16px;font-weight:600}
      .harness-repository-settings p,.harness-repository-preview dt{color:var(--hep-muted)}
      .harness-repository-settings [role=alert]{color:var(--hep-danger)}
      .harness-repository-settings summary{cursor:pointer;color:var(--hep-link)}
      .harness-repository-settings form{display:grid;gap:16px;margin-top:12px}
      .harness-repository-settings label{display:grid;gap:8px}
      .harness-repository-settings input{min-width:0;min-height:40px;padding:8px 10px;border:1px solid var(--hep-border);border-radius:var(--hep-control-radius);background:var(--hep-surface);color:var(--hep-text);font:inherit}
      .harness-repository-actions{display:flex;flex-wrap:wrap;gap:8px}
      .harness-repository-settings button{min-height:36px;padding:7px 12px}
      .harness-repository-preview{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 12px;margin:0}
      .harness-repository-preview dd{margin:0;overflow-wrap:anywhere}
      .harness-repository-settings :is(summary,input,button):focus-visible{outline:2px solid var(--hep-focus);outline-offset:2px}
      @media(pointer:coarse){.harness-repository-settings :is(input,button){min-height:44px}}
    `}</style>
    <RepositorySettingsCard rpc={rpc} id="business-agents" title="业务智能体仓库" action="接入业务仓"/>
    <RepositorySettingsCard rpc={rpc} id="dsh-business-plugins" title="业务插件源码仓库" action="接入业务插件仓"/>
  </>
}
