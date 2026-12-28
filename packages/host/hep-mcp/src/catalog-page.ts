import { randomUUID } from 'node:crypto'
import type { CompositionConfig, CompositionEntry } from '../contracts/composition-catalog.ts'

function compositionSummary(config: CompositionConfig) {
  return {
    toolName: config.toolName, title: [...config.title].slice(0, 120).join(''),
    connectionId: config.connectionId, kind: config.kind, workflow: config.workflow, engine: config.engine,
  }
}

export function entrySummary(entry: CompositionEntry) {
  return {
    id: entry.id, draft: entry.draft && compositionSummary(entry.draft),
    published: entry.published && { ...compositionSummary(entry.published), publishedAt: entry.published.publishedAt },
    publishedVersionId: entry.publishedVersionId,
  }
}

const sections = ['compositions', 'connections'] as const
type Scope = { section: typeof sections[number]; idPrefix?: string }
type Item = { id: string } & Record<string, unknown>
type Snapshot = { scope: Scope; items: Item[]; created: number }
const pageBytes = 7800
const snapshotLifetime = 5 * 60 * 1000

type PageRequest = Record<string, any>
type CatalogReader = (scope: Scope) => Item[]
type CatalogPosition = { id: string; offset: number; snapshot: Snapshot }

function createSnapshot(request: PageRequest, read: CatalogReader, now: number): CatalogPosition {
  const section = request.section ?? 'compositions'
  if (!sections.includes(section)) throw new Error('未知目录分区')
  const { idPrefix } = request
  if (idPrefix !== undefined && (typeof idPrefix !== 'string' || idPrefix.length > 120)) throw new Error('目录 ID 前缀无效')
  const scope = { section, idPrefix }
  const items = read(scope).sort((left, right) => left.id.localeCompare(right.id, 'en'))
  return { id: randomUUID(), offset: 0, snapshot: { scope, items, created: now } }
}

function continueSnapshot(request: PageRequest, snapshots: Map<string, Snapshot>): CatalogPosition {
  const parsed = typeof request.cursor === 'string' && /^([a-f0-9-]{36}):(\d+)$/.exec(request.cursor)
  if (!parsed) throw new Error('目录游标无效或已过期，请按原筛选重新开始')
  const [, id, cursorOffset] = parsed
  const snapshot = snapshots.get(id)
  if (!snapshot) throw new Error('目录游标无效或已过期，请按原筛选重新开始')
  for (const key of ['section', 'idPrefix'] as const) {
    if (request[key] !== undefined && request[key] !== snapshot.scope[key]) throw new Error('目录游标与当前查询范围不一致')
  }
  const offset = Number(cursorOffset)
  if (!Number.isSafeInteger(offset) || offset < 1 || offset >= snapshot.items.length) throw new Error('目录游标偏移无效')
  return { id, offset, snapshot }
}

function buildPage({ id, offset, snapshot }: CatalogPosition, limit: number) {
  const result: { section: Scope['section']; as_of: string; items: Item[]; nextCursor?: string } = {
    section: snapshot.scope.section, as_of: new Date(snapshot.created).toISOString(), items: [],
  }
  let bytes = Buffer.byteLength(JSON.stringify(result)) + 80
  for (let i = offset; i < Math.min(offset + limit, snapshot.items.length); i++) {
    const size = Buffer.byteLength(JSON.stringify(snapshot.items[i])) + 1
    if (bytes + size > pageBytes) break
    bytes += size
    result.items.push(snapshot.items[i])
  }
  const next = offset + result.items.length
  if (next < snapshot.items.length) {
    if (next === offset) throw new Error('目录单项超出回执预算，请按 ID 读取')
    result.nextCursor = `${id}:${next}`
  }
  return result
}

export function createCatalogPager() {
  const snapshots = new Map<string, Snapshot>()
  return (request: PageRequest, read: CatalogReader) => {
    if (request.compositionId !== undefined) throw new Error('按编排 ID 查询请使用编排详情入口')
    const now = Date.now()
    for (const [id, snapshot] of snapshots) if (now - snapshot.created >= snapshotLifetime) snapshots.delete(id)
    const limit = request.limit ?? 20
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('目录页大小必须为 1 至 50')
    const position = request.cursor !== undefined ? continueSnapshot(request, snapshots) : createSnapshot(request, read, now)
    const result = buildPage(position, limit)
    if (result.nextCursor) {
      const { id, snapshot } = position
      if (!snapshots.has(id) && snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value!)
      snapshots.set(id, snapshot)
    }
    return result
  }
}
