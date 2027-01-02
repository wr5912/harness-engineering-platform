import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import test from 'node:test'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { authoredHarnessFiles, harnessDigest } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { readCurrentAgentPackage, updateAgentRuntime } from '../agent/runtime/update.mts'
import { writeCompactRuntime } from '../agent/runtime/compact.mts'
import { beginRuntimeReplacement } from '../../../runtime/hep-business-runtime/adapter/standalone/runtime-replacement.mts'
import { expectedImage } from '../image.mts'

const programRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const platform = expectedImage(programRoot, arch)
const image = { tag: 'dsh:current', id: 'sha256:' + 'a'.repeat(64), fingerprint: platform.fingerprint }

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
  const previous = { ...image, tag: 'dsh:previous', id: 'sha256:' + 'c'.repeat(64), archive: 'images/dsh-runtime.tar' }
  await writeCompactRuntime(root, { programRoot, arch, agentId: 'alpha', imageTag: previous.tag,
    imageId: previous.id, imageFingerprint: previous.fingerprint, experimentId: 'business:alpha', presetId: 'alpha', profilePatch: 'alpha.yml' })
  mkdirSync(join(root, 'images'))
  const archive = Buffer.alloc(2 * 1024 * 1024 + 1, 0x52)
  writeFileSync(join(root, previous.archive), archive)
  previous.archiveSha256 = createHash('sha256').update(archive).digest('hex')
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch, mode: 'offline' }, image: previous,
    source: nativeSource(root) }))
  const configuration = join(root, 'config/deployment.env')
  writeFileSync(configuration, readFileSync(configuration, 'utf8') + '\nAGENT_PORT=18506\n')
  const savedConfiguration = readFileSync(configuration, 'utf8')
  const savedManifest = readFileSync(manifest, 'utf8')
  assert.throws(() => updateAgentRuntime(root, programRoot, image), /保留已安装.*平台标准 Runtime/)
  const otherFingerprint = 'sha256:' + 'd'.repeat(64)
  assert.throws(() => updateAgentRuntime(root, programRoot, { ...image, id: previous.id, fingerprint: otherFingerprint }), /保留已安装.*平台标准 Runtime/)
  assert.equal(readFileSync(configuration, 'utf8'), savedConfiguration)
  assert.equal(readFileSync(manifest, 'utf8'), savedManifest)
  assert.deepEqual(readFileSync(join(root, previous.archive)), archive)
  const observed = { tag: image.tag, id: previous.id, fingerprint: previous.fingerprint }
  const instance = openConfigLock(join(root, 'state/instance.lock'))
  try {
    assert.ok(tryConfigLock(instance))
    assert.throws(() => updateAgentRuntime(root, programRoot, observed), /实例正在执行运维操作/)
  } finally { closeSync(instance) }
  assert.equal(readFileSync(configuration, 'utf8'), savedConfiguration)
  const retained = join(root, previous.archive)
  rmSync(retained)
  assert.throws(() => updateAgentRuntime(root, programRoot, observed), /原始归档缺失或摘要不符/)
  writeFileSync(retained, '其他字节')
  assert.throws(() => updateAgentRuntime(root, programRoot, observed), /原始归档缺失或摘要不符/)
  assert.equal(readFileSync(manifest, 'utf8'), savedManifest)
  assert.equal(readFileSync(configuration, 'utf8'), savedConfiguration)
  assert.equal(existsSync(join(root, 'state/runtime-updates')), false)
  writeFileSync(retained, archive)
  const docker = join(dirname(root), 'bin/docker')
  const trace = join(dirname(root), 'image-requests.jsonl')
  const probe = ({ id, tag, fingerprint }) => ({ Id: id, Architecture: arch, Os: 'linux', RepoTags: [tag],
    Config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } } })
  mkdirSync(dirname(docker))
  writeFileSync(docker, `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const [command, action, target] = process.argv.slice(2)
if (command !== 'image' || action !== 'inspect') process.exit(2)
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(target) + '\\n')
if (target === ${JSON.stringify(previous.id)} && !process.env.FIXTURE_RUNTIME_MISSING) {
  console.log(${JSON.stringify(JSON.stringify([probe(observed)]))})
} else if (target === ${JSON.stringify(platform.tag)} || target === ${JSON.stringify(previous.tag)}) {
  console.log(${JSON.stringify(JSON.stringify([probe({ ...platform, id: image.id })]))})
} else process.exit(1)
`, { mode: 0o700 })
  const cli = new URL('../cli.mts', import.meta.url)
  const run = (missing = false) => spawnSync(process.execPath, [fileURLToPath(cli), 'agent-runtime-update', '--prefix', root],
    { env: { ...process.env, PATH: dirname(docker) + ':' + process.env.PATH, ...(missing && { FIXTURE_RUNTIME_MISSING: '1' }) }, encoding: 'utf8' })
  const rejected = run(true)
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /与独立包登记的标准 Runtime 不符/)
  assert.equal(readFileSync(manifest, 'utf8'), savedManifest)
  writeFileSync(trace, '')
  const refreshed = run()
  assert.equal(refreshed.status, 0, refreshed.stderr || refreshed.stdout)
  assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [previous.id])
  const result = JSON.parse(refreshed.stdout)
  assert.equal(readFileSync(configuration, 'utf8'), savedConfiguration)
  const config = parseEnv(savedConfiguration)
  assert.equal(config.IMAGE_ID, previous.id)
  assert.equal(config.IMAGE_TAG, previous.tag)
  assert.equal(result.image, observed.tag)
  assert.equal(config.AGENT_PORT, '18506')
  assert.equal(result.restartRequired, true)
  assert.deepEqual(readFileSync(join(root, previous.archive)), archive)
  assert.equal(existsSync(join(result.backup, previous.archive)), false)
  assert.equal(readFileSync(join(root, 'harness/dsh-home/sessions/session'), 'utf8'), '原始会话')
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).image, previous)
  assert.equal(existsSync(join(result.backup, 'config/deployment.env')), false)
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

