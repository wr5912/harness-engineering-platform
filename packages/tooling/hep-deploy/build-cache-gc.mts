import { execFile } from 'node:child_process'
import { request } from 'node:http'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { composeProcessEnvironment } from '../../host/hep-context/contracts/docker-process-environment.ts'

const execute = promisify(execFile)
const retentionHours = 7 * 24
const cacheId = /^[a-z0-9]{25}$/
const builderStateVolume = /^buildx_buildkit_[a-z0-9_.-]+_state$/i
const limit = 32 * 1024 * 1024

type CacheRecord = {
  id: string
  parents: string[]
  type: string
  shared: boolean
  mutable: boolean
  inUse: boolean
  bytes: number
  createdAt: string
  lastUsedAt: string | null
}
type Options = { apply?: boolean; ids?: string[] }
type PlanOptions = { ids?: string[]; reviewed?: CacheRecord[] }
type Retained = { id: string; reason: string }
type BuildxRecord = { ID: string; Parents?: string[] | null; Type: string; Reclaimable: boolean; Shared: boolean; Mutable: boolean }
type EngineRecord = { ID: string; Type: string; InUse: boolean; Shared: boolean; Size: number; CreatedAt: string; LastUsedAt?: string | null }

function retentionReason(record: CacheRecord, selected: Set<string> | undefined, cutoff: number, review?: Map<string, CacheRecord>) {
  if (selected && !selected.has(record.id)) return '未选中该缓存'
  if (record.type !== 'regular' || record.mutable) return '缓存类型或可变状态须保留'
  if (record.inUse || record.shared) return '构建或镜像仍在使用'
  if (!selected && !(record.lastUsedAt && Date.parse(record.lastUsedAt) < cutoff)) return '最近仍有使用或使用时间不可核实'
  if (review) {
    const prior = review.get(record.id)
    if (!prior || record.createdAt !== prior.createdAt || record.lastUsedAt !== prior.lastUsedAt) return '回收前状态已变化或未复核'
  }
}

export function planBuildCache(records: CacheRecord[], { ids, reviewed }: PlanOptions, now = Date.now()) {
  if (ids?.some(id => !cacheId.test(id))) throw Error('构建缓存须使用完整 BuildKit ID')
  const indexed = new Map(records.map(record => [record.id, record]))
  if (indexed.size !== records.length) throw Error('Docker 构建缓存目录含重复 ID')
  const selected = ids ? new Set(ids) : undefined
  const review = reviewed ? new Map(reviewed.map(record => [record.id, record])) : undefined
  const cutoff = now - retentionHours * 3_600_000
  const retained = new Map<string, string>()
  for (const record of records) {
    const reason = retentionReason(record, selected, cutoff, review)
    if (reason) retained.set(record.id, reason)
  }
  // Map 迭代会访问后续添加的条目。由保留记录向上追溯，保护整条缓存依赖链。
  for (const id of retained.keys()) {
    for (const parent of indexed.get(id)!.parents) {
      if (indexed.has(parent) && !retained.has(parent)) retained.set(parent, '保留的缓存仍依赖该层')
    }
  }
  const skipped: Retained[] = [...(selected ?? [])].filter(id => !indexed.has(id)).map(id => ({ id, reason: '本机构建缓存目录无此 ID' }))
  return { candidates: records.filter(record => !retained.has(record.id)),
    retained: [...retained].map(([id, reason]) => ({ id, reason })), skipped }
}

function engineCache(socketPath: string) {
  return new Promise<EngineRecord[]>((resolve, reject) => {
    const req = request({ socketPath, path: '/system/df?type=build-cache', method: 'GET', timeout: 30_000 }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(Error('Docker 构建缓存清单读取失败：HTTP ' + response.statusCode))
        return
      }
      const parts: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > limit) response.destroy(Error('Docker 构建缓存清单超过读取限制'))
        else parts.push(chunk)
      })
      response.once('error', reject)
      response.once('end', () => {
        try {
          const { BuildCache } = JSON.parse(Buffer.concat(parts).toString('utf8'))
          if (!Array.isArray(BuildCache) && BuildCache !== null) throw Error('Docker 构建缓存清单格式无效')
          resolve(BuildCache ?? [])
        } catch (error) { reject(error) }
      })
    })
    req.once('timeout', () => req.destroy(Error('Docker 构建缓存清单读取超时')))
    req.once('error', reject)
    req.end()
  })
}

