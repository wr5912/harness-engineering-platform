import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { collectEntries, sha256Text } from '@harness-engineering-platform/hep-deploy/manifest'
import { bindRuntimeBundle, bindSdkControlBundle, businessRuntimeEntry, runtimeBundleRoot } from './runtime-bundle.mts'

const oldHost = 'business/host/dist/runtime.js'
const oldControl = 'business/control/dist/runtime.js'
const nativeHost = 'business/packages/hep-business-runtime/lib/index.js'
const nativeControl = 'business/packages/hep-business-control-client'
const controlBinding = `${nativeControl}/contracts/binding.ts`
const layout = 'business/runtime-layout.json'
const manifest = '{"schemaVersion":1,"layout":"independent-packages"}\n'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'runtime-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function write(root, path, content = '') {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  chmodSync(file, 0o644)
}

function archive(data, scratch) {
  const entries = collectEntries(scratch)
  const digest = sha256Text(JSON.stringify(entries.map(entry => [entry.type, entry.path,
    entry.type === 'file' ? entry.sha256 : entry.target, entry.mode ?? null])))
  const root = runtimeBundleRoot(data, digest)
  mkdirSync(dirname(root), { recursive: true })
  renameSync(scratch, root)
  return { digest, root }
}

test('当前业务 Runtime 缺少布局声明时拒绝旧、新制品目录', t => {
  const root = fixture(t)
  write(root, oldHost)
  assert.throws(() => businessRuntimeEntry(root), /独立业务 Runtime 装配声明缺失或无效/)
  write(root, 'business/packages/hep-business-runtime/package.json', '{}')
  write(root, nativeHost)
  assert.throws(() => businessRuntimeEntry(root), /独立业务 Runtime 装配声明缺失或无效/)
})

test('当前业务 Runtime 缺少原生入口文件时拒绝使用旧入口', t => {
  const root = fixture(t)
  write(root, layout, manifest)
  write(root, oldHost)
  write(root, 'business/packages/hep-business-runtime/package.json', '{}')
  assert.throws(() => businessRuntimeEntry(root), /当前业务 Runtime 缺少独立包制品.*lib\/index\.js/)
  write(root, nativeHost)
  assert.equal(businessRuntimeEntry(root), nativeHost)
})

test('当前 R01 归档固定启动合同，普通模式无需打入 R02', t => {
  const root = fixture(t), data = join(root, 'data'), current = join(root, 'current')
  const host = 'business/packages/hep-business-runtime'
  const boot = host + '/contracts/boot.ts'
  const source = new URL('../../../packages/runtime/hep-business-runtime/', import.meta.url)
  const selection = { control: false, feedback: false, mcp: false }
  write(current, layout, manifest)
  write(current, host + '/package.json', readFileSync(new URL('package.json', source)))
  write(current, nativeHost)
  assert.throws(() => bindRuntimeBundle(data, current, selection, undefined, true), /缺少启动合同/)
  const body = readFileSync(new URL('contracts/boot.ts', source))
  write(current, boot, body)
  const fixed = bindRuntimeBundle(data, current, selection, undefined, true)
  assert.deepEqual(readFileSync(join(fixed.root, boot)), body)
  assert.equal(existsSync(join(fixed.root, nativeControl)), false)
  write(current, boot, 'export const updated = true\n')
  assert.notEqual(bindRuntimeBundle(data, current, selection, undefined, true).sha256, fixed.sha256)
  assert.deepEqual(bindRuntimeBundle(data, current, selection, fixed.sha256), fixed)
})

