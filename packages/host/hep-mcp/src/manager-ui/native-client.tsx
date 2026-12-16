import type { Context } from '@deepseek-ai/cordis'
import type { ReactElement } from 'react'
import { createManager } from '../../contracts/manager-view.ts'
import type { ManagerProps } from './manager-types.ts'

type Disposer = () => void
type NativeMcpSlot = { name: 'plugins.item'; id: string; order: number; label: () => string }
type NativeMcpContext = Pick<Context, 'effect'> & {
  configForms: { whileServed(names: readonly string[], register: (served: ReadonlySet<string>) => Disposer): Disposer }
  slots: {
    inject(name: 'plugins.item', register: () => Disposer): Disposer
    register(slot: NativeMcpSlot, render: (props: Omit<ManagerProps, 'write'>) => ReactElement): Disposer
  }
  remote: { settings: { mutate(name: string, ...args: Parameters<ManagerProps['write']>): ReturnType<ManagerProps['write']> } }
}
type ModuleLoader = {
  load(entry: {
    id: string
    factory(require: (name: 'react') => typeof import('react')): { apply(ctx: NativeMcpContext): void; inject: string[] }
  }): void
}

declare const window: Window & { __ModuleLoader__: ModuleLoader }
const { __ModuleLoader__: loader } = window
loader.load({
  id: 'dsh-web-mcp-manager',
  factory(require) {
    const React = require('react')
    const Manager = createManager(React)
    const formName = 'mcp-session-manager'

    function apply(ctx: NativeMcpContext) {
      ctx.effect(() => ctx.configForms.whileServed([formName], () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
        name: 'plugins.item', id: formName, order: 50,
        label: () => 'MCP 配置管理',
      }, props => React.createElement(Manager, { ...props,
        write: (ops, revision) => ctx.remote.settings.mutate(formName, ops, revision),
      })))), 'mcp-manager: page')
    }
    return { apply, inject: ['slots', 'configForms', 'remote', 'remote.settings'] }
  },
})
