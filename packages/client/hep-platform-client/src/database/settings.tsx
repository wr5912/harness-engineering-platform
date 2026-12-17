import { useCallback, useState, useSyncExternalStore } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { background } from '@harness-engineering-platform/hep-context/background'
import type { DatabaseBrowserSettings } from '@harness-engineering-platform/hep-context/platform-rpc'

export type DatabaseSettingsForm = ConfigForm<DatabaseBrowserSettings>

export function useDatabaseSettings(form: DatabaseSettingsForm) {
  return useSyncExternalStore(useCallback(listener => form.subscribe(listener), [form]), useCallback(() => form.getSnapshot(), [form]))
}

export function DatabaseSettingsRow({ form }: { form: DatabaseSettingsForm }) {
  const snapshot = useDatabaseSettings(form)
  const [status, setStatus] = useState<'idle' | 'saving' | 'failed'>('idle')
  const checked = snapshot.status === 'ready' && snapshot.value?.databaseBrowserEnabled === true
  const writable = snapshot.status === 'ready' && snapshot.writable
  const save = async (enabled: boolean) => {
    setStatus('saving')
    try {
      const accepted = await form.set('databaseBrowserEnabled', enabled)
      setStatus(accepted ? 'idle' : 'failed')
    } catch {
      setStatus('failed')
    }
  }
  return <section className="harness-database-settings" aria-label="数据库浏览功能">
    <style>{`
      .harness-database-settings{padding:16px 0;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}
      .harness-database-settings>div{display:flex;align-items:center;justify-content:space-between;gap:16px}
      .harness-database-settings p{margin:4px 0 0;color:var(--dsw-alias-label-secondary)}
      .harness-database-settings [role=alert]{color:var(--dsw-alias-state-error-primary)}
    `}</style>
    <div><span>数据库浏览功能</span><Switch label="数据库浏览功能" checked={checked} disabled={!writable || status === 'saving'}
      onChange={enabled => { background('保存数据库浏览开关', () => save(enabled)) }}/></div>
    {snapshot.status === 'loading' && <p role="status">正在读取开关状态…</p>}
    {snapshot.status === 'unavailable' && <p role="status">数据库浏览设置暂不可用。</p>}
    {snapshot.status === 'ready' && !snapshot.writable && <p role="status">当前配置为只读。</p>}
    {status === 'saving' && <p role="status">正在保存…</p>}
    {status === 'failed' && <p role="alert">保存结果未确认，请核对开关状态后重试。</p>}
  </section>
}
