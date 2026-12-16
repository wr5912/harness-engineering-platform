import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { nativeHarnessBundle, nativeHarnessHome } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { dataPath } from '../../../host/hep-assets/contracts/asset-files.ts'
import { validateMcpFixture } from '../../../host/hep-evaluation/contracts/mcp-fixture.ts'
import { nativePatchSchema, projectNativeMcpServer } from './native-mcp-seed.mts'

const yamlLibrary = () => createRequire(join(process.env.HARNESS_PROGRAM_ROOT ?? fileURLToPath(new URL('../../../../', import.meta.url)), 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml')
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

export function readMcpFixtureServers(candidate: string) {
  const yaml = yamlLibrary(), schema = nativePatchSchema(yaml)
  const harness = yaml.load(readFileSync(join(candidate, 'harness.yaml'), 'utf8'))
  const assets = harness.loadable_assets
  const home = nativeHarnessHome(harness.schema_version)
  const paths = home
    ? [`${nativeHarnessBundle(assets.profile, home)}/cordis.patch.yml`, `${home}/profiles/${assets.profile}/cordis.patch.yml`]
    : ['dsh/managed/web-profile.seed.patch.yml', assets.profile_patch]
  let servers: any[] | undefined
  for (const path of [...new Set(paths)]) {
    const file = dataPath(candidate, path)
    if (!existsSync(file)) continue
    const rows = yaml.load(readFileSync(file, 'utf8'), { schema })
    for (const row of Array.isArray(rows) ? rows : []) for (const item of [row, ...(row.insert ?? [])]) {
      if (item.id === 'mcp-session-manager' && Array.isArray(item.config?.servers)) servers = item.config.servers
    }
  }
  if (!servers) throw new Error('所选版本没有可映射的 MCP 管理器连接')
  return servers
}

export function projectMcpFixture(candidate: string, fixtureBytes: Buffer, assetRoot?: string) {
  const yaml = yamlLibrary(), schema = nativePatchSchema(yaml)
  if (fixtureBytes.length > 128 * 1024) throw new Error('MCP fixture 超过 128 KiB')
  const fixture = validateMcpFixture(JSON.parse(fixtureBytes.toString('utf8')))
  const servers = readMcpFixtureServers(candidate)
  const mappings = fixture.connections.map(row => {
    const server = servers.find(server => server.id === row.server_id)
    const field = server?.specUrl ? 'specUrl' : 'url'
    if (!server || server[field] !== row.original_url) throw new Error(`MCP fixture 原链接与固定来源不一致：${row.server_id}`)
    return { ...row, field }
  })
  const projected = servers.map(server => {
    const mapping = mappings.find(row => row.server_id === server.id)
    // Mock 边界不继承原目标访问凭据；其余名称、工具选择与分组保持来源原值。
    if (!mapping) return projectNativeMcpServer(server, assetRoot)
    const { apiKey: _key, loginUsername: _user, loginPassword: _password, authType: _auth, authHeader: _header, loginUrl: _login, loginTokenPath: _tokenPath, headers: _headers, ...publicServer } = server
    return { ...publicServer, [mapping.field]: mapping.url, ...(mapping.enabled === undefined ? {} : { enabled: mapping.enabled }), headers: [] }
  })
  return { metadata: { schema_version: 1, mode: 'mock', sha256: sha(fixtureBytes), connections: mappings },
    patch: yaml.dump([{ id: 'mcp-session-manager', config: { servers: projected } }], { schema, noRefs: true, lineWidth: -1 }) }
}

export function renderMcpFixtureCompose(compose: string, patchPath: string): string {
  const yaml = yamlLibrary()
  const document = yaml.load(compose), service = document.services.dsh
  const position = service.command.indexOf('--no-open')
  if (position < 0) throw new Error('被测 Compose 缺少原生启动入口')
  service.command.splice(position, 0, '--patch', '/opt/harness-evaluation/mcp.fixture.patch.yml')
  service.volumes.push({ type: 'bind', source: patchPath, target: '/opt/harness-evaluation/mcp.fixture.patch.yml', read_only: true })
  return yaml.dump(document, { noRefs: true, lineWidth: -1 })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, path, fixtureFile, assetRoot] = process.argv.slice(2)
    const value = action === 'fixture' ? projectMcpFixture(path, readFileSync(fixtureFile), assetRoot)
      : action === 'compose' ? renderMcpFixtureCompose(readFileSync(0, 'utf8'), path) : (() => { throw new Error('未知 MCP fixture 操作') })()
    process.stdout.write(JSON.stringify(value))
  } catch (error) { process.stderr.write((error as Error).message + '\n'); process.exitCode = 1 }
}