function dockerOnLocalSocket() {
  const endpoint = process.env.DOCKER_HOST || 'unix:///var/run/docker.sock'
  const socketPath = endpoint.slice('unix://'.length)
  if (!endpoint.startsWith('unix://') || !isAbsolute(socketPath)) throw Error('构建缓存回收需要本地 Docker 套接字')
  const docker = (args: string[], timeout = 30_000) => execute('docker', ['--host', endpoint, ...args], {
    env: composeProcessEnvironment(), timeout, maxBuffer: limit,
  })
  return { docker, socketPath }
}

function cacheRecords(buildx: BuildxRecord[], engine: EngineRecord[]) {
  const metadata = new Map(engine.map(record => [record.ID, record]))
  if (metadata.size !== buildx.length || metadata.size !== engine.length) throw Error('Docker 与本机构建器的缓存清单有变化，请重试')
  return buildx.map(record => {
    const { ID, Parents, Type, Reclaimable, Mutable, Shared } = record
    const row = metadata.get(ID)
    if (!cacheId.test(ID) || !row || typeof Reclaimable !== 'boolean' || typeof Mutable !== 'boolean' || typeof Shared !== 'boolean'
      || typeof row.InUse !== 'boolean' || typeof row.Shared !== 'boolean' || row.Type !== Type
      || !Number.isFinite(Date.parse(row.CreatedAt)) || !Number.isSafeInteger(row.Size)
      || (Parents != null && (!Array.isArray(Parents) || !Parents.every(id => cacheId.test(id))))) {
      throw Error('Docker 构建缓存记录读取不完整')
    }
    return { id: ID, parents: Parents ?? [], type: Type, mutable: Mutable, inUse: row.InUse || !Reclaimable, shared: Shared || row.Shared,
      createdAt: row.CreatedAt, lastUsedAt: row.LastUsedAt ?? null, bytes: row.Size }
  })
}

export async function runBuildCacheGc(options: Options = {}) {
  const { docker, socketPath } = dockerOnLocalSocket()
  const [{ stdout: builder }, { stdout: volumes }] = await Promise.all([
    docker(['buildx', 'inspect', 'default']),
    docker(['volume', 'ls', '--filter', 'dangling=true', '--format', '{{.Name}}']),
  ])
  if (!/^Driver:\s+docker\s*$/m.test(builder)) throw Error('无法确认本地默认 Docker 构建器')
  const retainedStateVolumes = volumes.trim().split('\n').filter(name => builderStateVolume.test(name))
    .map(name => ({ name, reason: '构建器状态卷可跨构建器重建复用，须核对退役和保留记录' }))
  const load = async () => {
    const [{ stdout }, engine] = await Promise.all([
      docker(['buildx', 'du', '--builder', 'default', '--format', '{{json .}}']), engineCache(socketPath),
    ])
    return cacheRecords(stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), engine)
  }
  const plan = planBuildCache(await load(), options)
  const result = { mode: options.apply ? 'apply' : 'dry-run', builder: 'default', ...plan, retainedStateVolumes,
    deleted: [] as string[], failed: [] as Retained[] }
  if (!options.apply || !plan.candidates.length) return result
  const latest = planBuildCache(await load(), { ...options, reviewed: plan.candidates })
  const targets = latest.candidates.map(record => record.id)
  const selected = new Set(targets)
  for (const { id } of plan.candidates) if (!selected.has(id)) result.skipped.push({ id, reason: '回收前状态已变化' })
  if (!targets.length) return result
  // 原生 BuildKit 再核对活动引用。限定完整 ID，避免并发新增的缓存进入回收。
  const filters = ['--filter', 'id~=^(' + targets.join('|') + ')$', '--filter', 'type=regular',
    ...(options.ids ? [] : ['--filter', 'until=' + retentionHours + 'h'])]
  try { await docker(['buildx', 'prune', '--builder', 'default', '--force', ...filters], 300_000) }
  catch { result.failed.push(...targets.map(id => ({ id, reason: 'BuildKit 回收命令异常，请核对实际删除结果' }))) }
  const remaining = new Set((await load()).map(record => record.id))
  result.deleted = targets.filter(id => !remaining.has(id))
  for (const id of targets) if (remaining.has(id)) result.skipped.push({ id, reason: 'BuildKit 仍保留该记录' })
  return result
}
