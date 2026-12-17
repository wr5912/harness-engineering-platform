import type { UseReadStore } from '../contracts/postgres-store.ts'
import type { PostgresStore } from '../contracts/raw-store.ts'

type RawStore = Pick<PostgresStore,
  'createStore' | 'createStoreSchemaInspector' | 'readDatabaseUrl'>
type Store = ReturnType<RawStore['createStore']>

type Generation = {
  connectionString: string
  store: Store
  active: Set<Promise<unknown>>
  compatibility?: Promise<void>
  retirement?: Promise<void>
}

function persistenceError(code: string, message: string) {
  return Object.assign(new Error(message), { code })
}

export function createReadPool({ createStore, createStoreSchemaInspector, readDatabaseUrl }: RawStore) {
  const generations = new Set<Generation>()
  let current: Generation | undefined
  let inspectSchema: ReturnType<typeof createStoreSchemaInspector> | undefined
  let closing: Promise<void> | undefined

  function assertOpen() {
    if (closing) throw persistenceError('persistence_closed', '平台持久化服务已卸载。')
  }

  function verifySchema(generation: Generation) {
    inspectSchema ??= createStoreSchemaInspector()
    generation.compatibility ??= inspectSchema(generation.store).then(status => {
      if (status.state !== 'ready') {
        throw persistenceError('postgres_schema_mismatch', 'PostgreSQL 结构与当前程序不兼容，请检查迁移状态。')
      }
    }).finally(() => { generation.compatibility = undefined })
    return generation.compatibility
  }

  function retire(generation: Generation) {
    return generation.retirement ??= Promise.allSettled(generation.active)
      .then(() => generation.store.destroy())
      .finally(() => generations.delete(generation))
  }

  const use: UseReadStore = async (file, read) => {
    assertOpen()
    const connectionString = readDatabaseUrl(file)
    if (current?.connectionString !== connectionString) {
      const previous = current
      current = { connectionString, store: createStore(connectionString, true), active: new Set() }
      generations.add(current)
      if (previous) void retire(previous).catch(() => {})
    }
    const generation = current
    const result = verifySchema(generation).then(() => read(generation.store))
    generation.active.add(result)
    try { return await result } finally { generation.active.delete(result) }
  }

  function close(): Promise<void> {
    return closing ??= Promise.all([...generations].map(retire)).then(() => { current = undefined })
  }

  return { use, close, assertOpen }
}
