import { projectGroupSelection } from './group-selection.ts'
import type { SelectionField } from './manager-types.ts'

type SelectionView = Parameters<typeof projectGroupSelection>[0] & {
  index: number
  query: string
  discoveryBusy: boolean
  setQuery(value: string): void
  discover(): void
  toggle(field: SelectionField, value: string): void
}

export function renderGroupSelection(React: typeof import('react'), props: SelectionView) {
  const { index, server, query, discoveryBusy, setQuery, discover, toggle } = props
  const { selected, needsMerge, selectedCount, sections } = projectGroupSelection(props, query)
  return <details className="mcp-server-tools" key={server.id || index} data-server-id={server.id}>
    <summary>{server.serverName || server.id || '新服务器'}<span className="mcp-muted">{selectedCount} 个已选{server.enabled === false ? ' · 已停用' : ''}</span></summary>
    <div className="mcp-tool-body">
      <div className="mcp-selection-row">
        <p className="mcp-muted">服务器 ID：{server.id || '未设置 ID'}</p>
        <div className="mcp-selection-search">
          <input type="search" aria-label={`筛选服务 ${server.id || '未设置 ID'} 的工具与资源`} placeholder="按名称、标识、URI、HTTP 方法或路径筛选" value={query} onChange={event => setQuery(event.target.value)} />
          {query && <button type="button" aria-label="清空筛选" title="清空筛选" onClick={event => {
            setQuery('')
            const input = event.currentTarget.previousElementSibling as HTMLInputElement | null
            input?.focus()
          }}>×</button>}
        </div>
      </div>
      {server.enabled === false && <p className="mcp-muted">此来源已停用，所选能力不会通过分组开放。</p>}
      {needsMerge && <p className="mcp-muted">此来源有重复成员，请先合并再编辑选择。</p>}
      {!server.platformComposition && <button className="mcp-quiet" type="button" onClick={discover} disabled={discoveryBusy || !server.id || server.enabled === false}>发现工具与资源</button>}
      {sections.map(section => <section key={section.field}><h4>{section.title}</h4>
        {section.visibleItems.length ? <div className="mcp-tools">{section.visibleItems.map(({ value, item, compatible, label, details, operation, choices }) => {
          const info = <span className="mcp-check-info"><span>{label}{selected[section.field].includes(value) && Array.isArray(section.discovered) && !item
            && <span className="mcp-muted">{compatible ? '（旧模板可用）' : '（当前未发现）'}</span>}</span>
            {operation && <span className="mcp-http-operation"><strong>{operation.method}</strong><code>{operation.path}</code></span>}
            {details.filter(detail => detail !== label).map(detail => <small className="mcp-muted" key={detail}>{detail}</small>)}
          </span>
          const checkbox = (choice: typeof choices[number]) => <input type="checkbox" checked={selected[choice.field].includes(choice.value)} disabled={needsMerge} onChange={() => toggle(choice.field, choice.value)} />
          return choices.length === 1 ? <label className="mcp-check" key={value}>{checkbox(choices[0])}{info}</label>
            : <div className="mcp-check mcp-operation" key={value} role="group" aria-label={label}>{info}<div className="mcp-operation-options">{choices.map(choice => <label key={choice.field}>{checkbox(choice)}{choice.title}</label>)}</div></div>
        })}</div>
          : section.mergedMatches ? <p className="mcp-muted">匹配接口的资源选项已合并显示在工具条目中。</p>
          : section.items.length ? <p className="mcp-muted">没有匹配项。</p>
          : <p className="mcp-muted">{section.discovered === undefined ? '尚未发现，或此服务未提供该列表。' : '没有可选项目。'}</p>}
        {section.discovered === undefined && selected[section.field].length > 0 && <p className="mcp-muted">已保存的选择尚无法通过当前发现结果核对。</p>}
      </section>)}
    </div>
  </details>
}
