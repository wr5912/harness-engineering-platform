import { useEffect, useRef, useState } from 'react'
import { CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { PlatformUpdates } from '@harness-engineering-platform/hep-web/realtime'
import { useQueuedRefresh } from '../realtime/refresh.ts'
import { DeploymentDialog } from './client.tsx'
import { background } from '@harness-engineering-platform/hep-context/background'

type ExportJob = { id: string; agent_id: string; experiment_id: string; state: string; created_at: string; updated_at: string;
  progress?: string | { message?: string }; error?: string; download?: string; filename?: string; size?: number }
const working = (job: ExportJob) => job.state === 'running' || job.state === 'submitting'
const labels: Record<string, string> = { running: '正在生成安装包', completed: '安装包已生成', failed: '安装包生成失败', cancelled: '导出已取消', interrupted: '导出已中断' }

export function deploymentDownload(job: Pick<ExportJob, 'id' | 'state' | 'download'>, base: string) {
  if (job.state !== 'completed') return undefined
  try {
    const target = new URL(job.download || `api/harness-platform/agent-deployments/download?job_id=${encodeURIComponent(job.id)}`, base)
    return target.origin === new URL(base).origin ? target.href : undefined
  } catch { return undefined }
}

export function DeploymentNotifications({ rpc, updates, agentName = id => id }: PlatformPageProps & { updates?: PlatformUpdates; agentName?(id: string): string }) {
  const [jobs, setJobs] = useState<ExportJob[]>([]), [open, setOpen] = useState(false), [error, setError] = useState('')
  const [selected, setSelected] = useState<ExportJob | null>(null), [seen, setSeen] = useState<string[]>([])
  const workspace = useRef(''), element = useRef<HTMLDivElement>(null), toggle = useRef<HTMLButtonElement>(null)
  const refresh = useQueuedRefresh(true, async () => {
    try {
      const result = await rpc.call(CHANNEL, 'agents/deployment/list', {})
      if (!result.ok) throw new Error(result.error.message)
      const value = result.value as { workspace_id: string; jobs: ExportJob[] }
      if (!value.workspace_id || !Array.isArray(value.jobs)) throw new Error('导出任务列表格式无效')
      if (workspace.current !== value.workspace_id) {
        workspace.current = value.workspace_id
        try {
          const saved = JSON.parse(localStorage.getItem(`harness-export-notifications:${value.workspace_id}`) || '[]')
          setSeen(Array.isArray(saved) ? saved.filter(item => typeof item === 'string') : [])
        } catch { setSeen([]) }
      }
      setJobs(value.jobs); setError('')
    } catch (error) { setError((error as Error).message) }
  })
  const readAll = () => {
    const ids = jobs.filter(job => !working(job)).map(job => `${job.id}:${job.state}`)
    setSeen(ids)
    try { localStorage.setItem(`harness-export-notifications:${workspace.current}`, JSON.stringify(ids)) } catch {   }
  }
  useEffect(() => { background('deployment/notifications/refresh', refresh) }, [])
  useEffect(() => updates?.subscribe(() => {
    if (updates.getSnapshot().domains.some(domain => domain === 'agents' || domain === 'catalog')) background('deployment/notifications/refresh', refresh)
  }), [updates, refresh])
  const running = jobs.some(working)
  useEffect(() => {
    const focus = () => { background('deployment/notifications/refresh', refresh) }
    window.addEventListener('focus', focus)
    const timer = running || open ? window.setInterval(focus, 2500) : undefined
    return () => { if (timer !== undefined) window.clearInterval(timer); window.removeEventListener('focus', focus) }
  }, [running, open, refresh])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!element.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); toggle.current?.focus() } }
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [open])
  const unread = jobs.filter(job => !working(job) && !seen.includes(`${job.id}:${job.state}`)).length
  return <div className="hep-export-notifications" ref={element}>
    <style>{notificationStyle}</style>
    <button ref={toggle} type="button" className="hep-notification-toggle" aria-label={`通知${unread ? `，${unread} 条未读` : ''}`} title="通知" aria-expanded={open} aria-controls="hep-export-notifications" onClick={() => { if (!open) { readAll(); background('deployment/notifications/refresh', refresh) } setOpen(!open) }}>
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
      {unread > 0 ? <span className="hep-notification-count">{unread > 99 ? '99+' : unread}</span> : running ? <span className="hep-notification-dot" aria-label="有导出任务正在执行"/> : null}
    </button>
    {open && <section className="hep-notification-panel" id="hep-export-notifications" aria-label="导出通知">
      <header><h2>通知</h2><button type="button" onClick={readAll}>全部标为已读</button><button type="button" aria-label="关闭通知" onClick={() => { setOpen(false); toggle.current?.focus() }}>×</button></header>
      {error && <p role="alert">通知暂时不可读：{error} <button type="button" onClick={() => { background('deployment/notifications/refresh', refresh) }}>重新读取</button></p>}
      {!jobs.length && !error && <p>暂无导出任务。</p>}
      <ul>{jobs.map(job => {
        const download = deploymentDownload(job, document.baseURI)
        return <li key={job.id}>
          <div className="hep-notification-title"><strong>{agentName(job.agent_id)}</strong><span>{labels[job.state] || '状态待核对'}</span></div>
          <time dateTime={job.updated_at}>{new Date(job.updated_at || job.created_at).toLocaleString('zh-CN')}</time>
          {working(job) && <p role="status">{typeof job.progress === 'string' ? job.progress : job.progress?.message || '正在准备资产和运行资源。'}</p>}
          {job.error && <p>{job.error}</p>}
          {download && <><a href={download} className="agent-primary" download>下载安装包</a><p className="hep-notification-download">{job.filename || '独立运行包'}{job.size ? ` · ${(job.size / 1024 / 1024).toFixed(1)} MB` : ''}</p><details><summary>下载地址</summary><a href={download}>{download}</a></details></>}
          <button type="button" onClick={() => { setSelected(job); setOpen(false) }}>{working(job) ? '查看进度' : '查看导出详情'}</button>
        </li>
      })}</ul>
    </section>}
    {selected && <DeploymentDialog rpc={rpc} active target={{ agent_id: selected.agent_id, experiment_id: selected.experiment_id, label: agentName(selected.agent_id) }} jobId={selected.id} onClose={() => { setSelected(null); background('deployment/notifications/refresh', refresh) }}/>}
  </div>
}

