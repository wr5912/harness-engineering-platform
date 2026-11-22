import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadEnvironment } from '../env/config.mts'
import { defaultAssetRoot, defaultProgramRoot, workspaceLocalPath } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { withGcAudit } from './gc-audit.mts'
import { planDocker, removeDocker, type DockerCandidate } from './gc-docker.mts'
import { postgresRunReferences, releaseLocks, runReferences, runtimeSelections } from './gc-references.mts'
import { listInstanceRegistrations } from './registration.mts'

type Roots = { programRoot: string; dataRoot: string; controlRoot?: string }
type GcOptions = Roots & { apply?: boolean; now?: number }

function localRoots(programRoot: string, dataRoot: string, controlRoot?: string): Roots {
  const parent = dirname(programRoot)
  const control = controlRoot ?? (existsSync(join(parent, '.hep-lab/sources.json')) ? parent : undefined)
  return { programRoot: realpathSync(programRoot), dataRoot: realpathSync(dataRoot), ...(control ? { controlRoot: realpathSync(control) } : {}) }
}

function workspace(dataRoot: string) {
  const path = join(dataRoot, 'workspace.json')
  if (!existsSync(path) || realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error('GC 需要实体 workspace.json 核对工作区归属')
  return workspaceIdentity(dataRoot).id
}

export async function runGc(options: GcOptions) {
  const roots = localRoots(options.programRoot, options.dataRoot, options.controlRoot)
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
  const control = (path: string) => controlRoot ? [join(controlRoot, '.hep-lab', path)] : []
  return {
    ephemeral: [local('tmp'), program('tmp')],
    evidence: [join(dataRoot, 'evolution/evidence'), local('test-evidence'), ...control('evidence')],
    run: [join(dataRoot, 'evolution/runs'), workspaceLocalPath(join(dataRoot, 'mcp'), 'runs'), local('evaluation-staging')],
    release: [local('artifacts', 'agent-deployments'), ...control('releases')],
    image: [program('runtime-images'), local('runtime-images')],
    backup: [program('backups'), program('deploy-updates'), program('deploy-relocations'), local('backups')],
    lkg: [local('artifacts', 'mcp-contracts')],
    audit: [local('gc-runs'), ...control('state/gc-runs')],
  }
}

function directoryUsage(path: string, seen: Set<string>, warnings: string[]): { files: number; bytes: number } {
  const result = { files: 0, bytes: 0 }
  if (!existsSync(path)) return result
  try {
    const stat = lstatSync(path)
    const key = `${stat.dev}:${stat.ino}`
    if (stat.isSymbolicLink() || realpathSync(path) !== path) return result
    if (seen.has(key)) return result
    seen.add(key)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) {
        const child = directoryUsage(join(path, entry), seen, warnings)
        result.files += child.files
        result.bytes += child.bytes
      }
    } else if (stat.isFile()) return { files: 1, bytes: stat.size }
  } catch { warnings.push(`无法读取存储统计路径：${path}`) }
  return result
}

export function storageReport(options: Roots & { warnBytes?: number }) {
  const roots = localRoots(options.programRoot, options.dataRoot, options.controlRoot)
  const configured = loadEnvironment({ root: roots.programRoot }).HEP_STORAGE_WARN_BYTES?.value
  const warnBytes = options.warnBytes ?? (typeof configured === 'number' ? configured : undefined)
  if (warnBytes !== undefined && (!Number.isSafeInteger(warnBytes) || warnBytes <= 0)) throw Error('容量阈值须为正整数字节数')
  const warnings: string[] = [], seen = new Set<string>()
  const classes = Object.fromEntries(Object.entries(retentionPaths(roots)).map(([name, paths]) => {
    const stats = paths.map(path => directoryUsage(path, seen, warnings))
    return [name, { files: stats.reduce((sum, row) => sum + row.files, 0), bytes: stats.reduce((sum, row) => sum + row.bytes, 0) }]
  }))
  const totalBytes = Object.values(classes).reduce((sum, row) => sum + row.bytes, 0)
  if (warnBytes !== undefined && totalBytes > warnBytes) warnings.push(`已统计逻辑容量 ${totalBytes} B 超过阈值 ${warnBytes} B`)
  return { workspace: workspaceIdentity(roots.dataRoot).id, measurement: 'logical-file-bytes', classes, totalBytes, warnBytes: warnBytes ?? null, warnings }
}

async function main(args: string[]) {
  const [command, ...rest] = args
  const { values } = parseArgs({ args: rest, options: { root: { type: 'string' }, 'data-root': { type: 'string' }, 'control-root': { type: 'string' },
    'warn-bytes': { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help || !command || ['--help', '-h'].includes(command)) {
    console.log('用法：hep gc [--dry-run | --apply] [--root 程序根] [--data-root 数据根]\nhep doctor storage [--warn-bytes 字节数] [--data-root 数据根]')
    return
  }
  const roots = { programRoot: resolve(values.root ?? defaultProgramRoot()), dataRoot: resolve(values['data-root'] ?? defaultAssetRoot()),
    ...(values['control-root'] ? { controlRoot: resolve(values['control-root']) } : {}) }
  if (command === 'storage' && !values.apply && !values['dry-run']) {
    console.log(JSON.stringify(storageReport({ ...roots, warnBytes: values['warn-bytes'] === undefined ? undefined : Number(values['warn-bytes']) }), null, 2))
  } else if (command === 'gc' && !values['warn-bytes'] && !(values.apply && values['dry-run'])) {
    const result = await runGc({ ...roots, apply: values.apply })
    console.log(JSON.stringify(result, null, 2))
    if (result.failed.length) process.exitCode = 1
  } else throw Error('使用 hep gc [--dry-run | --apply] 或 hep doctor storage')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error(`hep storage: ${(error as Error).message}`); process.exitCode = 2 }
}
