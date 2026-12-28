import { useEffect, useRef, useState } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { CHANNEL, PLATFORM_UPDATE_RPC, type PlatformPageProps, type PlatformUpdateOptions,
  type PlatformUpdateStatus } from '@harness-engineering-platform/hep-context/platform-rpc'

type Rpc = PlatformPageProps['rpc']
const storageKey = 'harness-platform:software-update'
const phases: Record<string, string> = {
  'preflight-passed': '预检通过', 'preflight-failed': '预检失败', conflict: '更新文件存在冲突', deferred: '存在在途任务，暂缓更新',
  queued: '更新已排队', 'preparing-activation': '正在暂存升级制品', 'checking-activation': '正在复核目标', stopping: '正在停止平台',
  switching: '正在切换平台文件', starting: '正在启动平台', verifying: '正在核对运行状态', finalizing: '正在完成事务',
  applied: '平台更新已生效', recovering: '正在恢复旧版本', 'rolled-back': '原版本已恢复',
  'recovery-required': '需要恢复原版本', 'activation-failed': '平台更新失败',
}
const running = new Set(['queued', 'preparing-activation', 'checking-activation', 'stopping', 'switching', 'starting', 'verifying', 'finalizing', 'recovering'])
const retryable = new Set(['preflight-passed', 'preflight-failed', 'deferred', 'conflict', 'rolled-back', 'activation-failed'])

async function request<T>(rpc: Rpc, action: string, payload: Record<string, unknown>, signal: AbortSignal) {
  const result = await rpc.call(CHANNEL, PLATFORM_UPDATE_RPC + action, payload, signal)
  if (!result.ok) throw new Error(result.error.message)
  return result.value as T
}

function savedTransaction() {
  try { return sessionStorage.getItem(storageKey) ?? '' } catch { return '' }
}

async function uploadZip(options: PlatformUpdateOptions, file: File, id: string | undefined, signal: AbortSignal) {
  const url = new URL(options.uploadPath, window.location.origin)
  if (url.origin !== window.location.origin) throw new Error('平台更新上传入口无效')
  if (id) url.searchParams.set('id', id)
  const result = await fetch(url, { method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers: { 'content-type': 'application/zip' }, body: file, signal })
  const reply = await result.json().catch(() => null)
  if (!result.ok || !reply?.id) throw new Error(reply?.error || '升级 ZIP 上传失败')
  return reply as PlatformUpdateStatus
}

function useUpdateTransaction(rpc: Rpc) {
  const [id, setId] = useState(savedTransaction)
  const [observe, setObserve] = useState(Boolean(id))
  const [result, setResult] = useState<PlatformUpdateStatus>()
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const action = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => action.current?.abort(), [])
  useEffect(() => {
    if (!id || !observe || busy) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await request<PlatformUpdateStatus>(rpc, 'status', { id }, controller.signal)
        if (controller.signal.aborted) return
        setResult(next); setProblem('')
        if (running.has(next.status)) timer = setTimeout(read, 1800)
        else setObserve(false)
      } catch {
        if (controller.signal.aborted) return
        setProblem('暂时无法读取原事务，正在重试')
        timer = setTimeout(read, 3500)
      }
    }
    const read = () => { background('查询平台更新状态', poll) }
    read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [rpc, id, observe, busy])

  function submit(run: (signal: AbortSignal) => Promise<PlatformUpdateStatus>, monitor = false) {
    if (action.current) return
    const controller = new AbortController()
    action.current = controller
    setBusy(true); setProblem(''); setObserve(false)
    background('办理平台更新', async () => {
      try {
        const next = await run(controller.signal)
        if (controller.signal.aborted) return
        try { sessionStorage.setItem(storageKey, next.id) } catch { /* 状态仍保留在当前页面。 */ }
        setId(next.id); setResult(next); setObserve(running.has(next.status))
      } catch (error) {
        if (controller.signal.aborted) return
        setProblem(error instanceof Error ? error.message : '平台更新操作失败')
        if (monitor) setObserve(true)
      } finally { action.current = undefined; if (!controller.signal.aborted) setBusy(false) }
    })
  }
  function reset() {
    try { sessionStorage.removeItem(storageKey) } catch { /* 当前页面可以开始新预检。 */ }
    setId(''); setResult(undefined); setObserve(false); setProblem('')
  }
  return { id, result, problem, busy, submit, reset, refresh: () => setObserve(true) }
}

function UpdateImpact({ result }: { result: PlatformUpdateStatus }) {
  return <>
    <p role="status">{phases[result.status] ?? '正在读取事务'}{result.message && <> · {result.message}</>}</p>
    <dl className="hep-software-update-details" aria-label="平台更新影响">
      <dt>事务编号</dt><dd><code>{result.id}</code></dd>
      <dt>升级前提交</dt><dd><code>{result.from}</code></dd>
      <dt>目标提交</dt><dd><code>{result.to}</code> · {result.arch}</dd>
      <dt>制品清单 SHA-256</dt><dd><code>{result.digest}</code></dd>
      <dt>文件变更</dt><dd>程序及平台插件 {result.programChanges} 项，管理资产 {result.managerChanges} 项</dd>
      <dt>管理 HOME 覆盖</dt><dd>保留 {result.managerLocalOverrides} 项本地改动</dd>
    </dl>
    {result.conflicts.length > 0 && <details><summary>查看程序文件冲突</summary><ul>{result.conflicts.map(file => <li key={file}>{file}</li>)}</ul></details>}
    {result.busy > 0 && <p>等待 {result.busy} 项在途任务完成。</p>}
  </>
}

