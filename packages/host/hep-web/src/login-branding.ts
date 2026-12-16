import { background } from '@harness-engineering-platform/hep-context/background'
export function initializeLoginBranding(runBackground = background) {
  let pending = false
  const sync = async () => {
    if (document.hidden || pending) return
    pending = true
    try {
      const response = await fetch(document.body.dataset.brandingUrl!, { cache: 'no-store', credentials: 'same-origin' })
      if (!response.ok) return
      const value = await response.json()
      if (typeof value.name !== 'string' || !value.name.trim() || typeof value.subtitle !== 'string') return
      const name = document.querySelector<HTMLElement>('[data-platform-name]')!
      const subtitle = document.querySelector<HTMLElement>('[data-platform-subtitle]')!
      name.textContent = name.title = value.name
      subtitle.textContent = subtitle.title = value.subtitle
      subtitle.hidden = !value.subtitle
      document.title = `登录 · ${value.name}`
      document.querySelector('[data-platform-story]')!.setAttribute('aria-label', `了解 ${value.name}`)
    } catch {}
    finally { pending = false }
  }
  const refresh = () => { runBackground('更新登录页品牌', sync).catch(() => {   }) }
  document.addEventListener('visibilitychange', refresh)
  window.setInterval(refresh, 3000)
  refresh()
}