test('独立运行器拒绝由没有恢复协议的程序来源刷新', t => {
  const root = fixture(t)
  const manifest = join(root, 'manifest.json')
  const before = JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image, source: nativeSource(root) })
  writeFileSync(manifest, before)
  const oldProgram = join(dirname(root), 'previous-program')
  mkdirSync(oldProgram)
  const cli = new URL('../cli.mts', import.meta.url)
  const result = spawnSync(process.execPath, [fileURLToPath(cli), 'agent-runtime-update', '--prefix', root, '--program-root', oldProgram],
    { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /所选程序来源不支持当前独立运行器的更新恢复/)
  assert.equal(readFileSync(manifest, 'utf8'), before)
  assert.equal(existsSync(join(root, 'state')), false)
})

test('独立运行器拒绝与现场 Runtime 构建指纹不同的程序', t => {
  const root = fixture(t)
  const manifest = join(root, 'manifest.json')
  const previous = { ...image, fingerprint: 'sha256:' + 'd'.repeat(64) }
  const before = JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image: previous, source: nativeSource(root) })
  writeFileSync(manifest, before)
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/deployment.env'), 'AGENT_PORT=18506\n')
  assert.throws(() => updateAgentRuntime(root, programRoot, previous), /程序来源与独立包登记的标准 Runtime 构建指纹不符/)
  assert.equal(existsSync(join(root, 'state/runtime-updates')), false)
  assert.equal(readFileSync(manifest, 'utf8'), before)
})

