import { platformModuleLabels, type ModuleStatus, type PlatformModuleId, type PlatformModuleState } from '@harness-engineering-platform/hep-context/module-state'

function moduleLabel(row: ModuleStatus) {
  const fallback = platformModuleLabels[row.id as PlatformModuleId]
  return row.label ?? (typeof fallback === 'string' ? fallback : row.id)
}
const states: Record<PlatformModuleState, string> = {
  ok: '已就绪', loading: '正在启动', degraded: '功能受限', failed: '启动失败', disabled: '未启用',
}

export function ModuleStatusPage({ rows, error, failure }: { rows?: ModuleStatus[]; error?: string; failure?: ModuleStatus }) {
  return <main className="harness-module-status">
    <header className="harness-page-heading">
      <div><h1>模块状态</h1>{failure && <p role="alert">{moduleLabel(failure)}暂不可用。{failure.reason}</p>}</div>
    </header>
    {error && <p role="alert">{error}{rows ? '，下方为上次读取的状态。' : '。'}</p>}
    {!rows && !error && <p role="status">正在读取模块状态…</p>}
    {rows && <div className="harness-module-status-table">
      <table className="harness-card">
        <thead><tr><th scope="col">模块</th><th scope="col">状态</th><th scope="col">说明</th><th scope="col">状态时间</th><th scope="col">诊断命令</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <th scope="row">{moduleLabel(row)}</th><td data-state={row.state}>{states[row.state]}</td>
          <td>{row.state === 'ok' ? '—' : row.reason}</td><td><time dateTime={row.since}>{new Date(row.since).toLocaleString('zh-CN')}</time></td>
          <td>{row.recover ? <code>{row.recover}</code> : '—'}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </main>
}
