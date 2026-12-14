import { externalBusinessAuthorityLocation, externalPostgresAuthorityEntry } from '@harness-engineering-platform/hep-business-control/postgres-authority'

type ExternalStores = {
  'external-invocations': typeof import('@harness-engineering-platform/hep-persistence-postgres/external-invocations')
  'external-management': typeof import('@harness-engineering-platform/hep-persistence-postgres/external-management')
}

export type ExternalPostgresAuthority<Name extends keyof ExternalStores> = { store: ExternalStores[Name]; url: string }

const contracts = {
  'external-invocations': {
    missing: '业务控制 PostgreSQL 缺少外接调用入口',
    methods: ['checkExternalInvocationAuthority', 'readExternalSessionBinding', 'readExternalInvocationStatus', 'runExternalInvocation'],
  },
  'external-management': {
    missing: '业务控制 PostgreSQL 缺少外接管理入口',
    methods: ['readExternalManagement', 'reserveExternalSave', 'settleExternalSave', 'readExternalRegistrations',
      'readExternalManagementReceipt', 'readExternalAuditRecords', 'writeExternalAuditRecord', 'persistExternalManagement'],
  },
} as const

export async function loadExternalPostgresAuthority<Name extends keyof ExternalStores>(
  programRoot: string, name: Name,
): Promise<ExternalPostgresAuthority<Name> | undefined> {
  const location = externalBusinessAuthorityLocation(programRoot)
  if (!location) return
  const contract = contracts[name]
  const { moduleUrl, declared } = externalPostgresAuthorityEntry(location.root, name)
  const store = await import(moduleUrl)
  if (declared && !contract.methods.every(name => typeof store[name] === 'function')) throw new Error(contract.missing)
  return { store, url: location.url }
}
