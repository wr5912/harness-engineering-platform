import { existsSync, lstatSync, readdirSync, realpathSync, statfsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { requireLayout, requirePlatformLayout } from '@harness-engineering-platform/hep-context/directory-layout'
import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { isHepLabRoot, workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { withGcAudit } from './gc-audit.mts'
import { planDocker, removeDocker, type DockerCandidate } from './gc-docker.mts'
import { releaseLocks, runReferences, runtimeSelections } from './gc-references.mts'
import { postgresRunReferences } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-references'
import { listInstanceRegistrations } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'

type Roots = { programRoot: string; dataRoot: string; controlRoot?: string }
type GcOptions = Roots & { apply?: boolean; now?: number }

function localRoots(programRoot: string, dataRoot: string, controlRoot?: string): Roots {
  const parent = dirname(programRoot)
  const control = controlRoot ?? (isHepLabRoot(parent) ? parent : undefined)
  return { programRoot: realpathSync(programRoot), dataRoot: realpathSync(dataRoot), ...(control ? { controlRoot: realpathSync(control) } : {}) }
}

function workspace(dataRoot: string) {
  const path = join(dataRoot, 'workspace.json')
  if (!existsSync(path) || realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error('GC 需要实体 workspace.json 核对工作区归属')
  return workspaceIdentity(dataRoot).id
}

export async function runGc(options: GcOptions) {
  const control = requirePlatformLayout(options.programRoot, options.dataRoot)
  if (options.controlRoot && resolve(options.controlRoot) !== control) throw Error('清理控制仓须与程序和数据根属于同一工作区')
  requireLayout(control)
  const roots = localRoots(options.programRoot, options.dataRoot, control)
  const configuredRoot = loadEnvironment({ root: roots.programRoot }).HEP_DATA_ROOT?.value
  if (typeof configuredRoot === 'string' && isAbsolute(configuredRoot) && realpathSync(configuredRoot) !== roots.dataRoot) {
    throw Error('清理数据根与安装级 HEP_DATA_ROOT 不一致')
  }
  const workspaceId = workspace(roots.dataRoot), now = options.now ?? Date.now(), apply = options.apply === true
  const collect = async () => {
    const registered = await listInstanceRegistrations(roots.programRoot, roots.dataRoot)
    const images = registered.flatMap(row => [row.image_id, row.image_tag].filter((value): value is string => typeof value === 'string'))
    const pgRuns = await postgresRunReferences(roots.programRoot, roots.dataRoot)
    return planDocker({ workspace: workspaceId, dataRoot: roots.dataRoot, now, registrations: new Set(registered.map(row => row.name)),
      references: [...images, ...runtimeSelections(roots.dataRoot), ...pgRuns, ...runReferences(roots.dataRoot), ...releaseLocks(roots.programRoot, roots.controlRoot)] })
  }
  const source = { ...roots, scope: `${workspaceId}:docker`, apply }
  let candidates: DockerCandidate[]
  try { candidates = await collect() } catch (error) {
    return withGcAudit({ ...source, candidates: [] }, async () => { throw error })
  }
  return withGcAudit({ ...source, candidates }, async () => {
    const deleted: { kind: string; id: string }[] = []
    const failed: { kind: string; id: string; error: string }[] = []
    for (const item of apply ? candidates : []) {
      const { kind, id } = item
      try {
        const current = await collect()
        if (!current.some(row => row.kind === kind && row.id === id && row.created === item.created)) throw Error('归属、保留期或引用已经变化')
        removeDocker(item, workspaceId)
        deleted.push({ kind, id })
      } catch (error) { failed.push({ kind, id, error: error instanceof Error ? error.message : '删除失败' }) }
    }
    // Docker 共享层和存储驱动无法按候选可靠归属已释放字节。
    return { mode: apply ? 'apply' : 'dry-run', workspace: workspaceId, candidates, deleted, failed, removedBytes: 0 }
  })
}

function retentionPaths({ programRoot, dataRoot, controlRoot }: Roots) {
  const local = (...path: string[]) => workspaceLocalPath(dataRoot, ...path)
  const program = (...path: string[]) => workspaceLocalPath(programRoot, ...path)
  const control = (path: string) => controlRoot ? ['.hep', '.hep-lab'].map(base => join(controlRoot, base, path)) : []
  return {
    ephemeral: [local('tmp'), program('tmp'), ...(controlRoot ? [join(controlRoot, '.tmp')] : [])],
    evidence: [join(dataRoot, 'evolution/evidence'), local('browser-inspections'), local('test-evidence'), ...control('evidence')],
    run: [join(dataRoot, 'evolution/runs'), workspaceLocalPath(dataRoot, 'mcp', 'runs'), local('evaluation-staging')],
    release: [local('artifacts', 'agent-deployments'), ...control('releases')],
    image: [program('runtime-images'), local('artifacts', 'runtime-images')],
    backup: [program('backups'), program('deploy-updates'), program('deploy-relocations'), local('backups')],
    lkg: [local('artifacts', 'mcp-contracts')],
    audit: [local('gc-runs'), ...control('state/gc-runs')],
    operation: control('operations'),
  }
}

function directoryUsage(path: string, seen: Set<string>, warnings: string[], root = true): { files: number; bytes: number } {
  const result = { files: 0, bytes: 0 }
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || (root || stat.isDirectory()) && realpathSync.native(path) !== path) return result
    const key = `${stat.dev}:${stat.ino}`
    if (seen.has(key)) return result
    seen.add(key)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) {
        const child = directoryUsage(join(path, entry), seen, warnings, false)
        result.files += child.files
        result.bytes += child.bytes
      }
    } else if (stat.isFile()) return { files: 1, bytes: stat.size }
  } catch { warnings.push(`无法读取存储统计路径：${path}`) }
  return result
}

