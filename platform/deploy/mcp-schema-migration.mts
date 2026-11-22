import { workspaceLocalPath } from '../paths.mts'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { convertLegacyMcpDocument, McpConfigStore, mcpRuntimeCatalogPath } from '../plugin/src/mcp/store.ts'

const configPath = 'mcp/manager.json'
const activeSecret = 'mcp/.local/credentials/credentials.json'
const oldSecret = '.local/credentials/mcp-manager/credentials.json'
const alias = '.local/credentials/mcp-manager.json'
const oldLockAlias = '.local/credentials/mcp-manager.lock'
const paths = [activeSecret, oldSecret, alias, oldLockAlias] as const
const locks = [
  configPath + '.lock', 'mcp/.local/credentials/credentials.lock',
  '.local/credentials/mcp-manager/credentials.lock', 'config/mcp-manager.json.lock',
]
type Artifact = { path: string; bytes: Buffer } | { path: string; target: string }
type Plan = { root: string; original: Buffer; canonical: unknown; retired: Artifact[]; rewrite: boolean }

function lstat(path: string) {
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

function entry(root: string, path: string): Artifact | undefined {
  const parts = path.split('/')
  for (let depth = 1; depth < parts.length; depth++) {
    const folder = join(root, ...parts.slice(0, depth)), state = lstat(folder)
    if (state && !state.isDirectory()) throw new Error(`MCP 路径必须为实体目录：${relative(root, folder)}`)
  }
  const absolute = join(root, path), state = lstat(absolute)
  if (!state) return
  if (state.isFile()) return { path, bytes: readFileSync(absolute) }
  if (state.isSymbolicLink() && (path === alias || path === oldLockAlias)) {
    const target = readlinkSync(absolute)
    const file = path === alias ? 'credentials.json' : 'credentials.lock'
    const allowed = ['mcp/.local/credentials', '.local/credentials/mcp-manager'].map(parent =>
      relative(dirname(absolute), join(root, parent, file)))
    if (allowed.includes(target)) return { path, target }
  }
  throw new Error(`MCP 迁移路径不是普通文件或已知兼容链接：${path}`)
}

function json(artifact: Artifact | undefined, label: string): any {
  try {
    if (!artifact || !('bytes' in artifact)) throw new Error('not a file')
    return JSON.parse(artifact.bytes.toString('utf8'))
  } catch { throw new Error(`MCP ${label}缺失或 JSON 无效`) }
}

/** 新路径的 v1 配置只关联同一布局的凭据。其他已知旧路径登记为待归档对象。 */
export function planMcpSchemaMigration(dataRoot: string): Plan {
  const root = resolve(dataRoot)
  const manager = entry(root, configPath)
  const document = json(manager, '配置')
  const retired = paths.flatMap(path => entry(root, path) ?? [])
  if (retired.some(item => item.path === oldLockAlias && 'bytes' in item) || locks.some(path => lstat(join(root, path)))) {
    throw new Error('MCP 数据正在保存，未迁移')
  }
  if (document?.schemaVersion === 2) {
    new McpConfigStore(root, () => {}).view()
    return { root, original: (manager as { bytes: Buffer }).bytes, canonical: document, retired, rewrite: false }
  }
  if (document?.schemaVersion !== 1) throw new Error('MCP 配置版本不受迁移命令支持')
  const sidecar = retired.find(item => item.path === activeSecret)
  const credentials = !sidecar && !retired.length
    ? { schemaVersion: 1, sharedToken: '', servers: {} }
    : json(sidecar, '当前布局凭据')
  return { root, original: (manager as { bytes: Buffer }).bytes, retired, rewrite: true,
    canonical: convertLegacyMcpDocument(document, credentials) }
}

function same(left: Artifact | undefined, right: Artifact) {
  if (!left) return false
  return 'bytes' in left && 'bytes' in right ? left.bytes.equals(right.bytes)
    : 'target' in left && 'target' in right && left.target === right.target
}

function replace(path: string, payload: string | Buffer, mode = 0o600) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  const fd = openSync(temporary, 'wx', mode)
  try {
    try { writeFileSync(fd, payload); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

export function applyMcpSchemaMigration(plan: Plan) {
  if (!plan.rewrite && !plan.retired.length) return
  const lock = workspaceLocalPath(plan.root, 'mcp-migration.lock')
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
  mkdirSync(lock, { mode: 0o700 })
  try {
    const current = planMcpSchemaMigration(plan.root)
    if (!current.original.equals(plan.original) || current.retired.length !== plan.retired.length
        || plan.retired.some(item => !same(current.retired.find(candidate => candidate.path === item.path), item))) {
      throw new Error('MCP 迁移来源已变化，未覆盖并行修改')
    }
    const recovery = workspaceLocalPath(plan.root, 'mcp-migrations', randomUUID())
    mkdirSync(recovery, { recursive: true, mode: 0o700 })
    const manager = join(plan.root, configPath)
    const backup = join(recovery, configPath)
    const managerMode = lstatSync(manager).mode & 0o777
    const runtime = mcpRuntimeCatalogPath(plan.root)
    const runtimeState = entry(plan.root, relative(plan.root, runtime))
    const runtimeBytes = runtimeState && 'bytes' in runtimeState ? runtimeState.bytes : undefined
    const moved: string[] = []
    let published = false
    let runtimeWritten = false
    try {
      if (plan.rewrite) {
        mkdirSync(dirname(backup), { recursive: true, mode: 0o700 })
        writeFileSync(backup, plan.original, { flag: 'wx', mode: 0o600 })
        replace(manager, JSON.stringify(plan.canonical, null, 2) + '\n')
        published = true
      }
      for (const { path } of plan.retired) {
        const target = join(recovery, path)
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        renameSync(join(plan.root, path), target)
        moved.push(path)
        if (lstatSync(target).isFile()) chmodSync(target, 0o600)
      }
      new McpConfigStore(plan.root, () => {}).prepareRuntimeCatalog()
      runtimeWritten = true
      writeFileSync(join(recovery, 'receipt.json'), JSON.stringify({ status: 'applied',
        paths: [...(published ? [configPath] : []), ...moved] }, null, 2) + '\n', { mode: 0o600 })
      return recovery
    } catch (error) {
      const failures: unknown[] = []
      const restore = (run: () => void) => { try { run() } catch (failure) { failures.push(failure) } }
      if (published) restore(() => replace(manager, plan.original, managerMode))
      for (const path of moved.reverse()) restore(() => renameSync(join(recovery, path), join(plan.root, path)))
      if (runtimeWritten) restore(() => {
        if (runtimeBytes) replace(runtime, runtimeBytes)
        else rmSync(runtime, { force: true })
      })
      if (failures.length) throw new AggregateError(failures, `MCP 迁移回滚未完成，请核对恢复目录：${recovery}`, { cause: error })
      throw error
    }
  } finally { rmSync(lock, { recursive: true, force: true }) }
}

export function mcpSchemaMigrationPaths(plan: Plan) {
  return [...(plan.rewrite ? [configPath] : []), ...plan.retired.map(item => item.path)]
}
