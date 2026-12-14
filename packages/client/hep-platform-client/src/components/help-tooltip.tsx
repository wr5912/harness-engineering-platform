import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'

export function HelpTooltip({ label, text, portal, active = true }: {
  label: string
  text: string
  portal?: boolean
  active?: boolean
}) {
  return <Tooltip label={text} side="bottom" maxWidth={320} portal={portal} disabled={!active} openOnClick>
    <button type="button" className="hep-help-tooltip-trigger" aria-label={label}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
        <circle cx="8" cy="8" r="6.3" />
        <path d="M8 7.4v3.4m0-5.7h.01" />
      </svg>
    </button>
  </Tooltip>
}
