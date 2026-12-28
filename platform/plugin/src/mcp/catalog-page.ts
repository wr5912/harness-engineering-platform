import { randomUUID } from 'node:crypto'
import type { CompositionConfig, CompositionEntry } from './compositions.ts'

export function compositionSummary(config: CompositionConfig) {
  return {
    toolName: config.toolName, title: [...config.title].slice(0, 120).join(''),
    connectionId: config.connectionId, kind: config.kind, workflow: config.workflow, engine: config.engine,
  }
}

export function entrySummary(entry: CompositionEntry) {
  return {
    id: entry.id, draft: entry.draft && compositionSummary(entry.draft),
    published: entry.published && { ...compositionSummary(entry.published), publishedAt: entry.published.publishedAt },
    publishedVersionId: entry.publishedVersionId, versionCount: entry.versions?.length ?? 0,
  }
}

const sections = ['compositions', 'connections', 'versions'] as const
type Scope = { section: typeof sections[number]; idPrefix?: string; compositionId?: string }
type Item = { id: string } & Record<string, unknown>
type Snapshot = { scope: Scope; items: Item[]; created: number }
const pageBytes = 7800 // 留出助手工具回执外层及上下文提示的空间
const snapshotLifetime = 5 * 60 * 1000

export function createCatalogPager() {
  const snapshots = new Map<string, Snapshot>()
  return (request: Record<string, any>, read: (scope: Scope) => Item[]) => {
    const now = Date.now()
    for (const [id, snapshot] of snapshots) if (now - snapshot.created >= snapshotLifetime) snapshots.delete(id)
    const limit = request.limit ?? 20
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('目录页大小必须为 1 至 50')
    let id: string, offset = 0, snapshot: Snapshot
    if (request.cursor !== undefined) {
      const parsed = typeof request.cursor === 'string' && /^([a-f0-9-]{36}):(\d+)$/.exec(request.cursor)
      const previous = parsed && snapshots.get(parsed[1])
      if (!previous || !parsed) throw new Error('目录游标无效或已过期，请按原筛选重新开始')
      id = parsed[1]; offset = Number(parsed[2]); snapshot = previous
      for (const key of ['section', 'idPrefix', 'compositionId'] as const) {
        if (request[key] !== undefined && request[key] !== snapshot.scope[key]) throw new Error('目录游标与当前查询范围不一致')
      }
      if (!Number.isSafeInteger(offset) || offset < 1 || offset >= snapshot.items.length) throw new Error('目录游标偏移无效')
    } else {
      const section = request.section ?? 'compositions'
      if (!sections.includes(section)) throw new Error('未知目录分区')
      const { idPrefix, compositionId } = request
      if (idPrefix !== undefined && (typeof idPrefix !== 'string' || idPrefix.length > 120)) throw new Error('目录 ID 前缀无效')
      if (section === 'versions' ? typeof compositionId !== 'string' || !compositionId : compositionId !== undefined) throw new Error('请仅在版本分区指定一个编排 ID')
      const scope = { section, idPrefix, compositionId }
      const items = read(scope).sort((left, right) => left.id.localeCompare(right.id, 'en'))
      id = randomUUID(); snapshot = { scope, items, created: now }
    }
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
      if (!snapshots.has(id) && snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value!)
      snapshots.set(id, snapshot)
    }
    return result
  }
}
