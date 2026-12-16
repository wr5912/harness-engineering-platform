import type { InputHTMLAttributes, MouseEventHandler, ReactNode } from 'react'
import type { Capability, ManagerServer } from './manager-types.ts'

type ConnectionView = {
  editingServer: ManagerServer
  input(value: InputHTMLAttributes<HTMLInputElement>['value'], change: (value: string) => void, props?: InputHTMLAttributes<HTMLInputElement>): ReactNode
  button(label: ReactNode, action: MouseEventHandler<HTMLButtonElement>, disabled?: boolean): ReactNode
  edit<Key extends keyof ManagerServer>(field: Key, value: ManagerServer[Key]): void
  switchType(type: string): void
  scopeQuery: string
  scopeCatalog?: Capability[]
  scopeNames: string[]
  scopeOptions: Capability[]
  setScopeQuery(value: string): void
}

const commonHeaders = ['Authorization', 'X-API-Key', 'Api-Key', 'X-Auth-Token']

export function renderServiceConnection(React: typeof import('react'), {
  editingServer, input, button, edit, switchType, scopeQuery, scopeCatalog, scopeNames, scopeOptions, setScopeQuery,
}: ConnectionView) {
  const headers = editingServer.headers ?? []
  return <>
  <section className="mcp-section"><h3>基本信息</h3><div className="mcp-fields">
    <label className="mcp-field">ID{input(editingServer.id, value => edit('id', value), { placeholder: '例如 sec-ops-api' })}</label>
    <label className="mcp-field">描述（可选）{input(editingServer.description, value => edit('description', value))}</label>
    <label className="mcp-field">直连服务名称（可选）{input(editingServer.serverName, value => edit('serverName', value))}<small>为空时使用服务 ID；分组链接使用分组 ID 作为连接名。</small></label>
    <label className="mcp-field">接入方式<select value={'specUrl' in editingServer ? 'openapi' : 'mcp'} onChange={event => switchType(event.target.value)}>
      <option value="openapi">OpenAPI 接口规范</option><option value="mcp">现成 MCP 连接</option>
    </select></label>
  </div></section>
  {'specUrl' in editingServer ? <section className="mcp-section"><h3>OpenAPI 接口</h3><p className="mcp-muted">保存后，接口规范中的操作会自动生成 MCP 工具或资源；服务器内全部开放。规范先匿名读取，遇 401/403 再用已配置的授权重试；业务接口始终按授权方式调用。</p><div className="mcp-fields">
    <label className="mcp-field mcp-wide">OpenAPI 接口规范地址{input(editingServer.specUrl, value => edit('specUrl', value), { placeholder: 'https://服务地址/openapi.json' })}</label>
    <label className="mcp-field mcp-tls-option"><span><input type="checkbox" checked={editingServer.insecureSkipVerify !== false}
      onChange={event => edit('insecureSkipVerify', event.target.checked)} /> 忽略 HTTPS 证书校验（等同 curl -k）</span>
      <small>默认忽略证书校验；取消勾选后严格校验。私有 CA 可在启动平台前通过 NODE_EXTRA_CA_CERTS 指定。</small></label>
    <label className="mcp-field">授权方式<select value={editingServer.authType || (editingServer.apiKey ? 'legacy' : 'credential')} onChange={event => edit('authType', event.target.value)}>
      {!editingServer.authType && editingServer.apiKey && <option value="legacy">按规范匹配（旧配置）</option>}
      <option value="credential">凭据授权</option><option value="login">用户名密码登陆授权</option>
    </select></label>
    {editingServer.authType === 'login' ? <>
      <label className="mcp-field mcp-wide">登录接口地址{input(editingServer.loginUrl, value => edit('loginUrl', value), { placeholder: 'https://…/login' })}</label>
      <label className="mcp-field">用户名{input(editingServer.loginUsername, value => edit('loginUsername', value), { autoComplete: 'username' })}</label>
      <label className="mcp-field">密码{input(editingServer.loginPassword, value => edit('loginPassword', value), { type: 'password', autoComplete: 'new-password' })}</label>
      <label className="mcp-field">令牌响应字段路径{input(editingServer.loginTokenPath, value => edit('loginTokenPath', value), { placeholder: '默认 token，也可填写 data.access_token' })}</label>
      <p className="mcp-muted mcp-wide">以 JSON 的 username、password 字段登录；凭据按 OpenAPI 安全声明发送。规范发现遇 401 可重新登录一次；已派发的业务调用不自动重放。</p>
    </> : <>
      <label className="mcp-field">凭据 Header 字段<select value={commonHeaders.includes(editingServer.authHeader ?? 'Authorization') ? (editingServer.authHeader ?? 'Authorization') : 'custom'} onChange={event => edit('authHeader', event.target.value === 'custom' ? '' : event.target.value)}>
        {commonHeaders.map(name => <option key={name} value={name}>{name}</option>)}<option value="custom">自定义字段</option>
      </select></label>
      {!commonHeaders.includes(editingServer.authHeader ?? 'Authorization') && <label className="mcp-field">自定义 Header 字段名{input(editingServer.authHeader, value => edit('authHeader', value), { placeholder: 'X-Custom-Token' })}</label>}
      <label className="mcp-field mcp-wide">凭据（可选）{input(editingServer.apiKey, value => edit('apiKey', value), { type: 'password', autoComplete: 'new-password' })}<small>默认将凭据原文写入 Authorization；若接口要求 Bearer，请在凭据中包含 Bearer 前缀。</small></label>
    </>}
  </div></section> : <><section className="mcp-section"><h3>连接设置</h3><p className="mcp-muted">填写 Streamable HTTP MCP URL；需要鉴权时添加请求 Header，例如 Authorization: Bearer …。保存后新建会话生效。</p><div className="mcp-fields">
    <label className="mcp-field mcp-wide">MCP URL{input(editingServer.url, value => edit('url', value), { placeholder: 'https://…/mcp' })}</label>
    {headers.map((header, index) => <React.Fragment key={index}>
      <label className="mcp-field">Header 名称 {index + 1}{input(header.name, value => edit('headers', headers.map((item, at) => at === index ? { ...item, name: value } : item)), { placeholder: 'Authorization' })}</label>
      <label className="mcp-field">Header 值 {index + 1}{input(header.value, value => edit('headers', headers.map((item, at) => at === index ? { ...item, value } : item)), { type: 'password', autoComplete: 'new-password' })}</label>
      <div className="mcp-wide">{button(`删除 Header ${index + 1}`, () => edit('headers', headers.filter((_, at) => at !== index)))}</div>
    </React.Fragment>)}
    <div className="mcp-wide">{button('＋ 添加请求 Header', () => edit('headers', [...headers, { name: '', value: '' }]))}</div>
  </div></section>
  <section className="mcp-section"><h3>工具范围</h3><div className="mcp-fields">
    <label className="mcp-field">开放方式<select value={editingServer.tools?.mode ?? 'all'} onChange={event => edit('tools', { mode: event.target.value === 'selected' ? 'selected' : 'all', names: editingServer.tools?.names ?? [] })}>
      <option value="all">全部工具</option><option value="selected">仅指定工具</option>
    </select></label>
    {editingServer.tools?.mode === 'selected' && <div className="mcp-wide" data-tool-scope>
      <label className="mcp-field">选择开放的工具<input type="search" value={scopeQuery} placeholder="搜索工具名称或说明" onChange={event => setScopeQuery(event.target.value)} /></label>
      {scopeCatalog === undefined && <p className="mcp-muted">请保存连接配置后，在“工具与调试”中检查连接，再从目录勾选。已有选择继续保留。</p>}
      {scopeOptions.map(tool => <label className="mcp-check" key={tool.name}>
        <input type="checkbox" checked={scopeNames.includes(tool.name)} onChange={event => edit('tools', { mode: 'selected', names: event.target.checked ? [...scopeNames, tool.name] : scopeNames.filter(name => name !== tool.name) })} />
        <span>{tool.name}{tool.unavailable ? '（尚未核对）' : tool.description ? ` · ${tool.description}` : ''}</span>
      </label>)}
      {!scopeOptions.length && <p className="mcp-muted">{scopeQuery.trim() ? '没有匹配的工具。' : scopeCatalog === undefined ? '尚未读取工具目录。' : '此服务未返回工具。'}</p>}
      {!scopeNames.length && <p className="mcp-muted">尚未选择工具；保存后此服务不开放工具。</p>}
    </div>}
  </div><p className="mcp-muted">工具仍受业务 Guard 限制；子智能体的 toolFilter 可按角色进一步收紧。</p></section></>}
  </>
}
