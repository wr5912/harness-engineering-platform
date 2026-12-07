import { lstatSync, mkdirSync, readFileSync, unlinkSync, type Stats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { encode, McpConfigStore, mcpConfigurationSchemaVersion } from './plugin/src/mcp/store.ts'
import { mcpRegistryEnabled, readMcpAuthorityProjection } from './store/mcp-credentials-projection.mts'
import { assertNativeMcpProfileMigrated } from './deploy/native-mcp-profile.mts'
import { writeMigrationFile } from './deploy/mcp-schema-migration.mts'
import layout from './deploy/mcp-migration-layout.json' with { type: 'json' }

const state = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const initial = JSON.stringify(encode({ servers: [], groups: [], sharedToken: '' }), null, 2) + '\n'

function checkProfile(profile: string) {
  const patch = join(profile, 'cordis.patch.yml')
  if (!state(patch)?.isFile()) throw Error('原生 MCP Patch 必须是实体文件。')
  assertNativeMcpProfileMigrated(readFileSync(patch, 'utf8'))
}

function initialize(root: string, manager: string) {
  if (state(manager)) return
  const previous = join(root, layout.previousManager)
  if (state(dirname(previous))?.isSymbolicLink() || state(previous)?.isSymbolicLink()) throw Error('MCP 配置路径必须是实体路径。')
  if (state(previous)) throw Error('MCP 管理文件仍在旧路径；请先运行 hep mcp migrate。')
  if (Object.values(layout.sidecars).some(name => state(join(root, name)))) throw Error('仅有旧 MCP 凭据而无管理文件；请恢复旧配置后运行 hep mcp migrate。')
  try { writeMigrationFile(manager, initial, 0o600, true) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('MCP 配置在准备期间已由其他操作写入；请重新核对。')
    throw error
  }
  return lstatSync(manager)
}

async function refreshAuthority(root: string) {
  if (mcpRegistryEnabled()) {
    if (mcpConfigurationSchemaVersion(root) !== 2) throw new Error('MCP 配置须为 v2；请先运行 hep mcp migrate')
    const { databaseUrlFile } = await import('./store/store.mts')
    const { refreshMcpRegistry } = await import('./store/mcp-credentials.mts')
    const file = databaseUrlFile()
    if (!file) throw new Error('缺少本工作区 MCP PostgreSQL 连接文件')
    try { await refreshMcpRegistry(root, file) }
    catch { readMcpAuthorityProjection(root) }
  }
}

try {
  const root = resolve(process.argv[2]!)
  const profile = process.argv[3]
  const manager = join(root, 'mcp/manager.json')
  if (state(dirname(manager))?.isSymbolicLink() || state(manager)?.isSymbolicLink()) throw Error('MCP 配置路径必须是实体路径。')
  if (profile) {
    checkProfile(resolve(profile))
    mkdirSync(dirname(manager), { recursive: true })
  }
  await new McpConfigStore(root, () => {}).prepareRuntimeCatalog(async publish => {
    let created: Stats | undefined
    try {
      if (profile) created = initialize(root, manager)
      await refreshAuthority(root)
      publish()
    } catch (error) {
      const current = created && state(manager)
      if (created && current?.isFile() && created.dev === current.dev && created.ino === current.ino && readFileSync(manager, 'utf8') === initial) unlinkSync(manager)
      throw error
    }
  })
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'MCP 配置准备失败') + '\n')
  process.exitCode = 1
}
