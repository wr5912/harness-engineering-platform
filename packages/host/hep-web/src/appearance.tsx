import logo from '../assets/harness-logo.svg'

export function PlatformLogo({ size = 56 }: { size?: number }) {
  return <img src={logo} width={size} height={size} alt="平台标识" />
}

export const LOGIN_THEME_DRAFT = 'harness-platform:login-theme-draft'

export function ThemeIcon({ scheme }: { scheme: 'light' | 'dark' }) {
  return <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {scheme === 'dark' ? <><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/></> : <path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5 8.5 8.5 0 1 0 20.5 14.2Z"/>}
  </svg>
}