function capacityPaths(paths: string[], warnings: string[]) {
  const filesystems = new Map<number, { paths: string[]; availableBytes: number; availableInodes: number | null }>()
  for (const path of new Set(paths)) {
    try {
      const root = lstatSync(path, { throwIfNoEntry: false })
      if (!root?.isDirectory() || realpathSync.native(path) !== path) continue
      const fs = statfsSync(path)
      const volume = filesystems.get(root.dev) ?? { paths: [], availableBytes: fs.bsize * fs.bavail, availableInodes: fs.files > 0 ? fs.ffree : null }
      volume.paths.push(path)
      filesystems.set(root.dev, volume)
    } catch { warnings.push(`无法读取文件系统容量：${path}`) }
  }
  return [...filesystems.values()]
}

export function storageReport(options: Roots & { warnBytes?: number }) {
  const roots = localRoots(options.programRoot, options.dataRoot, options.controlRoot)
  const configured = loadEnvironment({ root: roots.programRoot }).HEP_STORAGE_WARN_BYTES?.value
  const warnBytes = options.warnBytes ?? (typeof configured === 'number' ? configured : undefined)
  if (warnBytes !== undefined && (!Number.isSafeInteger(warnBytes) || warnBytes <= 0)) throw Error('容量阈值须为正整数字节数')
  const warnings: string[] = [], seen = new Set<string>()
  const pathsByClass = retentionPaths(roots)
  const classes = Object.fromEntries(Object.entries(pathsByClass).map(([name, paths]) => {
    const stats = paths.map(path => directoryUsage(path, seen, warnings))
    return [name, { files: stats.reduce((sum, row) => sum + row.files, 0), bytes: stats.reduce((sum, row) => sum + row.bytes, 0) }]
  }))
  const totalBytes = Object.values(classes).reduce((sum, row) => sum + row.bytes, 0)
  if (warnBytes !== undefined && totalBytes > warnBytes) warnings.push(`已统计逻辑容量 ${totalBytes} B 超过阈值 ${warnBytes} B`)
  const filesystems = capacityPaths([roots.programRoot, roots.dataRoot, ...(roots.controlRoot ? [roots.controlRoot] : []), ...pathsByClass.operation], warnings)
  return { workspace: workspaceIdentity(roots.dataRoot).id, measurement: 'logical-file-bytes', classes, totalBytes, filesystems, warnBytes: warnBytes ?? null, warnings }
}
