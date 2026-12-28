type LocalPolicySettings = {
  defaultDecision?: 'deny' | 'confirm'
  rules?: readonly { serverId: string; operationId: string; decision: 'allow' | 'deny' | 'confirm' }[]
}

const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)
const only = (obj: object, keys: string[]) => Object.keys(obj).every(key => keys.includes(key))

export function validLocalPolicySettings(settings: LocalPolicySettings): boolean {
  if (!only(settings, ['rules', 'defaultDecision']) || !['deny', 'confirm'].includes(settings.defaultDecision ?? '')
    || !Array.isArray(settings.rules) || settings.rules.length > 128) return false
  const keys = new Set<string>()
  return settings.rules.every(rule => {
    if (!rule || !only(rule, ['serverId', 'operationId', 'decision']) || !id(rule.serverId) || !id(rule.operationId)
      || !['allow', 'deny', 'confirm'].includes(rule.decision)) return false
    const key = rule.serverId + '/' + rule.operationId
    if (keys.has(key)) return false
    keys.add(key)
    return true
  })
}
