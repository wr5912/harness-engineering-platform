import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const program = fileURLToPath(new URL('../../../../', import.meta.url))
const builder = join(program, 'packages/runtime/hep-business-runtime/adapter/build-image.sh')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-image-'))
  const data = join(root, 'explicit data')
  const fallback = join(root, 'default-data')
  const report = join(root, 'builder.jsonl')
  const unexpected = join(root, 'unexpected')
  t.after(() => {
    try { assert.equal(existsSync(unexpected), false, '构建夹具意外调用真实入口以外的工具') }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
  mkdirSync(data)
  mkdirSync(fallback)
  symlinkSync(data, join(root, 'data-link'), 'dir')
  writeFileSync(join(root, 'fixture.cjs'), `const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(report)}, JSON.stringify({
  args: process.argv.slice(2), data: process.env.HARNESS_ASSET_ROOT,
  cwd: process.cwd(), stdin: fs.readFileSync(0, 'utf8'),
}) + '\\n')
console.log('fixture build stdout')
console.error('fixture build stderr')
process.exitCode = Number(process.env.FIXTURE_BUILD_EXIT || 0)
`)
  writeFileSync(join(root, 'bash'), `#!/bin/sh
if [ "$1" = "${builder}" ]; then exec "${process.execPath}" "${join(root, 'fixture.cjs')}" "$@"; fi
exec /bin/bash "$@"
`, { mode: 0o755 })
  for (const name of ['docker', 'python3']) writeFileSync(join(root, name), `#!/bin/sh
printf '%s\\n' "${name}" >> "${unexpected}"
exit 91
`, { mode: 0o755 })
  const run = (args, failure = 0) => spawnSync(join(program, 'packages/tooling/hep-deploy/platform-support/hep'), ['instance', ...args], {
    cwd: root, encoding: 'utf8', input: 'fixture input\n', timeout: 15_000,
    env: { ...process.env, HOME: root, PATH: root + ':' + process.env.PATH, HEP_NODE: process.execPath,
      HEP_PYTHON: join(root, 'python3'), HEP_DATA_ROOT: fallback, HARNESS_ASSET_ROOT: fallback, FIXTURE_BUILD_EXIT: String(failure) },
  })
  const calls = () => existsSync(report) ? readFileSync(report, 'utf8').trim().split('\n').map(JSON.parse) : []
  return { data, fallback, run, calls }
}

test('公开镜像构建入口转发既有脚本、数据根与标准流，成功后才输出原回执', t => {
  const fx = fixture(t)
  const source = 'business:neutral@frozen'
  const result = fx.run(['--repo=~/data-link', 'image', 'build', '--source', source])
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.equal(result.stderr, 'fixture build stderr\n')
  const [stdout, receipt] = result.stdout.trim().split('\n')
  assert.equal(stdout, 'fixture build stdout')
  assert.deepEqual(JSON.parse(receipt), { built: true, source })
  assert.deepEqual(fx.calls(), [{ args: [builder, '--source', source], data: fx.data, cwd: program.replace(/\/$/, ''), stdin: 'fixture input\n' }])
})

test('默认来源为空，构建失败保留脚本输出并返回旧失败状态', t => {
  const fx = fixture(t)
  const result = fx.run(['image', 'build'], 17)
  assert.equal(result.status, 1, result.error?.message ?? result.stderr)
  assert.equal(result.stdout, 'fixture build stdout\n')
  assert.match(result.stderr, /^fixture build stderr\ndsh-dev failed: 命令失败（bash）：/u)
  assert.deepEqual(fx.calls()[0].args, [builder, '--source', ''])
  assert.equal(fx.calls()[0].data, fx.fallback)
})

test('镜像命令帮助和非法参数不派发构建', t => {
  const fx = fixture(t)
  for (const args of [['image', '--help'], ['image', 'build', '--help']]) {
    const result = fx.run(args)
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.match(result.stdout, /build/u)
  }
  for (const args of [['image'], ['image', 'other'], ['image', 'build', '--source']]) {
    const result = fx.run(args)
    assert.equal(result.status, 2, result.error?.message ?? result.stderr)
    assert.equal(result.stdout, '')
  }
  assert.deepEqual(fx.calls(), [])
})
