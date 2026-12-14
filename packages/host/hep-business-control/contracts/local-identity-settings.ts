type LocalIdentitySettings = {
  audience?: string
  subjects?: readonly { id: string; credentialRef: string; credentialVersion: string; kind?: 'human' | 'service' }[]
}

const isIdentifier = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)
const only = (obj: object, keys: string[]) => Object.keys(obj).every(key => keys.includes(key))

export function localSdkMachineSubject(settings: LocalIdentitySettings | undefined, audience: string, subjectId: string) {
  if (settings?.audience !== audience) return
  return settings.subjects?.find(row => row.id === subjectId && row.kind === 'service')
}

export function validLocalIdentitySettings(settings: LocalIdentitySettings): boolean {
  if (!only(settings, ['audience', 'subjects']) || typeof settings.audience !== 'string' || !/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(settings.audience)
    || !Array.isArray(settings.subjects) || !settings.subjects.length || settings.subjects.length > 64) return false
  const refs = new Set<string>(), subjects = new Set<string>()
  for (const row of settings.subjects) {
    if (!row || !only(row, ['id', 'credentialRef', 'credentialVersion', 'kind']) || !isIdentifier(row.id) || !isIdentifier(row.credentialVersion)
      || (row.kind !== undefined && row.kind !== 'human' && row.kind !== 'service')
      || !/^HEP_CONTROL_IDENTITY_[A-Z0-9_]{1,90}$/.test(row.credentialRef)
      || refs.has(row.credentialRef) || subjects.has(row.id)) return false
    refs.add(row.credentialRef)
    subjects.add(row.id)
  }
  return true
}
