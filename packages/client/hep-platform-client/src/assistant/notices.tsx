import { createContext, useContext, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { AssistantNotice, AssistantView } from '@harness-engineering-platform/hep-assistant-tools/assistant-view'
import { CHANNEL, type PlatformNavigation, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { PlatformUpdates } from '@harness-engineering-platform/hep-web/realtime'
import { background } from '@harness-engineering-platform/hep-context/background'
import { useQueuedRefresh } from '../realtime/refresh.ts'
import { CompositionDraftConfirmation } from './composition-development.tsx'
import type { Assistant } from './client.tsx'

type SessionId = Parameters<ISessions['binding']>[0]
type Rpc = PlatformPageProps['rpc']
type Item = AssistantNotice & { session?: SessionId; contextId?: string }

async function readNotices(rpc: Rpc) {
  const result = await rpc.call(CHANNEL, 'assistant/notices', {})
  const feed = result.ok ? result.value as { owner: string; items: AssistantNotice[] } : undefined
  if (!feed?.owner || !Array.isArray(feed.items)) throw new Error('管理提醒读取失败，请刷新重试。')
  return feed
}

export function useNotices(rpc: Rpc, sessions: ISessions, updates: PlatformUpdates, workspace?: string) {
  const rows = useSyncExternalStore(sessions.list.subscribe, sessions.list.getSnapshot)
  const [feed, setFeed] = useState<{ workspace?: string; owner?: string; items: AssistantNotice[]; error?: string }>({ items: [] })
  const delivered = useRef(new Map<SessionId, string>())
  const refresh = useQueuedRefresh(!!workspace, async () => {
    try { setFeed({ workspace, ...await readNotices(rpc) }) }
    catch { setFeed({ workspace, items: [], error: '暂无法核对管理提醒。' }) }
  }, workspace)
  useEffect(() => {
    if (!workspace) return
    const load = () => { background('刷新管理提醒', refresh) }
    load()
    return updates.subscribe(() => {
      if (updates.getSnapshot().domains.some(domain => domain === 'mcp' || domain === 'assistant')) load()
    })
  }, [workspace, rpc, updates])
  const recorded = new Set<SessionId>()
  const current = new Map<string, { session: SessionId; contextId?: string }>()
  for (const id of rows.ids) {
    const row = rows.byId[id]
    const view = (row?.projectionValues?.harnessPlatformAssistant ?? rows.projectionsBySession?.[id]?.values.harnessPlatformAssistant) as AssistantView | undefined
    if (!view?.notice_subject || !feed.owner || view.notice_owner !== feed.owner || !row || view.session_id !== id || view.workspace_id !== workspace) continue
    if (view.notice_count) recorded.add(id)
    const last = current.get(view.notice_subject)
    if (!last || row.updatedAt > rows.byId[last.session].updatedAt) current.set(view.notice_subject, { session: id, contextId: view.notice_context_id })
  }
  const items: Item[] = feed.workspace === workspace ? feed.items.map(item => ({ ...item, ...current.get(item.subject) })) : []
  useEffect(() => {
    if (!workspace || feed.workspace !== workspace || feed.error) return
    for (const id of new Set([...delivered.current.keys(), ...[...current.values()].map(item => item.session)])) {
      const key = items.filter(item => item.session === id).map(item => JSON.stringify([item.id, item.revision, item.contextId])).sort().join(',')
      if ((!key && !recorded.has(id)) || delivered.current.get(id) === key) continue
      delivered.current.set(id, key)
      background('同步管理对话提醒', async () => {
        try {
          const response = await rpc.call(CHANNEL, 'assistant/sync-notices', { session_id: id })
          if (!response.ok) throw new Error(response.error.message)
        } catch (error) {
          delivered.current.delete(id)
          throw error
        }
      })
    }
  }, [feed, rows, workspace, rpc])
  return { items, error: feed.workspace === workspace && feed.error, refresh }
}

type Actions = { rpc: Rpc; assistant: Assistant; navigate(target: PlatformNavigation): void }

function NoticeCard({ item, assistant, navigate, rpc, inSession }: Actions & { item: Item; inSession?: boolean }) {
  const [answer, setAnswer] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function proceed(resume = false) {
    setBusy(true)
    setError('')
    try {
      if (resume && item.session) await assistant.select(item.session)
      else {
        const latest = (await readNotices(rpc)).items.find(next => next.id === item.id)
        if (!latest?.continuation || item.revision !== latest.revision) throw new Error('任务已变化，请刷新并核对最新版本。')
        const task = [latest.continuation.prompt, answer.trim()].filter(Boolean).join('\n')
        await assistant.create(task, { ...latest.target, ...(item.session && { session_id: item.session }),
          notice_continuation: { id: latest.id, revision: latest.revision, context_id: item.contextId } })
      }
      navigate({ page: 'conversations' })
    } catch (cause) { setError(cause instanceof Error ? cause.message : '任务暂时无法继续') }
    finally { setBusy(false) }
  }
  return <article>
    <strong>{item.title}</strong> <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>
    <p>{item.message}</p>
    {item.continuation?.question && <label>{item.continuation.question}
      <textarea rows={2} value={answer} onChange={event => setAnswer(event.target.value)} disabled={busy} />
    </label>}
    <div className="harness-mcp-actions">
      {item.continuation && <button type="button" disabled={busy} onClick={() => proceed()}>{item.continuation.label}</button>}
      {item.session && !inSession && <button type="button" disabled={busy} onClick={() => proceed(true)}>继续原会话</button>}
      <button type="button" onClick={() => navigate(item.target)}>查看对象</button>
      {item.details && <button type="button" onClick={() => navigate(item.details!.target)}>{item.details.label}</button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </article>
}

export function NoticeList({ items, ...props }: Actions & { items: Item[]; inSession?: boolean }) {
  if (!items.length) return null
  const count = items.filter(item => item.attention).length
  return <details className="harness-notices" open={count > 0}>
    <summary>{count ? '待处理提醒（' + count + '）' : '最近处理结果'} · 共 {items.length} 条</summary>
    {items.slice().sort((a, b) => Number(b.attention) - Number(a.attention) || b.at.localeCompare(a.at))
      .map(item => <NoticeCard key={item.id + item.revision} item={item} {...props}/>)}
    {count > 0 && <small>收起后可稍后处理，未确认的操作不会执行。</small>}
  </details>
}

const Feed = createContext<(Actions & ReturnType<typeof useNotices>) | null>(null)

export function NoticeArea({ sessions, updates, workspace, children, ...actions }: Actions & {
  sessions: ISessions; updates: PlatformUpdates; workspace?: string; children: ReactNode
}) {
  const feed = useNotices(actions.rpc, sessions, updates, workspace)
  return <Feed.Provider value={{ ...actions, ...feed }}><div className="harness-body">{children}</div></Feed.Provider>
}

export function HomeNotices() {
  const feed = useContext(Feed)
  if (!feed) return null
  if (feed.error) return <p role="alert">{feed.error} <button type="button" onClick={feed.refresh}>重试</button></p>
  return <NoticeList {...feed}/>
}

export function EmptyContinuations() {
  const feed = useContext(Feed)
  return feed?.items.length || feed?.error ? null : <p>暂无需要继续的任务。</p>
}

export function SessionNotices({ full, floating }: { full: boolean; floating?: boolean }) {
  const feed = useContext(Feed)
  const state = feed?.assistant.getSnapshot()
  const sessionId = state?.sessionId
  if (!feed || !sessionId || !(full || floating)) return null
  const development = state.status?.composition_development
  return <>
    <NoticeList {...feed} items={feed.items.filter(item => item.session === sessionId)} inSession/>
    {full && development && <div className="harness-notices">
      <CompositionDraftConfirmation rpc={feed.rpc} sessionId={sessionId} development={development} refresh={feed.assistant.refresh}/>
    </div>}
  </>
}
