import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { legacyMcpEntry, nativeMcpEntry } from './native-mcp-home-patch.mts'

const entry = fileURLToPath(new URL('./evaluation-execution-plugins.mts', import.meta.url))
const sourceRef = 'git:' + '1'.repeat(40)
const image = 'sha256:' + '2'.repeat(64)
const movableTag = 'movable:fixture'
const packageName = '@modelcontextprotocol/server'
const moduleReference = `const { McpServer } = runtimeRequire('${packageName}');\n`

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-legacy-mcp-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const manager = join(root, 'mcp-manager'), profile = join(root, 'web-profile.package.json')
  const seed = join(root, 'web-profile.seed.patch.yml'), response = join(root, 'response.json'), trace = join(root, 'args.jsonl')
  mkdirSync(manager)
  writeFileSync(join(manager, 'package.json'), '{"private":true}\n')
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.stdout.write(fs.readFileSync(${JSON.stringify(response)}, 'utf8'))
`, { mode: 0o755 })
  const run = ({ slot = legacyMcpEntry, module = moduleReference, fixed = true, missing = [], long = false } = {}) => {
    const prefix = long ? '// ' + 'a'.repeat(1024 * 1024) + '\n' : ''
    writeFileSync(join(manager, 'index.mjs'), prefix + module)
    const registration = `{id: mcp-session-manager, name: ${slot}}`
    writeFileSync(seed, "- id: fixture-provider\n  config: {apiKeyEnv: !!js 'process.env.FIXTURE_ENV_NAME'}\n"
      + (long ? `- insert: [${registration}]\n` : `- ${registration}\n`))
    writeFileSync(response, JSON.stringify(missing))
    const contract = { source_kind: 'business', source_ref: fixed ? sourceRef : null,
      managed: root, profile_manifest: profile, image: { local_image_tag: movableTag } }
    return spawnSync(process.execPath, [entry], {
      input: JSON.stringify({ action: 'legacy-image', contract, image }), encoding: 'utf8', timeout: 15_000,
      env: { PATH: root, HOME: root, DOCKER_HOST: `unix://${join(root, 'blocked.sock')}` },
    })
  }
  return { run, calls: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [] }
}

test('固定历史 MCP SDK 使用所选不可变镜像，保留缺失符号和来源诊断', t => {
  const { run, calls } = fixture(t)
  const ok = run({ long: true })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stdout, '')
  assert.equal(ok.stderr, '')
  const missing = `${packageName}（MODULE_NOT_FOUND）`
  const rejected = run({ long: true, missing: [missing] })
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.equal(rejected.stdout, '')
  for (const expected of [sourceRef, image, missing, '请选择已验证兼容']) assert.ok(rejected.stderr.includes(expected))
  assert.equal(calls().length, 2)
  for (const args of calls()) {
    const index = args.indexOf('--entrypoint')
    assert.deepEqual(args.slice(index, index + 3), ['--entrypoint', 'node', image])
    assert.equal(args.at(-1), packageName)
    assert.ok(!args.includes(movableTag))
    assert.ok(args.includes('--read-only'))
    assert.equal(args[args.indexOf('--pull') + 1], 'never')
    assert.equal(args[args.indexOf('--network') + 1], 'none')
  }
})

test('原生入口、无历史 SDK 的冻结入口与非冻结历史入口跳过镜像检查', t => {
  const { run, calls } = fixture(t)
  for (const options of [{ slot: nativeMcpEntry }, { module: 'export function apply() {}\n' }, { fixed: false }]) {
    const result = run(options)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
  }
  assert.deepEqual(calls(), [])
})
