import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import test from 'node:test'
import { overrideProgramRoot } from '../../testkit/index.mts'

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-rpc-'))
  t.after(overrideProgramRoot(root))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  symlinkSync(new URL('../node_modules', import.meta.url), join(root, 'node_modules'), 'dir')
  mkdirSync(join(root, 'platform/deploy'), { recursive: true })
  writeFileSync(join(root, 'platform/deploy/cli.mts'), `await new Promise(resolve => setTimeout(resolve, 120)); console.log(JSON.stringify({ args: process.argv.slice(2) }))`)
  const outfile = join(root, 'instances.mjs')
  await build({ entryPoints: [new URL('../src/instances/index.ts', import.meta.url).pathname], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
  const { createInstancesHandler } = await import(pathToFileURL(outfile).href)
  return { root, handler: createInstancesHandler(root) }
}

test('Runtime RPC 以异步 CLI 执行，保留环境/来源证据参数且不阻塞平台计时器', async t => {
  const { handler } = await fixture(t)
  let ticked = false
  const timer = setTimeout(() => { ticked = true }, 20)
  const result = await handler('runtime-images/validate', { image: 'sha256:target', evidence: '/srv/build.json', arch: 'amd64' }, new AbortController().signal)
  clearTimeout(timer)
  assert.equal(ticked, true)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(result.value.args.includes('runtime-image-validate'))
  assert.deepEqual(result.value.args.slice(-4), ['--image', 'sha256:target', '--evidence', '/srv/build.json'])
})

test('Runtime 登记经独立写操作传递完整 ID 和服务器证据路径', async t => {
  const { handler } = await fixture(t)
  const id = `sha256:${'a'.repeat(64)}`
  const result = await handler('runtime-images/register', { image: id, evidence: '/srv/build.json' }, new AbortController().signal)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(result.value.args.includes('runtime-image-register'))
  assert.deepEqual(result.value.args.slice(-4), ['--image', id, '--evidence', '/srv/build.json'])
})

test('Runtime 就绪检查使用当前工作区，调用方不能覆盖镜像选择', async t => {
  const { root, handler } = await fixture(t)
  const result = await handler('runtime-images/readiness',
    { environment: 'other', arch: 'arm64', image: 'fixture:other' }, new AbortController().signal)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.value.args, ['runtime-image-readiness', '--data-root', root, '--program-root', root])
})

test('Runtime prune RPC 默认只读预览，显式 false 才执行清理', async t => {
  const { handler } = await fixture(t)
  const preview = await handler('runtime-images/prune', {}, new AbortController().signal)
  const actual = await handler('runtime-images/prune', { dry_run: false, image_ids: ['sha256:chosen'] }, new AbortController().signal)
  assert.equal(preview.ok, true); assert.equal(actual.ok, true)
  assert.ok(preview.value.args.includes('--dry-run'))
  assert.ok(!actual.value.args.includes('--dry-run'))
  assert.equal(actual.value.args[actual.value.args.indexOf('--image-ids-json') + 1], JSON.stringify(['sha256:chosen']))
})

test('已启动的 Runtime 切换不因连接中断杀死子进程，dry-run 原样透传', async t => {
  const { handler } = await fixture(t), controller = new AbortController()
  const task = handler('runtime-images/update-instance', { instance: 'runtime-fixture', image_id: 'sha256:target', image_tag: 'runtime:target', fingerprint: 'sha256:fingerprint', dry_run: true }, controller.signal)
  setTimeout(() => controller.abort(), 20)
  const result = await task
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(result.value.args.includes('--dry-run'))
  assert.ok(result.value.args.includes('runtime-fixture'))
})

test('Runtime 切换RPC允许无tag镜像，CLI显示引用直接使用immutable ID', async t => {
  const { handler } = await fixture(t)
  const result = await handler('runtime-images/update-instance', { instance: 'runtime-fixture', image_id: 'sha256:immutable', fingerprint: 'sha256:fingerprint' }, new AbortController().signal)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.args[result.value.args.indexOf('--image-tag') + 1], 'sha256:immutable')
})
