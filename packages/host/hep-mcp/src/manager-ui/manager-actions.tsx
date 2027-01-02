import type { ManagerButton } from './manager-types.ts'

export function createManagerButton(React: typeof import('react'), setStatus: (value: string) => void): ManagerButton {
  return (label, action, disabled = false) => {
    const reportFailure = () => setStatus(`「${label}」执行失败，请核对操作结果。`)
    const onClick = () => {
      try {
        const pending = action()
        if (pending) pending.catch(reportFailure)
      } catch {
        reportFailure()
      }
    }
    return <button type="button" onClick={onClick} disabled={disabled}>{label}</button>
  }
}
