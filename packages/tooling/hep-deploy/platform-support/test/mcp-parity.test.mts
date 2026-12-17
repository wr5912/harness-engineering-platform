import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import { checkMcpConnectionParity } from '../../../../../scripts/check/mcp-parity.mts'
import { isolatedWorkspace } from '../../../../../tests/support/testkit.mts'

const current = `export function connectionIssue(server: {url?: string; specUrl?: string}) {
  if (!server.url && !server.specUrl) return '需要服务地址'
}
export function assertConnectionReady(server: {url?: string}) {
  const issue = connectionIssue(server)
  if (issue) throw new Error(issue)
}`
const relaxedCopy = current.replace("return '需要服务地址'", "return undefined")
const copyPath = 'agents/weather/dsh/managed/mcp-manager/connection.ts'

function fixture(t: TestContext) {
  const { root, program, env } = isolatedWorkspace(t, 'hep-mcp-parity-')
  const business = join(root, 'business'), copy = join(business, copyPath)
  function write(file: string, text: string) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  write(join(program, 'packages/host/hep-mcp/contracts/connection-readiness.ts'), current)
  write(join(business, 'manifest.yaml'), 'agents: [{agent_id: weather, path: agents/weather, status: active}]\n')
  write(copy, relaxedCopy)
  const expected = [{ case: 'native-no-address', platform: 'blocked', business: 'ready' }]
  function register(expires: string, differences = expected) {
    write(join(program, '.hep/mcp-connection-differences.json'), JSON.stringify({ schemaVersion: 1,
      copies: [{ path: copyPath, expires, reason: '固定天气连接迁移夹具', differences }] }))
  }
  return { program, business, copy, env, write, register }
}

test('C-CON-07 仅在期限内接受精确的实际差异', t => {
  const f = fixture(t)
  f.register('2026-12-07')
  const check = (now: string) => checkMcpConnectionParity(f.program, f.business, new Date(now))
  assert.doesNotThrow(() => check('2026-12-07T23:59:59Z'))
  assert.throws(() => check('2026-12-08T00:00:00Z'), /已到期/)
  f.register('2026-12-07', [])
  assert.throws(() => check('2026-12-07T00:00:00Z'), /行为与登记不符/)
  f.register('2026-12-07')
  f.write(join(f.business, 'agents/other/dsh/managed/mcp-manager/connection.ts'), current)
  assert.throws(() => check('2026-12-07T00:00:00Z'), /当前副本未登记/)
  rmSync(join(f.business, 'agents/other'), { recursive: true })
  rmSync(dirname(f.copy), { recursive: true })
  assert.throws(() => check('2026-12-07T00:00:00Z'), /删除失效登记/)
  f.write(join(f.program, '.hep/mcp-connection-differences.json'), '{"schemaVersion":1,"copies":[]}')
  assert.doesNotThrow(() => check('2026-12-08T00:00:00Z'))
})

test('C-CON-07 普通 hep check 对已过期副本返回非零', t => {
  const f = fixture(t)
  f.register('2000-01-01')
  f.write(join(f.program, '.hep/check-exemptions.yaml'), '[]\n')
  f.write(join(f.program, '.hep/checks.json'), '{"checks":["C-CON-07"]}')
  const init = spawnSync('git', ['init', '-q', f.program], { encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  const cli = fileURLToPath(new URL('../../../../../apps/cli/hep.mts', import.meta.url))
  const result = spawnSync(process.execPath, [cli, 'check', '--point', 'L', '--id', 'C-CON-07', '--root', f.program, '--json'], {
    env: { ...process.env, ...f.env, HARNESS_BUSINESS_AGENTS_ROOT: f.business }, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(result.status, 1, result.stderr || result.stdout)
  const { checks } = JSON.parse(result.stdout).repositories[0]
  assert.equal(checks[0].id, 'C-CON-07')
  assert.equal(checks[0].status, 'error')
  assert.match(checks[0].findings[0].message, /已到期/)
})

test('C-CON-07 退役副本须同步切换原生 Web 种子', t => {
  const f = fixture(t)
  const seed = join(f.business, 'agents/weather/dsh/managed/web-profile.seed.patch.yml')
  const legacyModule = 'file:///opt/dsh-managed/mcp-manager/index.mjs'
  const seedPatch = `- insert:
  - id: mcp-session-manager
    name: ${legacyModule}
    config:
      servers: []
`
  f.register('2026-12-07')
  f.write(seed, seedPatch)
  const entry = join(dirname(f.copy), 'index.mjs')
  f.write(entry, 'export const name = "weather-fixture"\n')
  const check = () => checkMcpConnectionParity(f.program, f.business, new Date('2026-11-23T00:00:00Z'))
  const missingEntry = /web-profile\.seed\.patch\.yml 仍加载缺失的 MCP 管理器入口 index\.mjs/
  assert.doesNotThrow(check)
  rmSync(entry)
  assert.throws(check, missingEntry)
  rmSync(dirname(f.copy), { recursive: true })
  f.write(join(f.program, '.hep/mcp-connection-differences.json'), '{"schemaVersion":1,"copies":[]}')
  assert.throws(check, missingEntry)
  f.write(seed, `- insert:
  - <<: {id: mcp-session-manager, name: ${legacyModule}}
    config: {servers: []}
`)
  assert.throws(check, missingEntry)
  f.write(seed, seedPatch.replace(legacyModule, 'file:///opt/harness-native-mcp/index.mjs'))
  assert.doesNotThrow(check)
  const external = join(f.program, 'external.patch.yml')
  f.write(external, seedPatch)
  rmSync(seed)
  symlinkSync(external, seed)
  assert.throws(check, /MCP 检查输入必须是仓内普通文件/)
})