test('原生 SDK 更新备份完整适配目录和清单，写入失败恢复原件', async t => {
  const root = fixture(t)
  const previous = { ...image, tag: 'dsh:previous', id: 'sha256:' + 'c'.repeat(64), archive: 'images/dsh-runtime.tar' }
  await writeCompactRuntime(root, { programRoot, arch, agentId: 'alpha', imageTag: previous.tag, imageId: previous.id,
    imageFingerprint: previous.fingerprint,
    experimentId: 'business:alpha', presetId: 'alpha', profilePatch: 'alpha.yml', profile: 'sdk' })
  const path = join(root, 'manifest.json'), adapter = join(root, 'runtime/sdk-adapter')
  rmSync(adapter, { recursive: true, force: true })
  writeFileSync(path, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image: previous,
    source: nativeSource(root, 'sdk') }))
  const installedImage = { ...image, id: previous.id }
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

  const originalDirectory = statSync(adapter).ino
  const result = updateAgentRuntime(root, programRoot, installedImage)
  assert.equal(statSync(join(result.backup, 'runtime/sdk-adapter')).ino, originalDirectory)
  assert.deepEqual(readFileSync(join(result.backup, runner)), original)
  assert.deepEqual(readFileSync(join(result.backup, controlManifest)), control)
  assert.deepEqual(JSON.parse(readFileSync(join(result.backup, 'manifest.json'), 'utf8')).sdkAdapter, deployed.sdkAdapter)
  assert.equal(readFileSync(join(root, 'harness/dsh-home/sessions/session'), 'utf8'), '原始会话')

  const deployment = join(root, 'config/deployment.env'), before = readFileSync(deployment)
  const installedDirectory = statSync(adapter).ino
  const oldManifest = readFileSync(path), write = fs.writeFileSync
  const failure = t.mock.method(fs, 'writeFileSync', (name, ...args) => {
    if (typeof name === 'string' && dirname(dirname(name)) === join(root, 'state/.tmp/work')
      && name.endsWith('/manifest.json')) throw new Error('模拟新运行器就位后的清单落盘异常')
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
  assert.equal(statSync(adapter).ino, installedDirectory)
})