test('启用反馈的固定 Runtime 要求 R03 私有制品，并带上 C02 浏览器入口', t => {
  const root = fixture(t), data = join(root, 'data'), current = join(root, 'current')
  const artifacts = [
    ['runtime/hep-business-runtime', ['lib/index.js', 'contracts/boot.ts']],
    ['runtime/hep-business-feedback', ['lib/index.js', 'lib/path.js', 'contracts/evidence.ts']],
    ['client/hep-business-feedback-client', ['lib/index.js', 'lib/client.js']],
  ]
  write(current, layout, manifest)
  for (const [directory, files] of artifacts) {
    const prefix = `business/packages/${directory.split('/')[1]}`
    const source = new URL(`../../../packages/${directory}/`, import.meta.url)
    write(current, `${prefix}/package.json`, readFileSync(new URL('package.json', source)))
    for (const file of files) write(current, `${prefix}/${file}`, '本机固定制品夹具')
  }
  const selection = { control: false, feedback: true, mcp: false }
  const evidence = 'business/packages/hep-business-feedback/lib/evidence.js'
  assert.throws(() => bindRuntimeBundle(data, current, selection, undefined, true), /hep-business-feedback\/lib\/evidence\.js/)
  write(current, evidence, '私有反馈制品')
  const fixed = bindRuntimeBundle(data, current, selection, undefined, true)
  assert.equal(readFileSync(join(fixed.root, evidence), 'utf8'), '私有反馈制品')
  assert.ok(existsSync(join(fixed.root, 'business/packages/hep-business-feedback-client/lib/client.js')))
  assert.deepEqual(bindRuntimeBundle(data, current, selection, fixed.sha256), fixed)
})

test('固定历史 Runtime 仅使用已封存的制品，缺少控制制品时拒绝从当前目录补齐', t => {
  const root = fixture(t), scratch = join(root, 'scratch'), data = join(root, 'data'), current = join(root, 'current')
  write(scratch, 'business/host/package.json', '{}')
  write(scratch, oldHost, '历史 Runtime')
  const { digest } = archive(data, scratch)
  for (const path of ['business/control/package.json', oldControl, 'business/control/dist/contracts.js',
    'business/control/dist/core.js', 'business/control/dist/dsh-adapter.js']) write(current, path)
  assert.equal(bindRuntimeBundle(data, current, { control: false, feedback: false, mcp: false }, digest).sha256, digest)
  assert.throws(() => bindRuntimeBundle(data, current, { control: true, feedback: false, mcp: false }, digest),
    /固定.*Runtime.*缺少已选制品/)
})

test('固定历史 Runtime 按原摘要和完整归档挂载', t => {
  const root = fixture(t), scratch = join(root, 'scratch'), data = join(root, 'data')
  write(scratch, 'business/host/package.json', '{}')
  write(scratch, oldHost)
  write(scratch, oldControl)
  const prior = archive(data, scratch)
  const result = bindRuntimeBundle(data, join(root, 'current'), { control: false, feedback: false, mcp: false }, prior.digest)
  assert.deepEqual(result, { sha256: prior.digest, root: prior.root })
  write(prior.root, oldHost, '已变更')
  assert.throws(() => bindRuntimeBundle(data, join(root, 'current'), { control: false, feedback: false, mcp: false }, prior.digest), /摘要改变/)
})

function writeNativeControl(root, controlManifest) {
  write(root, layout, manifest)
  write(root, 'business/packages/hep-business-runtime/package.json', '{}')
  write(root, nativeHost)
  write(root, `${nativeControl}/package.json`, controlManifest)
  for (const file of ['index', 'contracts', 'core', 'dsh-adapter']) write(root, `${nativeControl}/lib/${file}.js`)
}

