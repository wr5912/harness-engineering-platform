import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-credentials'

export function browserConnectionCredentials(programRoot: string) {
  const environment = loadEnvironment({ root: programRoot })
  const source = environment.HEP_DATABASE_URL_FILE.value
  const reader = environment.HEP_DATABASE_BROWSER_URL_FILE.value
  if (typeof source !== 'string' || !source || typeof reader !== 'string' || !reader) {
    return { state: 'unconfigured' } as const
  }
  try {
    return { state: 'ready', application: readDatabaseUrl(source), browser: readDatabaseUrl(reader) } as const
  } catch {
    return { state: 'invalid' } as const
  }
}
