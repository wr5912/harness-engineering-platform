import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isolatedWorkspace } from '../../../tests/support/testkit.mts'

const app = fileURLToPath(new URL('../hep.mts', import.meta.url))
const mcp = fileURLToPath(new URL('../mcp.mts', import.meta.url))

test('产品 MCP 帮助和无数据库探测保留直接命令的回执', t => {
  const { root, env } = isolatedWorkspace(t, 'zz-test-hep-mcp-cli-')
  const invoke = (entry, args) => {
    const result = spawnSync(process.execPath, [entry, ...args, '--json'], {
      cwd: root, env: { ...env, HEP_NODE: process.execPath }, encoding: 'utf8', timeout: 10_000,
    })
    assert.ifError(result.error)
    assert.equal(result.stderr, '')
    return { status: result.status, receipt: JSON.parse(result.stdout) }
  }
  for (const { domain, args, name } of [
    { domain: 'mcp', args: ['catalog', '--help'], name: 'hep-mcp' },
    { domain: 'data', args: ['doctor', '--help'], name: 'hep-data' },
  ]) {
    const direct = invoke(mcp, args)
    assert.equal(direct.status, 0)
    assert.equal(direct.receipt.name, name)
    assert.deepEqual(invoke(app, [domain, ...args]), direct)
  }
  assert.deepEqual(invoke(app, ['mcp', 'probe', 'fixture-service']), {
    status: 1,
    receipt: { schema_version: 1, status: 'failed', request_id: null,
      error: { code: 'postgres_unconfigured', message: 'MCP 合同探测需要已初始化的 PostgreSQL' }, next_action: 'inspect_error' },
  })
})
