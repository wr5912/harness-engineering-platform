import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('./build-image.sh', import.meta.url), 'utf8')
const selection = source.slice(source.indexOf('if [[ -z "$task_build_network" ]]'), source.indexOf('for task_command in git docker;'))

const choices = [
  [{}, 'default'],
  [{ http_proxy: 'http://127.0.0.1:7897' }, 'host'],
  [{ HTTPS_PROXY: 'http://localhost:7897' }, 'host'],
  [{ https_proxy: 'http://[::1]:7897' }, 'host'],
  [{ HTTP_PROXY: 'http://127.4.3.2:7897' }, 'host'],
  [{ https_proxy: 'http://10.0.1.2:7897' }, 'default'],
  [{ HTTPS_PROXY: 'http://127.example:7897' }, 'default'],
  [{ HTTP_PROXY: '' }, 'default'],
] as const

function buildNetwork(proxies: Record<string, string>, explicit = '', node = process.execPath) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^https?_proxy$/i.test(name)))
  const script = 'task_node="$1"\ntask_build_network="$2"\n' + selection + '\nprintf "%s" "$task_build_network"'
  return spawnSync('bash', ['-eu', '-c', script, 'test-build-network', node, explicit], {
    env: { ...env, ...proxies }, encoding: 'utf8', timeout: 10_000,
  })
}

for (const [proxies, expected] of choices) {
  test(`构建网络按实际代理地址选择 ${expected}（${JSON.stringify(proxies)}）`, () => {
    const result = buildNetwork(proxies)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, expected)
  })
}

test('显式指定的构建网络保持原值', () => {
  const result = buildNetwork({}, 'host', '/nonexistent')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'host')
})
