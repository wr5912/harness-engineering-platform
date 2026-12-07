import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadEnvironment } from '../env/config.mts'
import { instanceStateRoot } from '../paths.mts'

type Registration = Record<string, any>
export type InstanceRegistrationReader = {
  list(name?: string): Promise<Registration[]>
  check(): Promise<void>
}
const instanceName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function postgresInstanceRegistry(programRoot: string): boolean {
  return loadEnvironment({ root: programRoot }).HEP_INSTANCE_PG_ENABLED.value === true
}

export function postgresBusinessControl(programRoot: string): boolean {
  return loadEnvironment({ root: programRoot }).HEP_BUSINESS_CONTROL_PG_ENABLED.value === true
}

async function postgresRegistry(programRoot: string) {
  const url = loadEnvironment({ root: programRoot }).HEP_DATABASE_URL_FILE.value
  if (typeof url !== 'string' || !url) throw new Error('缺少 PostgreSQL 实例登记连接文件')
  const moduleUrl = pathToFileURL(join(programRoot, 'platform/store/instances.mts')).href
  const registry = await import(moduleUrl) as typeof import('./instances.mts')
  return { url, registry }
}

async function query(programRoot: string, dataRoot: string, name?: string): Promise<Registration[]> {
  const { url, registry } = await postgresRegistry(programRoot)
  const records = await registry.listInstances(dataRoot, url, name)
  return records.map(row => row.payload)
}

async function legacyRegistration(directory: string, name: string): Promise<Registration | null> {
  try {
    return JSON.parse(await readFile(join(directory, name, 'instance.json'), 'utf8'))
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

export async function listInstanceRegistrations(programRoot: string, dataRoot: string, reader?: InstanceRegistrationReader): Promise<Registration[]> {
  if (postgresInstanceRegistry(programRoot)) return reader ? reader.list() : query(programRoot, dataRoot)
  const root = instanceStateRoot(dataRoot)
  const names = await readdir(root, { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const candidates = names.filter(entry => entry.isDirectory() && instanceName.test(entry.name))
  const records = await Promise.all(candidates.map(async entry => {
    const record = await legacyRegistration(root, entry.name)
    return record && (record.name === undefined ? { ...record, name: entry.name } : record)
  }))
  return records.filter((record): record is Registration => record !== null)
}

export async function savePostgresInstanceRegistration(programRoot: string, dataRoot: string, record: Registration) {
  if (!postgresInstanceRegistry(programRoot)) throw new Error('当前工作区仍使用文件实例登记')
  const { url, registry } = await postgresRegistry(programRoot)
  return registry.saveInstance(dataRoot, url, record)
}

export async function checkInstanceRegistrationAvailable(programRoot: string, dataRoot: string, reader?: InstanceRegistrationReader) {
  if (!postgresInstanceRegistry(programRoot)) return
  try {
    if (reader) return await reader.check()
    const { url, registry } = await postgresRegistry(programRoot)
    await registry.checkInstanceDatabase(dataRoot, url)
  } catch (error) {
    throw Object.assign(new Error('数据服务不可用，实例管理操作暂停', { cause: error }), { code: 'postgres_unavailable' })
  }
}
