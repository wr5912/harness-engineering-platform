import { useEffect, useRef, useState } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { BUSINESS_REPOSITORY_RPC, CHANNEL, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { PlatformUpdateSettingsRow } from './platform-update-settings.tsx'

const repositories = ['business-agents', 'dsh-business-plugins'] as const
const actions = [
  ['status', '查看状态'], ['pull', '同步个人分支'], ['sync-main', '合入团队 main'], ['push', '推送个人分支'], ['pr', '发起 GitHub PR'],
] as const
type Reply = { branch?: string; commit?: string; summary?: string; url?: string }

export function DeveloperTools({ rpc }: Pick<PlatformPageProps, 'rpc'>) {
  const [repositoryId, setRepositoryId] = useState<string>(repositories[0])
  const [paths, setPaths] = useState('')
  const [message, setMessage] = useState('')
  const [status, setStatus] = useState<Reply>()
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const lifetime = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => lifetime.current?.abort(), [])

  async function execute(action: string) {
    if (lifetime.current) return
    const current = new AbortController()
    lifetime.current = current
    setBusy(true)
    setProblem('')
    try {
      const input = action === 'commit' ? { repositoryId, message, paths: paths.split('\n').map(file => file.trim()).filter(Boolean) } : { repositoryId }
      const reply = await rpc.call(CHANNEL, BUSINESS_REPOSITORY_RPC + 'developer/' + action, input, current.signal)
      if (current.signal.aborted) return
      if (!reply.ok) throw new Error(reply.error.message)
      setStatus(reply.value as Reply)
      if (action === 'commit') { setPaths(''); setMessage('') }
    } catch (error) {
      if (!current.signal.aborted) setProblem(error instanceof Error ? error.message : '开发仓操作失败')
    } finally {
      lifetime.current = undefined
      if (!current.signal.aborted) setBusy(false)
    }
  }

  return <>
    <details>
      <summary>个人开发分支</summary>
      <div style={{ display: 'grid', gap: 8, paddingBlock: 10 }}>
        <label>业务仓 <select disabled={busy} value={repositoryId} onChange={event => { setRepositoryId(event.target.value); setStatus(undefined); setProblem('') }}>
          {repositories.map(repo => <option key={repo}>{repo}</option>)}
        </select></label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {actions.map(([id, label]) => <button key={id} type="button" disabled={busy} onClick={() => background(label, () => execute(id))}>{label}</button>)}
        </div>
        <form style={{ display: 'grid', gap: 6 }} onSubmit={event => { event.preventDefault(); background('提交所选文件', () => execute('commit')) }}>
          <label>提交文件（每行一个仓库内路径） <textarea required value={paths} onChange={event => setPaths(event.target.value)}/></label>
          <label>提交说明 <input required maxLength={4000} value={message} onChange={event => setMessage(event.target.value)}/></label>
          <div><button type="submit" disabled={busy}>提交所选文件</button></div>
        </form>
        {problem && <p role="alert">{problem}</p>}
        {busy && <p role="status">正在执行…</p>}
        {status && <div role="status">
          {status.branch && <p>当前分支 <code>{status.branch}</code></p>}
          {status.commit && <p><code>{status.commit}</code></p>}
          {status.summary && <pre>{status.summary}</pre>}
          {status.url && <p><a href={status.url} target="_blank" rel="noreferrer">在 GitHub 查看 PR</a></p>}
        </div>}
      </div>
    </details>
    <details><summary>本机平台更新</summary><PlatformUpdateSettingsRow rpc={rpc}/></details>
  </>
}
