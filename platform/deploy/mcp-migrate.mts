import { workspaceLocalPath } from '../paths.mts'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { managedState, ownsPort, restoreManagedProcess } from '../lifecycle.mts'
import { readUpdateActivity } from './update.mts'
import { managerHome } from '../manager-home.mts'
import { readCompositions } from '../plugin/src/mcp/compositions.ts'
import { convertLegacyMcpDocument } from '../plugin/src/mcp/store.ts'
import { applyMcpSchemaMigration, hasCanonicalMcpSchema, mcpSchemaMigrationPaths, planMcpSchemaMigration } from './mcp-schema-migration.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { platformAddressArgs } from '../plugin/src/business-control/runtime-address.ts'

type Options = { programRoot: string; dataRoot: string; dryRun?: boolean }
type Move = { from: string; to: string }
type Write = { path: string; body: string }
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
function pathState(path: string) {
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}
function files(root: string): string[] {
  const state = pathState(root)
  if (!state) return []
  return state.isDirectory() ? readdirSync(root).sort().flatMap(name => files(join(root, name))) : [root]
}
const fingerprint = (path: string) => createHash('sha256').update(lstatSync(path).isSymbolicLink() ? 'link:' + readlinkSync(path) : readFileSync(path)).digest('hex')
const originals = 'mcp/.local/migration-originals'
const canonicalManager = 'mcp/manager.json'
const previousManager = 'config/mcp-manager.json'

