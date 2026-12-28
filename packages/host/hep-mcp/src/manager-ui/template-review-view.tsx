import type { Ref } from 'react'
import type { ReviewedTemplate, TemplateChange, TemplateReview } from './manager-types.ts'

type ReviewControls = {
  review: TemplateReview
  dialog: Ref<HTMLDialogElement>
  close(): void
  check(): Promise<void>
  busy: boolean
  canAdopt: boolean
  isVisible(id: string): boolean
  adopt(serverId: string, row: ReviewedTemplate, undo?: boolean): void
  stagedTemplate(serverId: string, saved: string): TemplateChange | undefined
  savedTemplates(serverId: string): string[]
  selectedTemplates(serverId: string): string[]
}

function reviewMessage(row: ReviewedTemplate) {
  switch (row.state) {
    case 'compatible': return row.added.length ? '旧模板可继续调用。' : '仅参数顺序变化，旧模板可继续调用。'
    case 'changed': return '旧模板不可用。采用新版后，请核对调用方的参数。'
    case 'ambiguous': return '发现多个匹配模板，请到分组中核对实际接口。'
    case 'unavailable': return '当前目录没有匹配的资源模板，请在分组中核对接口路径和资源类型。'
    default: return ''
  }
}

function renderTemplateRows(React: typeof import('react'), controls: ReviewControls, { serverId, error, rows = [] }: TemplateReview['results'][number]) {
  const { adopt, busy, canAdopt, savedTemplates, selectedTemplates, stagedTemplate } = controls
  const templates = error ? savedTemplates(serverId).map((saved): ReviewedTemplate => ({ saved, state: 'unchecked' })) : rows
  const selected = selectedTemplates(serverId)
  return <section key={serverId} aria-label={serverId}>
    {error && <p role="status">{serverId}：检测失败。{error}</p>}
    {templates.flatMap(row => {
      const staged = stagedTemplate(serverId, row.saved)
      if ((row.state === 'unchanged' || row.state === 'unchecked') && !staged) return []
      const current = row.item?.uriTemplate
      return [<article key={row.saved}>
        <h3>{serverId}{row.item && ` · ${row.item.name}`}</h3>
        <dl><div><dt>已选模板</dt><dd><code>{row.saved}</code></dd></div>
          {current && <div><dt>当前模板</dt><dd><code>{current}</code></dd></div>}
          {!!row.added?.length && <div><dt>新增参数</dt><dd>{row.added.map(item => `${item.name}（${item.required ? '必填' : '可选'}）`).join('、')}</dd></div>}
          {!!row.removed?.length && <div><dt>移除参数</dt><dd>{row.removed.join('、')}</dd></div>}
        </dl>
        <p>{reviewMessage(row)}</p>
        <div className="mcp-actions">{staged ? <><span>草稿中已采用 <code>{staged.current}</code>。</span>
          <button type="button" disabled={busy} onClick={() => adopt(serverId, row, true)}>撤销采用</button></>
          : row.item && <button className="mcp-primary" type="button" disabled={!canAdopt || busy || !selected.includes(row.saved)}
            onClick={() => adopt(serverId, row)}>采用新版</button>}</div>
      </article>]
    })}
  </section>
}

export function renderTemplateReview(React: typeof import('react'), controls: ReviewControls) {
  const { review, dialog, close, check, isVisible } = controls
  return <dialog className="mcp-template-dialog" ref={dialog} aria-labelledby="mcp-template-review-title"
    onCancel={event => { event.preventDefault(); close() }}>
    <header className="mcp-card-head"><div><h2 id="mcp-template-review-title">检测接口更新</h2>
      <p className="mcp-muted">分组 {review.groupId} · 对照已保存的 OpenAPI 资源模板参数</p></div>
      <button type="button" onClick={close}>关闭</button>
    </header>
    {review.pending && <p role="status">正在读取接口规范…</p>}
    {!review.pending && !review.results.some(result => result.error || result.rows?.some(row => row.state !== 'unchanged'))
      && <p role="status">未发现已选模板地址或参数名称的变化。</p>}
    {review.results.filter(result => isVisible(result.serverId)).map(result => renderTemplateRows(React, controls, result))}
    {!review.pending && <div className="mcp-actions"><button type="button" onClick={check}>重新检测</button></div>}
  </dialog>
}
