import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const program = fileURLToPath(new URL('../../../', import.meta.url))
const initMessage = 'dsh-dev failed: dsh-dev init 已停用：业务 Harness 必须在 business-agents 中创建和维护\n'
const promoteMessage = 'dsh-dev failed: mcp-promote 已停用：业务 MCP 配置必须通过平台服务目录管理\n'

function snapshot(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name)
    return [path, entry.isFile() ? readFileSync(path, 'utf8') : null]
  }).sort(([left], [right]) => left.localeCompare(right))
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-retired-instance-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'fixture-data')
  const unexpected = join(root, 'unexpected')
  for (const file of [
    'config/sources.json',
    '.hep/state/version-governance/fixture.lock',
    '.hep/state/instances/fixture/instance.json',
    'business-agents/agents/fixture/dsh/managed/fixture.patch.yml',
  ]) {
    const path = join(data, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'fixture contents of ' + file)
  }
  for (const name of ['python3', 'docker']) writeFileSync(join(root, name), `#!/bin/sh
printf '%s\\n' "${name}" >> "${unexpected}"
exit 91
`, { mode: 0o755 })
  const before = snapshot(root)
  const run = (...args) => spawnSync(join(program, 'packages/tooling/hep-deploy/platform-support/hep'), ['instance', ...args], {
    cwd: root, encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, HOME: root, PATH: root + ':' + process.env.PATH, HEP_NODE: process.execPath,
      HEP_PYTHON: join(root, 'python3'), HARNESS_ASSET_ROOT: data, HEP_DATA_ROOT: data },
  })
  const unchanged = () => {
    assert.equal(existsSync(unexpected), false, '停用入口不得调用 Python 或 Docker')
    assert.deepEqual(snapshot(root), before)
  }
  return { run, unchanged }
}

function denied(result, message) {
  assert.equal(result.status, 1, result.error?.message ?? result.stderr)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, message)
}

test('停用 init 对 Web、SDK、非规范身份和缺失数据根都只返回原拒绝', t => {
  const fx = fixture(t)
  for (const args of [
    ['init', 'fixture'],
    ['--repo', '~/fixture-data', 'init', 'fixture', '--profile=web'],
    ['--repo=~/missing', 'init', '--profile', 'sdk', 'fixture'],
    ['init', '--pro=sdk', 'Fixture'],
    ['init', '../outside'],
  ]) denied(fx.run(...args), initMessage)
  fx.unchanged()
})

test('停用 mcp-promote 不读取登记或覆盖已有种子', t => {
  const fx = fixture(t)
  for (const name of ['fixture', '../outside', '--help']) denied(fx.run('mcp-promote', '--', name), promoteMessage)
  fx.unchanged()
})

test('停用命令的帮助、必填参数和 profile 仍按原合同解析', t => {
  const fx = fixture(t)
  const initHelp = fx.run('init', '--help')
  assert.equal(initHelp.status, 0, initHelp.error?.message ?? initHelp.stderr)
  assert.equal(initHelp.stderr, '')
  assert.match(initHelp.stdout, /^usage: dsh-dev init \[-h\] \[--profile \{web,sdk\}\] agent_id\n/u)
  assert.match(initHelp.stdout, /小写 kebab-case Agent ID.*Web 交互或官方 TypeScript SDK/su)
  const promoteHelp = fx.run('mcp-promote', '-h')
  assert.equal(promoteHelp.status, 0, promoteHelp.error?.message ?? promoteHelp.stderr)
  assert.equal(promoteHelp.stderr, '')
  assert.match(promoteHelp.stdout, /^usage: dsh-dev mcp-promote \[-h\] name\n/u)
  for (const [args, message] of [
    [['init'], /arguments are required: agent_id/u],
    [['mcp-promote'], /arguments are required: name/u],
    [['init', 'fixture', '--profile', 'wrong'], /argument --profile: invalid choice.*choose from web, sdk/u],
    [['init', 'fixture', '--profile'], /argument --profile: expected one argument/u],
    [['mcp-promote', 'fixture', 'extra'], /unrecognized arguments: extra/u],
  ]) {
    const result = fx.run(...args)
    assert.equal(result.status, 2, result.error?.message ?? result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
  }
  fx.unchanged()
})
