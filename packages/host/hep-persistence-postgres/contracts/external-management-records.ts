export type ExternalRuntimeRegistration = {
  id: string
  revision: number
  updatedAt: string
  entryState: 'pending' | 'enabled' | 'disabled'
  bindingDigest: string
  verification?: {
    ok: boolean; bindingDigest: string; adapterVersion: string; observedAt: string; observedVersion?: string
    checks: Array<{ name: string; ok: boolean; detail: string }>
  }
  activation?: { bindingDigest: string; policyDigest: string; activatedAt: string }
  removed: boolean
}

export type ManagementReceipt = { id: string; digest: string; instanceId: string }
