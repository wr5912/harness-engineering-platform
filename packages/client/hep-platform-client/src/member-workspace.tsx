import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type { PlatformAccountRole } from '@harness-engineering-platform/hep-context/platform-accounts'
import { CHANNEL } from '@harness-engineering-platform/hep-context/platform-rpc'
import { platformTheme } from './theme.ts'

export type WorkspaceAccount = { role: PlatformAccountRole | 'unavailable'; username: string; error?: string }

export function useWorkspaceAccount(rpc: ClientConnectionRpc) {
  const [account, setAccount] = useState<WorkspaceAccount>()
  useEffect(() => {
    const active = new AbortController()
    const signal = AbortSignal.any([active.signal, AbortSignal.timeout(10_000)])
    void rpc.call(CHANNEL, 'auth/current', {}, signal).then(result => {
      if (active.signal.aborted) return
      if (!result.ok) {
        setAccount({ role: 'unavailable', username: '', error: result.error.message })
        return
      }
      const { role, username } = result.value as { role?: PlatformAccountRole; username: string }
      setAccount({ role: role ?? 'admin', username })
    }).catch(() => {
      if (!active.signal.aborted) setAccount({ role: 'unavailable', username: '', error: '账号读取失败' })
    })
    return () => active.abort()
  }, [rpc])
  return account
}

type MemberWorkspaceProps = {
  enterConversation(): void
  showNativeConversation(visible: boolean): void
  developerTools?: ReactNode
}

export function MemberWorkspace({ enterConversation, showNativeConversation, developerTools }: MemberWorkspaceProps) {
  const header = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const bar = header.current!
    const shell = bar.closest('[data-shell-overlay]')?.parentElement
    if (!shell) return
    enterConversation()
    showNativeConversation(true)
    shell.classList.add('harness-conversation-frame')
    const fit = () => shell.style.setProperty('--harness-conversation-top', `${bar.offsetHeight}px`)
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(bar)
    return () => {
      observer.disconnect()
      shell.style.removeProperty('--harness-conversation-top')
      shell.classList.remove('harness-conversation-frame')
      showNativeConversation(false)
    }
  }, [enterConversation, showNativeConversation])
  return <div className="harness-platform" data-page="conversations">
    <style>{platformTheme}</style>
    <header ref={header} className="harness-topbar" style={{ display: 'block', height: 'auto', pointerEvents: 'auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong>{developerTools ? '智能体开发' : '管理对话'}</strong>
        <nav aria-label="账号" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <a href={new URL('account', document.baseURI).href}>账号设置</a>
          <form method="post" action={new URL('logout', document.baseURI).href}><button type="submit">退出登录</button></form>
        </nav>
      </div>
      {developerTools}
    </header>
  </div>
}
