import assert from 'node:assert/strict'
import test from 'node:test'
import { snapshot, validatedConfiguration, validateConfiguration } from '@harness-engineering-platform/hep-mcp/client-configuration'

const server = (id, fields = {}) => ({
  id, enabled: true, url: `http://${id}.example.test/mcp`, tools: { mode: 'all', names: [] }, ...fields,
})
const group = { id: 'inventory', members: [{ serverId: 'inventory', names: ['read'] }] }
const token = 'a'.repeat(64)

test('配置单次读取并隔离快照修改，保存与运行时保持相同的校验', () => {
  const value = { servers: [server('inventory')], groups: [group], sharedToken: token }
  let reads = 0
  const validated = validatedConfiguration({ readConfiguration() { reads++; return value } })
  assert.equal(reads, 1)
  validated.servers[0].tools.names.push('write')
  validated.groups[0].members[0].names.push('write')
  assert.deepEqual(value.servers[0].tools.names, [])
  assert.deepEqual(value.groups[0].members[0].names, ['read'])
  assert.throws(() => validateConfiguration({ ...value, sharedToken: 'wrong' }), /统一 Token 格式无效/)
  assert.throws(() => validateConfiguration({ ...value, servers: [server('inventory', {
    headers: [{ name: 'Accept', value: '*/*' }, { name: 'accept', value: '*/*' }],
  })] }), /Header 无效或重复/)
  const specUrl = 'https://example.test/openapi.json'
  const openapi = { servers: [{ ...server('inventory'), url: undefined, specUrl, authType: 'credential' }],
    groups: [group], sharedToken: token }
  assert.throws(() => validateConfiguration(openapi), /业务 Runtime 仅接受 MCP 服务链接/)
  const checked = []
  validateConfiguration(openapi, {
    validateSpecUrl(url) { checked.push(url) },
    validateAuthHeader(header) { checked.push(header) },
  })
  assert.deepEqual(checked, [specUrl, 'Authorization'])
})

test('快照在本次请求内复用目录，并使用同一来源的当前连接执行校验', async () => {
  const groupFetch = () => Promise.resolve(new Response())
  const fallback = () => Promise.resolve(new Response())
  const raw = [server('inventory'), server('group')], state = { value: raw }
  const catalogs = []
  const signal = new AbortController().signal
  const config = {
    readConfiguration: () => ({ servers: raw, groups: [group], sharedToken: token }),
    servers: { get: () => state.value },
    platformTransportForServer: connection => connection.id === 'group' ? { fetch: groupFetch } : undefined,
    platformFetchForServer: () => fallback,
    platformPublishedCatalog: connection => {
      catalogs.push(connection.id)
      return Promise.resolve({ tools: [] })
    },
    platformExecute: (_operation, run, controlledSignal) => run(controlledSignal),
  }
  const current = snapshot(config)
  const [inventory, publishedGroup] = current.servers
  assert.equal(inventory.platformFetch, fallback)
  assert.equal(publishedGroup.platformFetch, groupFetch)
  assert.equal(publishedGroup.platformGroup, true)
  assert.equal(publishedGroup.platformPublishedCatalog, undefined)
  const first = inventory.platformPublishedCatalog(inventory)
  assert.equal(inventory.platformPublishedCatalog(inventory), first)
  await first
  const nextRequest = snapshot(config).servers[0]
  assert.notEqual(nextRequest.platformPublishedCatalog(nextRequest), first)
  assert.deepEqual(catalogs, ['inventory', 'inventory'])
  assert.equal(await inventory.platformExecute({}, passed => passed, signal), signal)
  state.value = [server('inventory', { url: 'https://replacement.example.test/mcp' }), raw[1]]
  assert.throws(() => inventory.platformExecute({}, () => assert.fail('失效连接触发了分派'), signal), /当前连接或工具范围已变化/)
})