function assertStaleOperationBlocked(root, pending, launcher) {
  const delayed = join(dirname(root), 'delayed-runtime-update.json')
  renameSync(pending, delayed)
  const name = 'isolated-standalone-recovery-test'
  const owner = createHash('sha256').update(root).digest('hex')
  writeFileSync(join(root, 'state/instance.json'), JSON.stringify({ root, project: name, owner }))
  const concurrent = join(dirname(root), 'concurrent-runtime-update.mjs')
  writeFileSync(concurrent, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const open = fs.openSync
fs.openSync = (path, ...args) => {
  if (path === ${JSON.stringify(join(root, 'state/instance.lock'))}) {
    fs.renameSync(${JSON.stringify(delayed)}, ${JSON.stringify(pending)})
  }
  return open(path, ...args)
}
syncBuiltinESMExports()
`)
  const blocked = spawnSync(launcher, ['stop'], { encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '--import=' + concurrent } })
  assert.equal(blocked.status, 1, blocked.stderr)
  assert.match(blocked.stderr, /独立运行器有待恢复的刷新/)
  assert.equal(existsSync(pending), true)
}

test('刷新及首次恢复都被强制终止后，独立入口仍能恢复原清单、配置和会话', async t => {
  const root = fixture(t)
  await writeCompactRuntime(root, { programRoot, arch, agentId: 'alpha', imageTag: image.tag,
    imageId: image.id, imageFingerprint: image.fingerprint, experimentId: 'business:alpha', presetId: 'alpha', profilePatch: 'alpha.yml' })
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image,
    source: nativeSource(root) }))
  const priorRunner = join(root, 'runtime/dsh-dev.mjs')
  writeFileSync(priorRunner, "console.log('[]')\n")
  const paths = ['manifest.json', 'config/deployment.env', 'runtime/dsh-dev.mjs', 'harness/dsh-home/sessions/session']
  const before = paths.map(path => readFileSync(join(root, path)))
  const worker = new URL('../agent/runtime/update.mts', import.meta.url)
  const interrupted = spawnSync(process.execPath, ['--input-type=module', '-e', `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { updateAgentRuntime } from ${JSON.stringify(worker.href)}
const [root, program, config] = process.argv.slice(1)
const rename = fs.renameSync
fs.renameSync = (source, target) => {
  rename(source, target)
  if (target === root + '/manifest.json') process.kill(process.pid, 'SIGKILL')
}
syncBuiltinESMExports()
updateAgentRuntime(root, program, JSON.parse(config))
`, root, programRoot, JSON.stringify({ ...image, tag: 'dsh:interrupted' })], { encoding: 'utf8' })
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr)
  const pending = join(root, 'state/runtime-updates/pending.json')
  assert.equal(JSON.parse(readFileSync(pending, 'utf8')).phase, 'applying')
  assert.notDeepEqual(readFileSync(manifest), before[0])
  const deployment = join(root, 'config/deployment.env')
  const duringUpdate = before[1].toString() + '\nAGENT_PORT=18516\n'
  writeFileSync(deployment, duringUpdate)
  before[1] = Buffer.from(duringUpdate)
  const launcher = join(root, 'dsh-dev')
  assertStaleOperationBlocked(root, pending, launcher)
  const hook = join(dirname(root), 'interrupt-recovery.mjs')
  writeFileSync(hook, `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const rename = fs.renameSync
fs.renameSync = (source, target) => {
  rename(source, target)
  if (target === process.env.FIXTURE_RECOVERY_KILL_PATH) process.kill(process.pid, 'SIGKILL')
}
syncBuiltinESMExports()
`)
  const interruptedRecovery = spawnSync(launcher, ['ps'], { encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '--import=' + hook, FIXTURE_RECOVERY_KILL_PATH: manifest } })
  assert.equal(interruptedRecovery.signal, 'SIGKILL', interruptedRecovery.stderr)
  assert.equal(existsSync(pending), true)
  assert.notDeepEqual(readFileSync(priorRunner), before[2])
  const interruptedCleanup = spawnSync(launcher, ['ps'], { encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '--import=' + hook, FIXTURE_RECOVERY_KILL_PATH: priorRunner } })
  assert.equal(interruptedCleanup.signal, 'SIGKILL', interruptedCleanup.stderr)
  assert.equal(JSON.parse(readFileSync(pending, 'utf8')).phase, 'restored')
  assert.deepEqual(paths.map(path => readFileSync(join(root, path))), before)
  assert.equal(execFileSync(launcher, ['ps'], { encoding: 'utf8' }).trim(), '[]')
  const edited = duringUpdate.replace('AGENT_PORT=18516', 'AGENT_PORT=18517')
  writeFileSync(deployment, edited)
  assert.deepEqual(readCurrentAgentPackage(root).image, image)
  assert.equal(existsSync(pending), false)
  assert.deepEqual(readdirSync(join(root, 'state/runtime-updates')), [])
  assert.equal(readdirSync(join(root, 'state/.tmp/work')).some(name => name.startsWith('operation-agent-runtime-')), false)
  assert.equal(readFileSync(deployment, 'utf8'), edited)
})

test('刷新准备阶段中断，重入保留前代运行器仍可修改的部署配置', t => {
  const root = fixture(t), entrypoint = 'runtime/dsh-dev.mjs', deployment = 'config/deployment.env'
  const work = join(root, 'state/.tmp/work')
  for (const path of ['runtime', 'config', 'state/.tmp/work']) mkdirSync(join(root, path), { recursive: true })
  writeFileSync(join(root, entrypoint), '原运行器')
  writeFileSync(join(root, deployment), 'AGENT_PORT=18516\n')
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ kind: 'standalone-agent', schemaVersion: 3, package: { arch }, image,
    source: nativeSource(root) }))
  const prepared = mkdtempSync(join(work, 'operation-agent-runtime-'))
  beginRuntimeReplacement(root, prepared, [entrypoint, 'manifest.json'])
  writeFileSync(join(root, deployment), 'AGENT_PORT=18517\n')
  assert.deepEqual(readCurrentAgentPackage(root).image, image)
  assert.equal(readFileSync(join(root, deployment), 'utf8'), 'AGENT_PORT=18517\n')
  assert.equal(readFileSync(join(root, entrypoint), 'utf8'), '原运行器')
  assert.deepEqual(readdirSync(join(root, 'state/runtime-updates')), [])
  assert.equal(existsSync(prepared), false)
})
