import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, rmSync, rmdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { directoryAt, ensureDirectory, requirePlatformLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { mcpRuntimeCatalogPath } from '../../host/hep-mcp/contracts/runtime-catalog.ts'
import { convertNativeMcpProfile } from './native-mcp-profile.mts'
import { installationStdio } from './fsutil.mts'
import { writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import layout from './mcp-migration-layout.json' with {type: 'json'}

type Options = { programRoot: string; dataRoot: string; dryRun?: boolean }
type Snapshot = { bytes: Buffer; mode: number }
type Publication = { workspace: string; root: string; patch: string; original: Snapshot; replacement: Buffer; manager: string; data: Buffer }
const stat = (path: string) => lstatSync(path, {throwIfNoEntry: false})

function snapshot(path: string): Snapshot | undefined {
  const state = stat(path)
  if (!state) return
  if (!state.isFile()) throw Error('MCP 迁移输入或运行视图必须为实体文件')
  return { bytes: readFileSync(path), mode: state.mode & 0o777 }
}

function checkDirectories(root: string, path: string) {
  let current = root
  for (const component of relative(root, dirname(path)).split('/').filter(Boolean)) {
    current = join(current, component)
    const state = stat(current)
    if (state && !state.isDirectory()) throw Error('MCP 迁移目录必须是实体目录')
  }
}

function assertBytes(path: string, bytes: Buffer) {
  if (!snapshot(path)?.bytes.equals(bytes)) throw Error('配置在迁移期间发生修改，保留并行写入')
}

function restoreProjection(root: string, path: string, before?: Snapshot) {
  const after = snapshot(path)
  if (before && after?.bytes.equals(before.bytes)) return
  if (before) writeMigrationFile(root, path, before.bytes, before.mode, !after)
  else if (after) rmSync(path)
}

function prepareCatalog(options: Options, environment: NodeJS.ProcessEnv) {
  const root = options.dataRoot
  const command = fileURLToPath(new URL('./mcp-store-prepare.mts', import.meta.url))
  const result = spawnSync(process.execPath, [command, root], { encoding:'utf8', cwd:options.programRoot, stdio:installationStdio(),
    env:{...environment, HEP_ROOT:options.programRoot, HARNESS_PROGRAM_ROOT:options.programRoot, HEP_DATA_ROOT:root, HARNESS_ASSET_ROOT:root} })
  if (result.status !== 0) throw Error(result.stderr?.trim() || 'MCP 单文件配置准备失败', {cause:result.error})
}

function publish({ workspace, root, patch, original, replacement, manager, data }: Publication, prepare: () => void) {
  const runtime = mcpRuntimeCatalogPath(root)
  const before = snapshot(runtime)
  const recovery = ensureDirectory(workspace, relative(workspace, workspaceLocalPath(root, 'mcp-migrations', randomUUID())))
  const backup = join(recovery, 'cordis.patch.yml')
  let published = false, patched = false
  try {
    writeMigrationFile(root, backup, original.bytes, 0o600, true)
    ensureDirectory(workspace, relative(workspace, dirname(manager)))
    writeMigrationFile(root, manager, data, 0o600, true)
    published = true
    writeMigrationFile(root, patch, replacement, original.mode, false, () => assertBytes(patch, original.bytes))
    patched = true
    prepare()
    return recovery
  } catch (cause) {
    try {
      if (patched) {
        writeMigrationFile(root, patch, original.bytes, original.mode, false, () => assertBytes(patch, replacement))
        restoreProjection(root, runtime, before)
      }
      if (published) { assertBytes(manager, data); rmSync(manager) }
      rmSync(backup, {force:true})
      rmdirSync(recovery)
    } catch (restoreError) {
      throw new AggregateError([cause, restoreError], 'MCP 配置恢复未完成，请核对恢复目录 ' + recovery)
    }
    throw cause
  }
}

/** 显式迁移旧 HOME。干跑只解析来源，写入阶段持同一部署迁移锁并保留原始字节。 */
export function migrateNativeMcpHome(options: Options, environment = process.env, prepare = () => prepareCatalog(options, environment)) {
  const root = options.dataRoot
  const home = managerHome(root, environment), profile = join(home, 'profiles/harness-platform')
  const patch = join(profile, 'cordis.patch.yml')
  checkDirectories(home, patch)
  const original = snapshot(patch)
  const conversion = original && convertNativeMcpProfile(new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(original.bytes), profile)
  if (!original || !conversion) return {status:'unchanged', paths:[]}
  const workspace = requirePlatformLayout(options.programRoot, root, home)
  const paths = ['mcp/manager.json', relative(home,patch)]
  const sources = [paths[0]!, layout.previousManager, ...Object.values(layout.sidecars)].map(p => join(root, p))
  const lock = workspaceLocalPath(root, 'mcp-migration.lock')
  for (const path of [...sources, lock, workspaceLocalPath(root, 'mcp-migrations/receipt'), mcpRuntimeCatalogPath(root)]) checkDirectories(root, path)
  const assertSingleSource = () => {
    if (sources.some(path => stat(path))) throw Error('原生 HOME 与独立 MCP 配置或凭据并存，请核对归属')
  }
  assertSingleSource()
  if (options.dryRun) return {status:'planned', paths}
  directoryAt(workspace, relative(workspace, lock))
  ensureDirectory(workspace, relative(workspace, dirname(lock)))
  mkdirSync(lock, {mode:0o700})
  try {
    assertSingleSource()
    const data = Buffer.from(JSON.stringify(conversion.canonical, null, 2) + '\n')
    const receipt = publish({ workspace, root, patch, original, replacement: Buffer.from(conversion.replacement), manager: sources[0]!, data }, prepare)
    return {status:'applied', paths, receipt}
  } finally { rmdirSync(lock) }
}