function requireRealParents(root: string, path: string) {
  const parts = path.split('/')
  for (let index = 1; index < parts.length; index++) {
    const parent = join(root, ...parts.slice(0, index))
    try {
      if (!lstatSync(parent).isDirectory()) throw new Error(`MCP 迁移路径含非实体目录：${relative(root, parent)}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/** 规划只读；定义、私有凭据和运行记录原样迁移，既有固定版本不重写。 */
export function planMcpMigration(dataRoot: string) {
  const root = resolve(dataRoot), moves: Move[] = [], writes: Write[] = []
  if (existsSync(join(root, 'mcp/manager.json'))) {
    if (existsSync(join(root, 'config/mcp-manager.json')) || existsSync(join(root, 'config/mcp-compositions.json'))) throw new Error('MCP 新旧配置并存，保留两侧数据，请先核对冲突')
    return { root, moves, writes, complete: true, sources: [] as { path: string; digest: string }[] }
  }
  const move = (from: string, to: string) => {
    if (files(join(root, from)).length || existsSync(join(root, from))) moves.push({ from, to })
  }
  const write = (path: string, value: any) => writes.push({ path, body: typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n' })
  if (!existsSync(join(root, 'config/mcp-manager.json'))) throw new Error('缺少原 MCP 配置，未迁移')
  const oldManager = 'config/mcp-manager.json'
  const oldCredentials = '.local/credentials/mcp-manager/credentials.json'
  const oldAlias = '.local/credentials/mcp-manager.json'
  for (const path of [oldManager, oldCredentials, oldAlias, `${originals}/manager.json`]) requireRealParents(root, path)
  const readLegacy = (path: string) => {
    if (!lstatSync(join(root, path)).isFile()) throw new Error(`MCP 原始配置必须是普通文件：${path}`)
    try { return json(join(root, path)) } catch { throw new Error(`MCP 原始配置 JSON 无效：${path}`) }
  }
  const original = readLegacy(oldManager)
  const aliases = new Map([
    [oldAlias, 'mcp-manager/credentials.json'],
    ['.local/credentials/mcp-manager.lock', 'mcp-manager/credentials.lock'],
  ])
  for (const [path, expected] of aliases) {
    const file = join(root, path)
    const exists = files(file).length > 0
    if (!exists) continue
    const state = lstatSync(file)
    if (state.isSymbolicLink() && readlinkSync(file) !== expected) throw new Error(`MCP 旧凭据引用不受信：${path}`)
    if (path.endsWith('.lock') && !state.isSymbolicLink()) throw new Error('MCP 数据正在保存，未迁移')
  }
  const hasStructured = existsSync(join(root, oldCredentials))
  const hasFlat = existsSync(join(root, oldAlias)) && !lstatSync(join(root, oldAlias)).isSymbolicLink()
  if (original.schemaVersion === 1 && hasFlat && hasStructured
      && !readFileSync(join(root, oldCredentials)).equals(readFileSync(join(root, oldAlias)))) {
    throw new Error('原 MCP 凭据文件并存且内容不同，未迁移')
  }
  const canonical = original.schemaVersion === 2 ? original : convertLegacyMcpDocument(original, readLegacy(hasStructured ? oldCredentials : oldAlias))
  move(oldManager, `${originals}/manager.json`)
  write('mcp/manager.json', canonical)
  const { catalog } = readCompositions(join(root, 'config/mcp-compositions.json'))
  for (const entry of catalog.compositions) write(`mcp/compositions/${entry.id}/composition.json`, entry)
  write('mcp/compositions.json', { schema_version: '2.0', compositions: catalog.compositions.map(entry => ({ id: entry.id, path: `compositions/${entry.id}/composition.json` })) })
  // 旧总文件保留在本次恢复目录，不再充当可编辑来源。
  move('config/mcp-compositions.json', 'mcp/.local/migration-originals/compositions.json')
  move('.local/credentials/mcp-manager', 'mcp/.local/migration-originals/credentials')
  for (const path of aliases.keys()) move(path, `mcp/.local/migration-originals/legacy-aliases/${path.split('/').at(-1)}`)
  move('.local/mcp-composition-executions', 'mcp/.local/executions')
  move('.local/artifacts/security-operations/runs', 'mcp/.local/runs')
  move('.local/artifacts/security-operations/source', 'mcp/.local/cache/source')
  move('.local/state/mcp-connections.json', 'mcp/.local/state/mcp-connections.json')
  move('.local/build-cache/security-operations', 'mcp/.local/build-cache/legacy')
  const extension = 'extensions/security-operations'
  for (const file of files(join(root, extension, 'src'))) {
    if (lstatSync(file).isSymbolicLink()) throw new Error(`业务源码不能是链接：${file}`)
    const part = relative(join(root, extension, 'src'), file)
    if (part === 'index.ts') continue
    move(`${extension}/src/${part}`, part === 'asset-alerts.ts' ? 'mcp/compositions/security-asset-related-alerts-readonly/src/index.ts' : `mcp/.local/migration-originals/extension/src/${part}`)
  }
  for (const part of ['src/index.ts', 'build.mjs', 'package.json']) move(`${extension}/${part}`, `mcp/.local/migration-originals/extension/${part}`)
  const workspace = json(join(root, 'workspace.json'))
  const registration = workspace.extensions?.find((item: any) => item.id === 'security-operations-compositions')
  if (registration?.path !== extension) throw new Error('当前业务扩展来源不符，未迁移')
  registration.path = 'mcp'; write('workspace.json', workspace)
  const destinations = new Set<string>()
  for (const item of moves) {
    if (destinations.has(item.to) || existsSync(join(root, item.to))) throw new Error(`迁移目标冲突，保留两侧数据：${item.to}`)
    destinations.add(item.to)
  }
  for (const item of writes) if (existsSync(join(root, item.path)) && !destinations.has(item.path) && item.path !== 'workspace.json') throw new Error(`迁移目标已有数据：${item.path}`)
  const sources = [...new Set([...moves.flatMap(item => files(join(root, item.from))), join(root, 'workspace.json')])]
    .map(path => ({ path, digest: fingerprint(path) }))
  return { root, moves, writes, complete: false, sources }
}

/** 事务回调失败时恢复全部来源与旧引用；用于真实激活及失败恢复测试。 */
export async function applyMcpMigration(plan: ReturnType<typeof planMcpMigration>, activate: () => Promise<void> = async () => {}) {
  if (plan.complete) return
  for (const source of plan.sources) if (!pathState(source.path) || fingerprint(source.path) !== source.digest) throw new Error('迁移来源已变化，请重新规划，未覆盖并行修改')
  const destinations = new Set(plan.moves.map(item => item.to))
  for (const path of [...destinations, ...plan.writes.filter(item => item.path !== 'workspace.json' && !destinations.has(item.path)).map(item => item.path)]) {
    if (pathState(join(plan.root, path))) throw new Error(`迁移目标已有数据：${path}`)
  }
  const directory = workspaceLocalPath(plan.root, 'mcp-migrations', randomUUID())
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const undo: (() => void)[] = []
  const backup = (path: string) => {
    const full = join(plan.root, path), saved = join(directory, path)
    let link: string | undefined
    try { if (lstatSync(full).isSymbolicLink()) link = readlinkSync(full) } catch (error: any) { if (error.code !== 'ENOENT') throw error }
    if (link !== undefined) {
      mkdirSync(dirname(saved), { recursive: true }); symlinkSync(link, saved)
      undo.push(() => { rmSync(full, { force: true }); symlinkSync(link!, full) })
      return
    }
    if (existsSync(full) || (() => { try { return lstatSync(full).isSymbolicLink() } catch { return false } })()) {
      mkdirSync(dirname(saved), { recursive: true }); cpSync(full, saved, { dereference: false })
      undo.push(() => { rmSync(full, { recursive: true, force: true }); mkdirSync(dirname(full), { recursive: true }); cpSync(saved, full, { dereference: false }) })
    } else undo.push(() => rmSync(full, { recursive: true, force: true }))
  }
  try {
    const originalsDirectory = join(plan.root, originals)
    requireRealParents(plan.root, `${originals}/manager.json`)
    mkdirSync(originalsDirectory, { recursive: true, mode: 0o700 })
    if (lstatSync(originalsDirectory).mode & 0o077) throw new Error('MCP 迁移原始文件目录必须限制为当前用户访问')
    for (const item of plan.moves) {
      const source = join(plan.root, item.from), target = join(plan.root, item.to)
      mkdirSync(dirname(target), { recursive: true }); renameSync(source, target)
      undo.push(() => { mkdirSync(dirname(source), { recursive: true }); renameSync(target, source) })
    }
    for (const item of plan.writes) {
      backup(item.path)
      mkdirSync(dirname(join(plan.root, item.path)), { recursive: true })
      writeFileSync(join(plan.root, item.path), item.body, item.path === 'mcp/manager.json' ? { mode: 0o600 } : undefined)
    }
    // Prepare may refresh the canonical document and projected runtime view before startup succeeds.
    backup('mcp/manager.json')
    backup('mcp/.local/runtime')
    await activate()
    writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ status: 'applied', paths: [...plan.moves.map(item => item.to), ...plan.writes.map(item => item.path)] }, null, 2))
    return directory
  } catch (error) {
    const failures: string[] = []
    for (const restore of undo.reverse()) try { restore() } catch (failure: any) { failures.push(failure.message) }
    if (failures.length) throw new Error(`迁移失败且恢复未完成，恢复目录：${directory}；${failures.join('；')}`, { cause: error })
    throw error
  }
}

function migrateNativeMcpHome(options: Options, environment = process.env): { status: string; paths: string[]; receipt?: string } {
  const python = environment.HEP_PYTHON || environment.HARNESS_PYTHON || '/usr/bin/python3.10'
  const command = [join(options.programRoot, 'platform/dsh-platform-internal.py'), 'migrate-mcp-home', ...(options.dryRun ? ['--dry-run'] : [])]
  const result = spawnSync(python, command, { cwd: options.programRoot, encoding: 'utf8',
    env: { ...environment, HEP_ROOT: options.programRoot, HARNESS_PROGRAM_ROOT: options.programRoot,
      HARNESS_ASSET_ROOT: options.dataRoot, HARNESS_MANAGER_DSH_HOME: managerHome(options.dataRoot, environment) } })
  if (result.error || result.status !== 0) throw new Error(result.stderr?.trim() || '原生 MCP HOME 迁移失败', { cause: result.error })
  return JSON.parse(result.stdout)
}

function hasMcpHomePatch(dataRoot: string, environment = process.env) {
  // 安装器可预先绑定本次 HOME，首次 prepare 前目录尚未创建。
  const installedHome = environment.HARNESS_ASSET_ROOT === dataRoot && environment.HARNESS_MANAGER_DSH_HOME
  const home = installedHome || managerHome(dataRoot, environment)
  return Boolean(pathState(join(home, 'profiles/harness-platform/cordis.patch.yml')))
}

/** 安装事务已经备份旧根。使用旧安装的配置来源，沿用新包的其他声明。 */
export function migrateMcpForUpgrade(options: Options, previousRoot: string, environment: NodeJS.ProcessEnv) {
  for (const path of [canonicalManager, previousManager]) requireRealParents(previousRoot, path)
  const previousCanonical = pathState(join(previousRoot, canonicalManager))
  const previousLegacy = pathState(join(previousRoot, previousManager))
  const candidate = join(options.dataRoot, canonicalManager)
  const bundled = !previousCanonical && pathState(candidate)
  if (bundled && !bundled.isFile()) throw new Error('随包 MCP 管理文件必须是实体文件')
  const template = bundled ? candidate + '.install-default-' + randomUUID() : undefined
  if (template) renameSync(candidate, template)
  let applied = false
  try {
    if (previousCanonical || previousLegacy) {
      if (!hasCanonicalMcpSchema(options.dataRoot)) {
        if (previousCanonical && previousLegacy) throw new Error('MCP 新旧配置并存，保留两侧数据，请先核对冲突')
        if (hasMcpHomePatch(options.dataRoot, environment)) migrateNativeMcpHome({ ...options, dryRun: true }, environment)
        applyMcpSchemaMigration(planMcpSchemaMigration(options.dataRoot), options.programRoot)
        applied = true
      }
    } else if (hasMcpHomePatch(options.dataRoot, environment)) {
      applied = migrateNativeMcpHome(options, environment).status === 'applied'
    }
  } finally {
    if (template) {
      if (applied) rmSync(template)
      else if (!pathState(candidate)) renameSync(template, candidate)
    }
  }
}

export async function migrateMcp(input: Options) {
  const options = { ...input, programRoot: resolve(input.programRoot), dataRoot: resolve(input.dataRoot) }
  const canonical = pathState(join(options.dataRoot, canonicalManager))
  const previous = pathState(join(options.dataRoot, previousManager))
  if (hasMcpHomePatch(options.dataRoot)) {
    if (!canonical && !previous && !options.dryRun && managedState(options.dataRoot, options.programRoot)) {
      throw new Error('请停止平台后运行 hep mcp migrate。')
    }
    const home = migrateNativeMcpHome({ ...options, dryRun: Boolean(canonical || previous || options.dryRun) })
    if (home.status !== 'unchanged') return home
  }
  const previousCompositions = pathState(join(options.dataRoot, 'config/mcp-compositions.json'))
  if (canonical && previous) throw new Error('MCP 新旧配置并存，保留两侧数据，请先核对冲突')
  if (canonical || (previous && !previousCompositions)) {
    const schema = planMcpSchemaMigration(options.dataRoot)
    const paths = mcpSchemaMigrationPaths(schema)
    if (!paths.length) return { status: 'unchanged', paths }
    if (options.dryRun) return { status: 'planned', paths }
    if (managedState(options.dataRoot, options.programRoot)) {
      throw new Error('平台正在使用 MCP 配置。请在停机升级期间运行 hep mcp migrate，再启动平台及托管实例。')
    }
    const receipt = applyMcpSchemaMigration(schema, options.programRoot)
    return { status: 'applied', paths, receipt }
  }
  const plan = planMcpMigration(options.dataRoot)
  const state = managedState(options.dataRoot, options.programRoot)
  if (state && !ownsPort(state.pid, state.host, state.port)) throw new Error('平台进程与监听不符，未迁移')
  const busy = state ? await readUpdateActivity(options, state, workspaceIdentity(options.dataRoot).id) : []
  if (busy.length || options.dryRun) return { status: busy.length ? 'busy' : 'planned', busy, paths: [...plan.moves.map(item => item.to), ...plan.writes.map(item => item.path)] }
  const lock = workspaceLocalPath(options.dataRoot, 'mcp-migration.lock')
  const environment = state ? Object.fromEntries(readFileSync(`/proc/${state.pid}/environ`, 'utf8').split('\0').filter(Boolean).map(value => [value.slice(0, value.indexOf('=')), value.slice(value.indexOf('=') + 1)])) : { ...process.env, HARNESS_ASSET_ROOT: options.dataRoot, HARNESS_PROGRAM_ROOT: options.programRoot }
  const original = state ? [readlinkSync(`/proc/${state.pid}/exe`), ...readFileSync(`/proc/${state.pid}/cmdline`, 'utf8').split('\0').filter(Boolean).slice(1)] : []
  function command(args: string[]) {
    const result = spawnSync(join(options.programRoot, 'platform/dsh-platform'), args, { cwd: options.programRoot, env: environment, encoding: 'utf8', timeout: 300_000 })
    if (result.status !== 0) throw new Error(`迁移激活失败：${args[0]}（退出状态 ${result.status ?? '超时'}）`)
  }
  const recovery = workspaceLocalPath(options.dataRoot, 'mcp-migrations', 'runtime-' + randomUUID())
  const artifacts = [join(options.programRoot, 'platform/plugin/lib'), workspaceLocalPath(options.dataRoot, 'platform-home/profiles/harness-platform')]
  let stopped = !state
  mkdirSync(lock)
  try {
    if (state) { command(['stop']); stopped = true }
    for (const path of ['config/mcp-compositions.json.lock', 'config/mcp-manager.json.lock', '.local/credentials/mcp-manager/credentials.lock']) if (existsSync(join(options.dataRoot, path))) throw new Error('MCP 数据正在保存，未迁移')
    mkdirSync(recovery, { recursive: true, mode: 0o700 })
    for (const [index, path] of artifacts.entries()) if (existsSync(path)) cpSync(path, join(recovery, String(index)), { recursive: true, dereference: false })
    const receipt = await applyMcpMigration(plan, async () => {
      command(['prepare', '--offline'])
      if (state) {
        command(['start', ...platformAddressArgs(state)])
        const current = managedState(options.dataRoot, options.programRoot)
        if (!current) throw new Error('迁移后的平台未启动')
        await readUpdateActivity(options, current, workspaceIdentity(options.dataRoot).id)
      }
    })
    return { status: 'applied', receipt, paths: [...plan.moves.map(item => item.to), ...plan.writes.map(item => item.path)] }
  } catch (error) {
    if (!stopped) throw error
    if (managedState(options.dataRoot, options.programRoot)) command(['stop'])
    for (const [index, path] of artifacts.entries()) if (existsSync(join(recovery, String(index)))) { rmSync(path, { recursive: true, force: true }); cpSync(join(recovery, String(index)), path, { recursive: true, dereference: false }) }
    if (state) await restoreManagedProcess(state, original, environment)
    throw error
  } finally { rmSync(lock, { recursive: true, force: true }) }
}
