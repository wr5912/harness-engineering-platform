export type AccessProtocol = 'http' | 'https-only'

export function protocolLabel(protocol?: AccessProtocol) {
  return protocol === 'https-only' ? '仅 HTTPS' : 'HTTP'
}

export function protocolAvailable(protocol: AccessProtocol, configured: boolean) {
  return protocol === 'http' || configured
}

export function InstanceProtocolField({ protocol, available, onChange }: {
  protocol: AccessProtocol
  available: boolean
  onChange: (protocol: AccessProtocol) => void
}) {
  const help = !available ? '统一网关配置固定 IP 和证书签发方式后可选仅 HTTPS。'
    : protocol === 'https-only' ? '创建时统一网关自动检查证书，按需签发。' : undefined
  return <label className="instance-field">访问协议<select aria-label="访问协议" value={protocol}
    onChange={event => onChange(event.target.value as AccessProtocol)} className="instance-field-input">
    <option value="http">HTTP（默认）</option>
    <option value="https-only" disabled={!available}>仅 HTTPS</option>
  </select>{help && <span className="instance-field-hint">{help}</span>}</label>
}

export function InstanceReceiptLink({ url }: { url?: string }) {
  return url ? <div className="instance-muted">访问地址 <code>{url}</code></div> : null
}
