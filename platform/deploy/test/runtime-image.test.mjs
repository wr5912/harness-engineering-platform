import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { updateRuntimeInstance } from '../runtime-image.mts'

const repo = new URL('../../..', import.meta.url).pathname

test('runtime-image-list 返回本机镜像身份而不依赖镜像标签唯一性', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const docker = join(bin, 'docker')
  const node = process.execPath.replaceAll('\\', '\\\\').replaceAll("'", "'\\''")
  writeFileSync(docker, `#!/bin/sh
if [ "$1" = image ] && [ "$2" = ls ]; then
  printf '%s\\n' '{"Repository":"fixture/runtime","Tag":"v1"}'
  exit 0
fi
if [ "$1" = image ] && [ "$2" = inspect ]; then
  exec '${node}' -e 'console.log(JSON.stringify([{Id:"sha256:${'a'.repeat(64)}",Architecture:"amd64",Os:"linux",Config:{Labels:{"org.ai-agent-harness.dsh.image-build-fingerprint":"fixture"}},RepoTags:["fixture/runtime:v1"]}]))'
fi
exit 2
`, { mode: 0o755 })
  chmodSync(docker, 0o755)
  const result = spawnSync(process.execPath, ['--experimental-strip-types', join(repo, 'platform/deploy/cli.mts'), 'runtime-image-list', '--program-root', repo, '--data-root', root, '--arch', 'amd64'], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.items.length, 1)
  assert.equal(report.items[0].id, `sha256:${'a'.repeat(64)}`)
  assert.equal(report.items[0].tags[0], 'fixture/runtime:v1')
})

test('runtime-image-prune 只返回保护清单，不自动删除 Docker 镜像', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-image-state-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const result = spawnSync(process.execPath, ['--experimental-strip-types', join(repo, 'platform/deploy/cli.mts'), 'runtime-image-prune', '--data-root', root, '--environment', 'lab', '--dry-run'], {
    cwd: repo, encoding: 'utf8', env: process.env,
  })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.dry_run, true)
  assert.deepEqual(report.protected_image_ids, [])
})

test('runtime-image 实例切换拒绝路径穿越名称', () => {
  assert.throws(() => updateRuntimeInstance(repo, '/tmp/runtime-image-test', '../outside', {
    id: `sha256:${'a'.repeat(64)}`, tag: 'fixture/runtime:v1', fingerprint: `sha256:${'b'.repeat(64)}`, arch: 'amd64',
  }), /实例名无效/)
})
