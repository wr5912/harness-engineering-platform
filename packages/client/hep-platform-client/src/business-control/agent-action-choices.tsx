import type { ReactNode } from 'react'
import { agentAccessActions } from '@harness-engineering-platform/hep-business-control/contract'
import { toolKinds } from './tool-policy-editor.tsx'

const ptcAction = 'ptc:execute'
export const accessActionNames: Record<string, string> = {
  '*': '全部常规动作', 'agent:access': '访问 Agent', 'session:create': '创建会话', 'session:read': '读取会话',
  'session:prompt': '发送会话消息', [ptcAction]: '执行隔离代码（PTC）', read: '读取', write: '写入', resource: '读取资源', publish: '发布报告',
}
const ordinaryActions = agentAccessActions.filter(action => action !== '*' && action !== ptcAction)
const toolActions = ['write', 'resource', 'publish']
const otherActions = agentAccessActions.filter(action => action !== 'read' && !toolActions.includes(action))

export function AgentActionChoices({ actions, agentIndex, onChange, children }: {
  actions: readonly string[]; agentIndex: number; onChange(actions: string[]): void; children: ReactNode;
}) {
  const wildcard = actions.includes('*')
  const selected = (action: string) => actions.includes(action) || (wildcard && ordinaryActions.includes(action))
  function changeToolAction(action: string, checked: boolean) {
    if (selected(action) === checked) return
    const next = !checked && wildcard && ordinaryActions.includes(action)
      ? [...new Set([...ordinaryActions, ...actions.filter(value => value !== '*')])]
      : actions
    onChange(checked ? [...next, action] : next.filter(value => value !== action))
  }
  const option = (action: string, label = accessActionNames[action]) => (
    <label key={action} className="harness-gateway-option" data-selected={selected(action)}>
      <input type="checkbox" checked={selected(action)} onChange={event => changeToolAction(action, event.target.checked)} />{label}
    </label>
  )
  return <>
    <div className="harness-gateway-action-row harness-gateway-choices" role="group" aria-label={`允许的动作 ${agentIndex + 1}`}>
      <div><strong>允许的动作</strong><small>身份有效或低风险不会自动增加权限。</small></div>
      <label className="harness-gateway-inline"><input type="checkbox" checked={selected('read')} onChange={event => changeToolAction('read', event.target.checked)} />查询信息</label>
      <div className="harness-gateway-action-options"><div className="harness-gateway-choice-list">
        {toolActions.map(action => option(action, toolKinds.find(kind => kind.value === action)?.label || accessActionNames[action]))}
      </div></div>
    </div>
    {children}
    <div className="harness-gateway-action-options">
      <span>其他动作</span>
      <div className="harness-gateway-choice-list">{otherActions.map(action => option(action))}</div>
      <small>PTC 执行需单独勾选。</small>
      {actions.some(action => !agentAccessActions.includes(action)) && <small>存在未识别的历史权限，原值已保留，不在此修改。</small>}
    </div>
  </>
}