function UpdateControls({ rpc, options }: { rpc: Rpc; options: PlatformUpdateOptions }) {
  const { id, result, problem, busy, submit, reset, refresh } = useUpdateTransaction(rpc)
  const [file, setFile] = useState<File>()
  const [versions, setVersions] = useState<PlatformUpdateOptions['releases']>()
  const [target, setTarget] = useState('')
  const [catalogIssue, setCatalogIssue] = useState('')
  useEffect(() => {
    if (!options.releases) return
    const active = new AbortController()
    background('读取可更新版本', async () => {
      try {
        const available = await request<NonNullable<PlatformUpdateOptions['releases']>>(rpc, 'versions', {}, active.signal)
        if (!active.signal.aborted) setVersions(available)
      } catch (error) {
        if (!active.signal.aborted) setCatalogIssue(error instanceof Error ? error.message : '无法读取版本目录')
      }
    })
    return () => active.abort()
  }, [rpc, options])
  const retryId = result && retryable.has(result.status) ? result.id : undefined
  const update = (name: string, allow: boolean) => submit(signal => request(rpc, name, { id, ...(allow && { confirm: true }) }, signal), allow)
  const checkOnline = () => submit(signal => request(rpc, 'prepare-online', {
    ...(retryId && { id: retryId }), ...(target && { target }),
  }, signal))
  return <>
    {!options.offline && <p>部署主机尚未登记平台更新信任配置。</p>}
    {options.offline && <form onSubmit={event => { event.preventDefault(); if (file) submit(signal => uploadZip(options, file, retryId, signal)) }}>
      {options.releases && <label>兼容的在线版本 <select value={target} onChange={event => setTarget(event.target.value)} disabled={busy}>
        <option value="">{versions?.length === 0 ? '当前版本没有匹配的更新' : '选择目标版本'}</option>
        {versions?.map(item => <option key={item.to} value={item.to}>{item.version} · {item.arch} · {item.to.slice(0, 12)}</option>)}
      </select></label>}
      {catalogIssue && <p role="alert">{catalogIssue}</p>}
      <label>离线更新 ZIP <input type="file" accept=".zip,application/zip" disabled={busy} onChange={event => setFile(event.target.files?.[0])}/></label>
      <div className="hep-software-update-actions">
        {options.online && <button type="button" disabled={busy || Boolean(options.releases && !target)} onClick={checkOnline}>检查更新</button>}
        <button type="submit" disabled={busy || !file}>导入离线包并预检</button>
      </div>
    </form>}
    {busy && <p role="status">正在办理平台更新请求，请稍候。</p>}
    {problem && <p role="alert">{problem}</p>}
    {result && <UpdateImpact result={result}/>}
    {result?.canApply && <p>确认后将重启管理平台并检查恢复状态。业务源码和业务实例沿用当前版本。</p>}
    <div className="hep-software-update-actions">
      {result?.canApply && <button type="button" className="harness-primary" disabled={busy} onClick={() => update('apply', true)}>确认更新并重启平台</button>}
      {result?.canRecheck && <button type="button" disabled={busy} onClick={() => update('recheck', false)}>重新预检原事务</button>}
      {(result?.status === 'recovery-required' || result && running.has(result.status) && result.status !== 'recovering') &&
        <button type="button" disabled={busy} onClick={() => update('recover', true)}>确认恢复原版本</button>}
      {id && <button type="button" disabled={busy} onClick={refresh}>查询原事务</button>}
      {retryId && <button type="button" disabled={busy} onClick={reset}>检查其他制品</button>}
    </div>
  </>
}

export function PlatformUpdateSettingsRow({ rpc }: Pick<PlatformPageProps, 'rpc'>) {
  const [options, setOptions] = useState<PlatformUpdateOptions>()
  const [problem, setProblem] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    background('读取平台更新设置', async () => {
      try {
        const reply = await rpc.call(CHANNEL, PLATFORM_UPDATE_RPC + 'options', {}, controller.signal)
        if (controller.signal.aborted) return
        if (reply.ok) setOptions(reply.value as PlatformUpdateOptions)
        else if (reply.error.code !== 'forbidden') setProblem(reply.error.message)
      } catch {
        if (!controller.signal.aborted) setProblem('平台更新设置暂不可用')
      }
    })
    return () => controller.abort()
  }, [rpc])
  if (!options && !problem) return null
  return <section className="hep-software-update" aria-label="平台更新">
    <style>{`.hep-software-update{display:grid;gap:12px;color:var(--hep-text);font-size:14px}
      .hep-software-update h3,.hep-software-update p{margin:0;overflow-wrap:anywhere}
      .hep-software-update h3{font-size:16px}.hep-software-update [role=alert]{color:var(--hep-danger)}
      .hep-software-update form,.hep-software-update label{display:grid;gap:8px}
      .hep-software-update input{min-width:0;color:var(--hep-text)}
      .hep-software-update-actions{display:flex;gap:8px;flex-wrap:wrap}.hep-software-update button{min-height:36px;padding:7px 12px}
      .hep-software-update-details{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 12px;margin:0}
      .hep-software-update-details dt{color:var(--hep-muted)}.hep-software-update-details dd{margin:0;overflow-wrap:anywhere}
      .hep-software-update :is(input,button):focus-visible{outline:2px solid var(--hep-focus);outline-offset:2px}
      @media(pointer:coarse){.hep-software-update :is(input,button){min-height:44px}}`}</style>
    <h3>平台更新</h3>{problem && <p role="alert">{problem}</p>}
    {options && <UpdateControls rpc={rpc} options={options}/>}
  </section>
}
