import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-remote-connection/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { QRCodeSVG } from 'qrcode.react'
import { REMOTE_ACCESS_URL } from './remote-access.ts'

declare const __HEP_CLIENT_REMOTE_ACCESS_URL__: string | null | undefined

const zh = { title: '公网访问', hint: '手机扫码打开平台，然后使用平台账号登录。', qr: '公网访问地址二维码' }
const en: typeof zh = { title: 'Public access', hint: 'Scan to open the platform on your phone, then sign in with your platform account.', qr: 'QR code for the public access address' }

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    hepRemoteAccess: keyof typeof zh
  }
}

function RemoteAccessCard({ url, t }: PropsLocale<'hepRemoteAccess'> & { url: string }) {
  return <section aria-label={t('title')} style={{
    display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16,
    minWidth: 0, padding: 16, borderRadius: 'var(--dsw-radius-xl)',
    border: '1px solid var(--dsw-alias-settings-card-stroke)', background: 'var(--dsw-alias-settings-card-fill)',
  }}>
    <div style={{ flex: '1 1 14rem', minWidth: 0, display: 'grid', gap: 8 }}>
      <h3 style={{ margin: 0, fontSize: 14, color: 'var(--dsw-alias-label-primary)' }}>{t('title')}</h3>
      <a href={url} target="_blank" rel="noopener noreferrer" style={{
        color: 'var(--dsw-alias-link)', fontSize: 13, overflowWrap: 'anywhere',
      }}>{url}</a>
      <p style={{ margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' }}>{t('hint')}</p>
    </div>
    <QRCodeSVG value={url} size={176} marginSize={4} level="M" role="img" aria-label={t('qr')}
      style={{ display: 'block', maxWidth: '100%', height: 'auto' }} />
  </section>
}

export function registerRemoteAccessCard(ctx: Pick<Context, 'inject'>): void {
  const startup = (globalThis as typeof globalThis & Partial<Record<typeof REMOTE_ACCESS_URL, string>>)[REMOTE_ACCESS_URL]
  // 客户端热更新取本机现行设置，常规构建读取服务端启动时下发的地址。
  const url = typeof __HEP_CLIENT_REMOTE_ACCESS_URL__ === 'undefined' ? startup : __HEP_CLIENT_REMOTE_ACCESS_URL__
  if (!url) return
  ctx.inject(['locale'], scope => {
    scope.effect(() => scope.locale.register('hepRemoteAccess', { zh, en }))
    scope.slots.inject('settings.remoteConnection.extensions', () => scope.slots.register({
      name: 'settings.remoteConnection.extensions', id: 'hep-platform-public-access', order: -10, locale: 'hepRemoteAccess',
    }, ({ t }) => <RemoteAccessCard url={url} t={t} />))
  })
}