test('SDK 仅固定 R02 独立包，原摘要复用和内容篡改均按本次挂载核对', t => {
  const root = fixture(t), data = join(root, 'data'), current = join(root, 'current')
  const currentManifest = readFileSync(new URL('../../../packages/runtime/hep-business-control-client/package.json', import.meta.url))
  write(current, `${nativeControl}/package.json`, currentManifest)
  for (const file of ['index', 'contracts', 'core', 'dsh-adapter']) write(current, `${nativeControl}/lib/${file}.js`, file)
  assert.throws(() => bindSdkControlBundle(data, current), /缺少.*contracts\/binding\.ts/)
  write(current, controlBinding, 'export const binding = 1\n')
  const fixed = bindSdkControlBundle(data, current)
  assert.equal(existsSync(join(fixed.root, '..', 'hep-business-runtime')), false)
  assert.equal(existsSync(join(runtimeBundleRoot(data, fixed.sha256), 'node_modules')), false)
  assert.deepEqual(bindSdkControlBundle(data, join(root, 'missing'), fixed.sha256), fixed)
  write(fixed.root, 'lib/dsh-adapter.js', 'changed')
  assert.throws(() => bindSdkControlBundle(data, current, fixed.sha256), /摘要改变/)
})

test('当前 Runtime 按 R02 的 manifest 固定冷绑定，缺件拒绝且普通 Runtime 摘要不变化', t => {
  const root = fixture(t), data = join(root, 'data'), current = join(root, 'current')
  const currentManifest = readFileSync(new URL('../../../packages/runtime/hep-business-control-client/package.json', import.meta.url), 'utf8')
  assert.equal(JSON.parse(currentManifest).exports['./binding'], './contracts/binding.ts')
  writeNativeControl(current, currentManifest)
  const ordinary = { control: false, feedback: false, mcp: false }, controlled = { ...ordinary, control: true }
  const pack = selection => bindRuntimeBundle(data, current, selection, undefined, true)
  const original = pack(ordinary)
  assert.equal(existsSync(join(original.root, nativeControl)), false)
  assert.throws(() => pack(controlled), /缺少.*contracts\/binding\.ts/)
  const mismatchedManifest = JSON.parse(currentManifest)
  mismatchedManifest.exports['./binding'] = './lib/contracts.js'
  write(current, `${nativeControl}/package.json`, JSON.stringify(mismatchedManifest))
  assert.throws(() => pack(controlled), /绑定合同声明无效/)
  write(current, `${nativeControl}/package.json`, currentManifest)
  write(current, controlBinding, 'export const binding = 1\n')
  const fixed = pack(controlled)
  assert.equal(readFileSync(join(fixed.root, controlBinding), 'utf8'), 'export const binding = 1\n')
  write(current, controlBinding, 'export const binding = 2\n')
  const next = pack(controlled)
  assert.notEqual(next.sha256, fixed.sha256)
  assert.equal(readFileSync(join(next.root, controlBinding), 'utf8'), 'export const binding = 2\n')
  assert.deepEqual(pack(ordinary), original)
  assert.deepEqual(bindRuntimeBundle(data, current, controlled, fixed.sha256), fixed)
  assert.equal(readFileSync(join(fixed.root, controlBinding), 'utf8'), 'export const binding = 1\n')
})

test('固定历史独立 Runtime 仍按原 R02 清单重用，冷绑定不从当前程序补入', t => {
  const root = fixture(t), data = join(root, 'data'), current = join(root, 'current'), old = join(root, 'old')
  writeNativeControl(old, JSON.stringify({ files: ['lib'], exports: { './contracts': './lib/contracts.js' } }))
  symlinkSync('/opt/dsh-standalone/dependencies/node_modules', join(old, 'node_modules'))
  const fixed = archive(data, old)
  const currentManifest = readFileSync(new URL('../../../packages/runtime/hep-business-control-client/package.json', import.meta.url), 'utf8')
  writeNativeControl(current, currentManifest)
  write(current, controlBinding, 'export const binding = 3\n')
  const installed = bindRuntimeBundle(data, current, { control: true, feedback: false, mcp: false }, fixed.digest)
  assert.deepEqual(installed, { sha256: fixed.digest, root: fixed.root })
  assert.equal(existsSync(join(installed.root, controlBinding)), false)
  assert.ok(existsSync(join(installed.root, nativeControl, 'lib/contracts.js')))
})
