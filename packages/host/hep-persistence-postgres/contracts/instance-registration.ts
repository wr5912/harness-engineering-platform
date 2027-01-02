import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requireInstalledPostgresConfiguration } from '../../hep-context/contracts/environment.ts'
import { instanceStateRoot } from '../../hep-context/contracts/paths.ts'
import { programPackageEntry } from '../../hep-context/contracts/program-io.ts'

type Registration = Record<string, any>
export type InstanceRegistrationReader = {
  list(name?: string): Promise<Registration[]>
  hasInstances?(): Promise<boolean>
  check(): Promise<void>
}
const instanceName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function postgresInstanceRegistry(programRoot: string): boolean {
  return requireInstalledPostgresConfiguration(programRoot).HEP_INSTANCE_PG_ENABLED.value === true
}

type InstanceProgramBackends = {
  database: Pick<typeof import('./instance-database.ts'), 'listInstances' | 'checkInstanceDatabase'>
    & Partial<Pick<typeof import('./instance-database.ts'), 'hasInstances'>>
  registry: ReturnType<typeof import('@harness-engineering-platform/hep-instances/postgres-registry').createPostgresRegistry>
}

const backendEntries = {
  database: ['hep-persistence-postgres', './instance-database', './contracts/instance-database.ts'],
  registry: ['hep-instances', './postgres-registry', './contracts/postgres-registry.ts'],
} as const

export async function loadProgramInstanceBackend<Backend extends keyof InstanceProgramBackends>(
  programRoot: string, backend: Backend,
  { requireDeclaredEntry = false }: { requireDeclaredEntry?: boolean } = {},
): Promise<InstanceProgramBackends[Backend]> {
  const [packageName, specifier, target] = backendEntries[backend]
  const { file, declared } = programPackageEntry(programRoot, {
    owner: join('packages/host', packageName), specifier, target,
    historical: 'packages/tooling/hep-deploy/platform-support/store/instances.mts', label: '实例登记',
  }, requireDeclaredEntry)
  const entry = await import(pathToFileURL(file).href)
  return declared && backend === 'registry' ? entry.createPostgresRegistry(programRoot) : entry
}

function requiredPostgresUrl(programRoot: string) {
  const url = requireInstalledPostgresConfiguration(programRoot).HEP_DATABASE_URL_FILE.value
  if (typeof url !== 'string' || !url) throw new Error('缺少 PostgreSQL 实例登记连接文件')
  return url
}

async function query(programRoot: string, dataRoot: string, name?: string): Promise<Registration[]> {
  const url = requiredPostgresUrl(programRoot)
  const database = await loadProgramInstanceBackend(programRoot, 'database')
  const records = await database.listInstances(dataRoot, url, name)
  return records.map(row => row.payload)
}

async function legacyRegistration(directory: string, name: string): Promise<Registration | null> {
  const file = join(directory, name, 'instance.json')
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`实例登记不是对象：${file}`)
    return value as Registration
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function readInstanceRegistration(programRoot: string, dataRoot: string, name: string): Promise<Registration | null> {
  if (!instanceName.test(name)) throw new Error('实例名无效')
  if (postgresInstanceRegistry(programRoot)) return (await query(programRoot, dataRoot, name))[0] ?? null
  return legacyRegistration(instanceStateRoot(dataRoot), name)
}

type RegistrationEntry = { name: string; payload: Registration }

export async function listInstanceRegistrationEntries(programRoot: string, dataRoot: string,
  { reader, unreadableFile }: { reader?: InstanceRegistrationReader; unreadableFile?: (path: string) => void } = {}): Promise<RegistrationEntry[]> {
  if (postgresInstanceRegistry(programRoot)) {
    const records = await (reader ? reader.list() : query(programRoot, dataRoot))
    return records.map(payload => ({ name: payload.name, payload }))
  }
  const root = instanceStateRoot(dataRoot)
  const names = await readdir(root, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const candidates = names.filter(entry => entry.isDirectory() && instanceName.test(entry.name))
  const records = await Promise.all(candidates.map(async ({ name }) => {
    try {
      const payload = await legacyRegistration(root, name)
      return payload && { name, payload }
    } catch (error) {
      if (!unreadableFile) throw error
      unreadableFile(join(root, name, 'instance.json'))
      return null
    }
  }))
  return records.filter((record): record is RegistrationEntry => record !== null)
}

export async function listInstanceRegistrations(programRoot: string, dataRoot: string, reader?: InstanceRegistrationReader): Promise<Registration[]> {
  const entries = await listInstanceRegistrationEntries(programRoot, dataRoot, { reader })
  return entries.map(({ name, payload }) => payload.name === undefined ? { ...payload, name } : payload)
}

export async function hasPostgresInstanceRegistrations(programRoot: string, dataRoot: string, reader?: InstanceRegistrationReader) {
  if (reader) return reader.hasInstances ? reader.hasInstances() : (await reader.list()).length > 0
  const url = requiredPostgresUrl(programRoot)
  const database = await loadProgramInstanceBackend(programRoot, 'database')
  return database.hasInstances ? database.hasInstances(dataRoot, url) : (await database.listInstances(dataRoot, url)).length > 0
}

export async function savePostgresInstanceRegistration(programRoot: string, dataRoot: string, record: Registration) {
  if (!postgresInstanceRegistry(programRoot)) throw new Error('当前工作区仍使用文件实例登记')
  const url = requiredPostgresUrl(programRoot)
  const registry = await loadProgramInstanceBackend(programRoot, 'registry')
  return registry.saveInstance(dataRoot, url, record)
}

export async function checkInstanceRegistrationAvailable(programRoot: string, dataRoot: string, reader?: InstanceRegistrationReader) {
  if (!postgresInstanceRegistry(programRoot)) return
  try {
    if (reader) return await reader.check()
    const url = requiredPostgresUrl(programRoot)
    const database = await loadProgramInstanceBackend(programRoot, 'database')
    await database.checkInstanceDatabase(dataRoot, url)
  } catch (error) {
    throw Object.assign(new Error('数据服务不可用，实例管理操作暂停', { cause: error }), { code: 'postgres_unavailable' })
  }
}