const notificationStyle = `
.hep-export-notifications{position:relative;flex:none;color:var(--hep-text)}
.hep-notification-toggle{position:relative;display:grid;place-items:center;width:40px;height:40px;border:0;background:transparent;color:inherit;border-radius:8px;cursor:pointer}
.hep-notification-toggle:hover{background:var(--hep-surface-hover)}.hep-notification-toggle svg{width:22px;height:22px}
.hep-notification-count,.hep-notification-dot{position:absolute;right:0;top:0;border-radius:20px;background:var(--hep-primary);color:var(--hep-on-primary,#fff);font-size:10px;line-height:16px;min-width:16px;padding:0 3px}
.hep-notification-dot{min-width:7px;width:7px;height:7px;padding:0;top:5px;right:5px}
.hep-notification-panel{position:absolute;right:0;top:48px;width:min(430px,calc(100vw - 24px));max-height:75vh;overflow:auto;border:1px solid var(--hep-border);border-radius:12px;background:var(--hep-surface);box-shadow:var(--hep-shadow);padding:16px;z-index:100;box-sizing:border-box}
.hep-notification-panel header{display:flex;align-items:center;gap:10px}.hep-notification-panel h2{margin:0 auto 0 0;font-size:17px}.hep-notification-panel button{cursor:pointer;font:inherit}
.hep-notification-panel ul{list-style:none;margin:12px 0 0;padding:0}.hep-notification-panel li{padding:14px 0;border-top:1px solid var(--hep-border);overflow-wrap:anywhere}
.hep-notification-title{display:grid;gap:4px}.hep-notification-title span,.hep-notification-panel time,.hep-notification-download{color:var(--hep-muted);font-size:12px}.hep-notification-panel p{margin:8px 0}.hep-notification-panel li>button{margin-top:8px}.hep-notification-panel details{margin:8px 0;font-size:12px}
@media(max-width:760px){.hep-notification-panel{position:fixed;right:12px;top:68px}}
`
