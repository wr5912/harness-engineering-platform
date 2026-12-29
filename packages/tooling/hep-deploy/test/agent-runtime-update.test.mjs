import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import test from 'node:test'
import { authoredHarnessFiles, harnessDigest } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { updateAgentRuntime } from '../agent/runtime/update.mts'
import { writeCompactRuntime } from '../agent/runtime/compact.mts'

const programRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const image = { tag: 'dsh:current', id: 'sha256:' + 'a'.repeat(64), fingerprint: 'sha256:' + 'b'.repeat(64) }

function fixture(t) {
  const parent = mkdtempSync(join(tmpdir(), 'agent-runtime-update-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'installed')
  mkdirSync(join(root, 'harness/dsh-home/sessions'), { recursive: true })
  mkdirSync(join(root, 'project-workspace'), { recursive: true })
  writeFileSync(join(root, 'harness/harness.yaml'), "schema_version: '3.0'\n")
  writeFileSync(join(root, 'harness/dsh-home/sessions/session'), '原始会话')
  return root
}

function nativeSource(root, profile = 'web') {
  const harness = join(root, 'harness')
  return { agentId: 'alpha', profile, paths: { home: 'harness/dsh-home' }, harnessSha256: harnessDigest(harness),
    files: authoredHarnessFiles(harness) }
}

test('原生独立包刷新运行器保留标准 Runtime 归档摘要及会话', async t => {
  const root = fixture(t)
  const previous = { tag: 'dsh:previous', id: 'sha256:' + 'c'.repeat(64), fingerprint: 'sha256:' + 'd'.repeat(64), archive: 'images/dsh-runtime.tar' }
  await writeCompactRuntime(root, { programRoot, arch, agentId: 'alpha', imageTag: previous.tag,
    imageId: previous.id, imageFingerprint: previous.fingerprint, experimentId: 'business:alpha', presetId: 'alpha', profilePatch: 'alpha.yml' })
  mkdirSync(join(root, 'images'))
  const archive = '上一个标准镜像归档'
  writeFileSync(join(root, previous.archive), archive)
  previous.archiveSha256 = createHash('sha256').update(archive).digest('hex')
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image: previous,
    source: nativeSource(root) }))
  const configuration = join(root, 'config/deployment.env')
  writeFileSync(configuration, readFileSync(configuration, 'utf8') + '\nAGENT_PORT=18506\n')
  const savedConfiguration = readFileSync(configuration, 'utf8')
  const savedManifest = readFileSync(manifest, 'utf8')
  assert.throws(() => updateAgentRuntime(root, programRoot, image), /保留已安装.*平台标准 Runtime/)
  assert.throws(() => updateAgentRuntime(root, programRoot, { ...image, id: previous.id }), /保留已安装.*平台标准 Runtime/)
  assert.equal(readFileSync(configuration, 'utf8'), savedConfiguration)
  assert.equal(readFileSync(manifest, 'utf8'), savedManifest)
  assert.equal(readFileSync(join(root, previous.archive), 'utf8'), '上一个标准镜像归档')
  const observed = { tag: image.tag, id: previous.id, fingerprint: previous.fingerprint }
  const result = await updateAgentRuntime(root, programRoot, observed)
  const config = parseEnv(readFileSync(configuration, 'utf8'))
  assert.equal(config.IMAGE_ID, previous.id)
  assert.equal(config.IMAGE_TAG, observed.tag)
  assert.equal(config.AGENT_PORT, '18506')
  assert.equal(result.restartRequired, true)
  assert.equal(readFileSync(join(root, previous.archive), 'utf8'), '上一个标准镜像归档')
  assert.equal(existsSync(join(result.backup, previous.archive)), false)
  assert.equal(readFileSync(join(root, 'harness/dsh-home/sessions/session'), 'utf8'), '原始会话')
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).image, { ...previous, tag: observed.tag, arch })
  assert.equal(parseEnv(readFileSync(join(result.backup, 'config/deployment.env'), 'utf8')).IMAGE_ID, previous.id)
  execFileSync(join(root, 'dsh-dev'), ['help'])
})

test('旧独立包继续使用原安装介质，刷新入口明确要求重新导出', t => {
  const root = fixture(t)
  const path = join(root, 'manifest.json')
  writeFileSync(path, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 2 }))
  assert.throws(() => updateAgentRuntime(root, programRoot, image), /重新导出安装/)
  assert.equal(readFileSync(join(root, 'harness/dsh-home/sessions/session'), 'utf8'), '原始会话')
  assert.equal(existsSync(join(root, 'dsh-dev')), false)
})

test('原生 SDK 更新备份完整适配目录和清单，写入失败恢复原件', async t => {
  const root = fixture(t)
  const previous = { tag: 'dsh:previous', id: 'sha256:' + 'c'.repeat(64), archive: 'images/dsh-runtime.tar' }
  await writeCompactRuntime(root, { programRoot, arch, agentId: 'alpha', imageTag: previous.tag, imageId: previous.id,
    experimentId: 'business:alpha', presetId: 'alpha', profilePatch: 'alpha.yml', profile: 'sdk' })
  const path = join(root, 'manifest.json'), adapter = join(root, 'runtime/sdk-adapter')
  rmSync(adapter, { recursive: true, force: true })
  writeFileSync(path, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image: previous,
    source: nativeSource(root, 'sdk') }))
  const installedImage = { tag: image.tag, id: previous.id }
  updateAgentRuntime(root, programRoot, installedImage)
  const deployed = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(deployed.sdkAdapter?.schemaVersion, 7)
  assert.match(deployed.sdkAdapter.sha256, /^[a-f0-9]{64}$/)
  const runner = 'runtime/sdk-adapter/sdk-runner.mts', original = readFileSync(join(root, runner))
  assert.ok(deployed.files.some(file => file.path === runner && file.type === 'file'))
  const bootstrap = 'runtime/sdk-adapter/standalone-bootstrap.js'
  assert.match(readFileSync(join(root, bootstrap), 'utf8'), /sdk-example-file/)
  assert.ok(deployed.files.some(file => file.path === bootstrap && file.type === 'file'))
  const controlManifest = 'runtime/sdk-adapter/r02/package.json'
  assert.ok(deployed.files.some(file => file.path === controlManifest && file.type === 'file'))
  const control = readFileSync(join(root, controlManifest))

  const result = updateAgentRuntime(root, programRoot, installedImage)
  assert.deepEqual(readFileSync(join(result.backup, runner)), original)
  assert.deepEqual(readFileSync(join(result.backup, controlManifest)), control)
  assert.deepEqual(JSON.parse(readFileSync(join(result.backup, 'manifest.json'), 'utf8')).sdkAdapter, deployed.sdkAdapter)
  assert.equal(readFileSync(join(root, 'harness/dsh-home/sessions/session'), 'utf8'), '原始会话')

  const deployment = join(root, 'config/deployment.env'), before = readFileSync(deployment)
  const oldManifest = readFileSync(path), write = fs.writeFileSync
  const failure = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    if (name === path) throw new Error('模拟新运行器就位后的清单落盘异常')
    return write(name, ...args)
  })
  syncBuiltinESMExports()
  try {
    const replacement = { ...installedImage, tag: 'dsh:recovery-check' }
    assert.throws(() => updateAgentRuntime(root, programRoot, replacement), /模拟新运行器就位后的清单落盘异常/)
  } finally {
    failure.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(readFileSync(join(root, runner)), original)
  assert.deepEqual(readFileSync(path), oldManifest)
  assert.deepEqual(readFileSync(deployment), before)
})
