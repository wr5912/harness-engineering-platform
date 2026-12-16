import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { writeCompactRuntime } from '../agent/runtime/compact.mts'
import { writeZipInstaller, zipCreate } from '../fsutil.mts'
import { sha256File } from '../manifest.mts'

const programRoot = fileURLToPath(new URL('../../..', import.meta.url))
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const fingerprint = 'sha256:' + 'a'.repeat(64)
const imageConfig = JSON.stringify({ architecture: arch, os: 'linux',
  config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } } })
const imageDigest = createHash('sha256').update(imageConfig).digest('hex')
const imageId = `sha256:${imageDigest}`
const { cli_version: version } = JSON.parse(readFileSync(join(programRoot, 'runtime/adapters/dsh-container/source.lock.json'), 'utf8'))

function writeRuntimeArchive(archive, staging, config) {
  const configFile = createHash('sha256').update(config).digest('hex') + '.json'
  mkdirSync(staging, { recursive: true })
  writeFileSync(join(staging, configFile), config)
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify([{ Config: configFile, RepoTags: ['dsh:zz-test'], Layers: [] }]))
  execFileSync('tar', ['-C', staging, '-cf', archive, 'manifest.json', configFile])
}

async function fixture(t, profile = 'web') {
  const parent = mkdtempSync(join(tmpdir(), 'hep agent target-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'source'), bin = join(parent, 'bin'), trace = join(parent, 'docker.jsonl')
  mkdirSync(bin)
  for (const path of ['workspace/project', 'presets', 'managed']) mkdirSync(join(root, 'harness/dsh', path), { recursive: true })
  writeFileSync(join(root, 'harness/harness.yaml'), 'agent: {id: zz-test-node}\nloadable_assets: {preset_id: zz-test-node}\nproject_workspace: {path: dsh/workspace/project}\n')
  writeFileSync(join(root, 'harness/dsh/workspace/project/original.md'), '业务工作区种子')
  await writeCompactRuntime(root, {
    programRoot, arch, agentId: 'zz-test-node', profile,
    imageTag: 'dsh:zz-test', imageId, imageFingerprint: fingerprint,
  })
  const archive = 'images/dsh-runtime.tar', archivePath = join(root, archive)
  mkdirSync(join(root, 'images'))
  writeRuntimeArchive(archivePath, join(parent, 'image-archive'), imageConfig)
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 3, kind: 'standalone-agent', source: { agentId: 'zz-test-node', profile },
    package: { arch }, image: { id: imageId, arch, fingerprint, archive, archiveSha256: sha256File(archivePath) },
  }))
  writeFileSync(join(root, 'config/seed/standalone.json'), '{}')
  writeFileSync(join(root, 'config/seed/environment.llm-api-key'), '{}')
  writeFileSync(join(root, 'runtime/bootstrap-docker.sh'), '#!/bin/sh\nexec docker compose version\n', { mode: 0o755 })
  for (const cmd of ['bash', 'dirname', 'realpath', 'mktemp', 'basename', 'chmod', 'unzip', 'rm', 'cat', 'flock', 'tar']) symlinkSync('/usr/bin/' + cmd, join(bin, cmd))
  const state = { trace, active: join(parent, 'active'), root: join(parent, 'root'), failure: join(parent, 'failure') }
  const docker = '#!' + process.execPath + '\nconst state = ' + JSON.stringify({ ...state, imageId, arch, fingerprint, version }) + '\n' + String.raw`
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { join } = require('node:path')
const args = process.argv.slice(2)
const index = args.indexOf('-f')
const root = args.includes('--project-directory') ? args[args.indexOf('--project-directory') + 1] : null
if (root) fs.writeFileSync(state.root, root)
fs.appendFileSync(state.trace, JSON.stringify(args) + '\n')
const active = state.active
const action = index >= 0 ? args[index + 2] : null
if (fs.existsSync(state.failure) && fs.readFileSync(state.failure, 'utf8') === action) { console.error('模拟 Compose 启动失败'); process.exit(37) }
if (args[0] === 'ps') {
  if (fs.existsSync(active) && (args[1] !== '-q' || fs.readFileSync(active, 'utf8') === 'running')) console.log('fixture-container')
} else if (args[0] === 'image' && args[3]?.startsWith('{{.Id}} {{.Os}}/{{.Architecture}} ')) {
  if (fs.existsSync(state.failure) && fs.readFileSync(state.failure, 'utf8') === 'image-missing') process.exit(1)
  console.log(state.imageId + ' linux/' + state.arch + ' ' + state.fingerprint)
} else if (args[0] === 'image' || args[0] === 'inspect' && args[2] === '{{.Image}}') {
  console.log(state.imageId)
} else if (args[0] === 'run') {
  console.log(fs.existsSync(state.failure) && fs.readFileSync(state.failure, 'utf8') === 'version' ? '0.2.1-rc.5' : state.version)
} else if (args[0] === 'inspect') {
  console.log(createHash('sha256').update(fs.readFileSync(state.root, 'utf8')).digest('hex'))
} else if (action === 'up') {
  if (args.includes('--abort-on-container-exit')) {
    const configuration = JSON.parse(fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8'))
    const input = configuration.services.dsh.volumes.find(mount => mount.target === '/opt/hep-sdk-input.json')
    if (!input?.read_only || !input.source.startsWith(join(root, 'state/.tmp/work/')) ||
        JSON.parse(fs.readFileSync(input.source, 'utf8')).session_id !== 'fixture-session') process.exit(38)
  }
  fs.writeFileSync(active, args.includes('--abort-on-container-exit') ? 'stopped' : 'running')
} else if (action === 'stop') {
  fs.writeFileSync(active, 'stopped')
} else if (action === 'down') {
  fs.rmSync(active, {force:true})
} else if (action === 'logs') {
  console.log('普通日志')
} else if (action === 'ps') {
  console.log('[]')
} else if (action === 'run' && args.includes('home-init')) {
  fs.mkdirSync(join(root, 'state/home/standalone'), {recursive:true})
  fs.writeFileSync(join(root, 'state/home/standalone/initialized.json'), '{}')
} else if (action === 'run' && args.includes('configure-mcp')) {
  fs.writeFileSync(join(root, 'state/configure-receipt'), String(fs.readFileSync(0).toString().split('\0').length))
} else if (action === 'run' && args.includes('configure')) {
  if (args.at(-1) !== '/dev/stdin' || JSON.parse(fs.readFileSync(0, 'utf8')).environment.FIXTURE !== 'isolated-fixture-secret') process.exit(39)
}
`
  writeFileSync(join(bin, 'docker'), docker, { mode: 0o755 })
  const accountHome = join(parent, 'account home'), preload = join(parent, 'private-account.cjs')
  mkdirSync(accountHome)
  writeFileSync(preload, `const os = require('node:os')
const userInfo = os.userInfo
os.userInfo = () => ({ ...userInfo(), homedir: ${JSON.stringify(accountHome)} })
require('node:module').syncBuiltinESMExports()
`)
  const installed = join(accountHome, 'standalone', 'zz-test-node')
  const scratch = join(parent, '.tmp/work')
  mkdirSync(scratch, { recursive: true })
  const env = { PATH: bin, HOME: parent, TMPDIR: scratch, NODE_OPTIONS: '--require=' + JSON.stringify(preload),
    HEP_PYTHON: '/missing-python', HARNESS_PYTHON: '/missing-python' }
  const command = (args, opts = {}) => {
    if (opts.fail) writeFileSync(state.failure, opts.fail)
    try { return spawnSync(opts.program ?? join(root, 'dsh-dev'), args, {
      env, cwd: parent, encoding: 'utf8', timeout: 20_000,
    }) } finally { rmSync(state.failure, { force: true }) }
  }
  const calls = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : []
  const runInstalled = (args, opts = {}) => command(args, { ...opts, program: join(installed, 'dsh-dev') })
  return { parent, root, accountHome, installed, env, command, runInstalled, calls }
}

const success = result => { assert.equal(result.status, 0, result.stderr || result.error?.message); return result.stdout }

test('随包 Node 在无宿主 Node/Python 的 PATH 中展开预览，调用原生 Web Profile', async t => {
  const f = await fixture(t)
  const output = JSON.parse(success(f.command(['up', '--dry-run', '--host', 'localhost', '--port', '18533'])))
  const service = output.compose.services.dsh
  assert.deepEqual(service.entrypoint.slice(-2), ['--expose-internals', '/opt/dsh/apps/cli/lib/bin.js'])
  assert.deepEqual(service.command.slice(0, 2), ['--profile', 'web'])
  assert.ok(service.command.includes('18533'))
  assert.deepEqual(service.ports, ['127.0.0.1:18533:18533'])
  const external = JSON.parse(success(f.command(['up', '--dry-run', '--host', 'agent.example.test', '--port', '18533'])))
  assert.deepEqual(external.compose.services.dsh.ports, ['18533:18533'])
  assert.equal(service.working_dir, '/work/project')
  assert.ok(service.volumes.some(mount => mount.target === '/work/project' && !mount.read_only))
  assert.ok(service.volumes.some(mount => mount.target === '/work/harness/workspace' && mount.read_only))
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(join(f.root, 'state')), false)
})

test('启动、停机、配置和清理使用同一实例身份，重启保留任务工作区', async t => {
  const f = await fixture(t)
  assert.match(success(f.command(['install', '--host', 'localhost', '--port', '18533'])), /localhost:18533/)
  assert.equal(JSON.parse(readFileSync(join(f.installed, 'state/instance.json'), 'utf8')).root, f.installed)
  assert.ok(f.calls().some(args => args.includes('--quiet') &&
    args[args.indexOf('-f') + 1].startsWith(join(f.installed, 'state/.tmp/work/operation-standalone-state-'))))
  assert.deepEqual(readdirSync(join(f.installed, 'state/.tmp/work')), [])
  assert.equal(existsSync(join(f.root, 'state')), false)
  const project = join(f.installed, 'state/project-workspace')
  assert.equal(readFileSync(join(project, 'original.md'), 'utf8'), '业务工作区种子')
  writeFileSync(join(project, 'task.md'), '本次任务')
  success(f.runInstalled(['up']))
  assert.notEqual(f.runInstalled(['up', '--port', '18534']).status, 0)
  assert.match(success(f.runInstalled(['up', '--replace', '--port', '18534'])), /localhost:18534/)
  assert.equal(readFileSync(join(project, 'task.md'), 'utf8'), '本次任务')
  const secret = 'isolated-fixture-secret'
  success(f.runInstalled(['configure', '--mcp-server', 'fixture', '--mcp-url', 'http://example.test/mcp', '--mcp-token', secret]))
  assert.ok(f.calls().some(args => args.includes('configure-mcp')))
  const config = join(f.parent, '.tmp/work/config.json')
  writeFileSync(config, JSON.stringify({ environment: { FIXTURE: secret } }))
  success(f.runInstalled(['configure', '--config-file', config]))
  assert.equal(readdirSync(join(f.installed, 'state/home/standalone')).some(name => name.startsWith('.configure-')), false)
  assert.ok(f.calls().every(args => !args.join(' ').includes(secret)))
  assert.match(success(f.runInstalled(['logs'])), /普通日志/)
  assert.equal(success(f.runInstalled(['url'])).trim(), 'http://localhost:18534/assistant/')
  success(f.runInstalled(['ps', '--all']))
  success(f.runInstalled(['stop']))
  success(f.runInstalled(['cleanup']))
  assert.equal(readFileSync(join(project, 'task.md'), 'utf8'), '本次任务')
  assert.equal(existsSync(join(f.installed, 'images/dsh-runtime.tar')), false)
  const missingImage = f.runInstalled(['up'], { fail: 'image-missing' })
  assert.notEqual(missingImage.status, 0)
  assert.match(missingImage.stderr, /原始 SHA-256 不符/)
  assert.ok(f.calls().every(args => !['build', 'save', 'pull', 'load'].includes(args[0])))
  success(f.runInstalled(['up']))
})

test('启动错误保留退出码和副本，SDK 安装仅准备环境并显式执行', async t => {
  const f = await fixture(t)
  const failed = f.command(['install'], { fail: 'up' })
  assert.equal(failed.status, 37)
  assert.match(failed.stderr, /模拟 Compose 启动失败/)
  assert.ok(existsSync(join(f.installed, 'state/project-workspace/original.md')))
  success(f.runInstalled(['up']))
  const sdk = await fixture(t, 'sdk')
  success(sdk.command(['install']))
  assert.ok(sdk.calls().every(args => !args.includes('--abort-on-container-exit')))
  assert.notEqual(sdk.runInstalled(['up']).status, 0)
  const input = join(sdk.parent, 'input.json')
  writeFileSync(input, JSON.stringify({ input: '列出本次待办', session_id: 'fixture-session' }))
  success(sdk.runInstalled(['sdk-run', '--input-file', input]))
  assert.ok(sdk.calls().some(args => args.includes('--abort-on-container-exit')))
  assert.equal(existsSync(join(sdk.installed, 'state/home/standalone/input.json')), false)
  assert.deepEqual(readdirSync(join(sdk.installed, 'state/.tmp/work')), [])
  const service = JSON.parse(readFileSync(join(sdk.installed, 'state/compose.yaml'), 'utf8')).services.dsh
  assert.ok(service.entrypoint.at(-1).endsWith('/sdk-runner.mts'))
  assert.equal(service.ports, undefined)
})

test('Web 和 SDK 安装拒绝旧 DSH 镜像，且未启动 Compose 或写入登记', async t => {
  for (const profile of ['web', 'sdk']) {
    const f = await fixture(t, profile)
    const result = f.command(['install'], { fail: 'version' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /实际 0\.2\.1-rc\.5/)
    assert.ok(result.stderr.includes(version))
    assert.ok(f.calls().some(args => args[0] === 'run' && args.at(-3) === imageId && args.at(-1) === '--version'))
    assert.ok(f.calls().every(args => args[0] !== 'compose' || args[1] === 'version'))
    assert.equal(existsSync(join(f.installed, 'state/instance.json')), false)
  }
})

test('离线安装在调用 Docker 前拒绝与原始 SHA-256 不符的 Runtime 归档', async t => {
  const f = await fixture(t)
  appendFileSync(join(f.root, 'images/dsh-runtime.tar'), Buffer.alloc(512))
  const result = f.command(['install'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /原始 SHA-256 不符/)
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(f.installed), false)
})

test('已运行实例的启动和配置拒绝替换原镜像归档或改写包清单', async t => {
  const f = await fixture(t)
  success(f.command(['install', '--host', 'localhost']))
  const archive = join(f.installed, 'images/dsh-runtime.tar')
  const manifest = join(f.installed, 'manifest.json')
  const record = join(f.installed, 'state/instance.json')
  const originalManifest = readFileSync(manifest, 'utf8')
  const originalRecord = readFileSync(record, 'utf8')
  const dockerCalls = f.calls()
  const reject = expected => {
    for (const args of [['up'], ['up', '--replace'], ['configure', '--mcp-server', 'fixture', '--mcp-url', 'http://127.0.0.1/mcp']]) {
      const result = f.runInstalled(args)
      assert.notEqual(result.status, 0, `dsh-dev ${args.join(' ')} 应拒绝未经登记的归档`)
      assert.match(result.stderr, expected)
    }
    assert.deepEqual(f.calls(), dockerCalls)
    assert.equal(readFileSync(record, 'utf8'), originalRecord)
  }
  appendFileSync(archive, Buffer.alloc(512))
  reject(/原始 SHA-256 不符/)
  const changed = JSON.parse(originalManifest)
  changed.image.archiveSha256 = sha256File(archive)
  writeFileSync(manifest, JSON.stringify(changed))
  reject(/与原始归档登记不一致/)
  writeFileSync(manifest, originalManifest)
  writeFileSync(archive, readFileSync(join(f.root, 'images/dsh-runtime.tar')))
  success(f.runInstalled(['up']))
})

test('从固定目录首次启动也校验归档内镜像身份，即使本机已有目标镜像', async t => {
  const f = await fixture(t)
  const archive = join(f.root, 'images/dsh-runtime.tar')
  const manifest = join(f.root, 'manifest.json')
  writeRuntimeArchive(archive, join(f.parent, 'other-image'), imageConfig.replace(fingerprint, 'sha256:' + 'b'.repeat(64)))
  const changed = JSON.parse(readFileSync(manifest, 'utf8'))
  changed.image.archiveSha256 = sha256File(archive)
  writeFileSync(manifest, JSON.stringify(changed))
  mkdirSync(join(f.accountHome, 'standalone'))
  renameSync(f.root, f.installed)
  const result = f.runInstalled(['up'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /随包镜像归档与平台标准 Runtime 身份不一致/)
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(join(f.installed, 'state/instance.json')), false)
})

test('早期实例沿用已登记的 Image ID，变更镜像需要平台原始归档', async t => {
  const f = await fixture(t)
  success(f.command(['install', '--host', 'localhost']))
  const manifest = join(f.installed, 'manifest.json')
  const deployment = join(f.installed, 'config/deployment.env')
  const record = join(f.installed, 'state/instance.json')
  const legacyRecord = JSON.parse(readFileSync(record, 'utf8'))
  delete legacyRecord.archiveSha256
  delete legacyRecord.imageFingerprint
  const originalManifest = readFileSync(manifest, 'utf8')
  const legacyManifest = JSON.parse(originalManifest)
  delete legacyManifest.image.archiveSha256
  const settings = readFileSync(deployment, 'utf8')
  writeFileSync(record, JSON.stringify(legacyRecord))
  const changedImage = 'sha256:' + 'b'.repeat(64)
  writeFileSync(manifest, JSON.stringify({ ...legacyManifest, image: { ...legacyManifest.image, id: changedImage } }))
  writeFileSync(deployment, settings.replace(`IMAGE_ID=${imageId}`, `IMAGE_ID=${changedImage}`))
  const dockerCalls = f.calls()
  const result = f.runInstalled(['up', '--replace'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /变更需要平台原始归档/)
  assert.deepEqual(f.calls(), dockerCalls)
  assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), legacyRecord)

  // 只留下早期的镜像标签，运行目标仍应来自已登记的不可变 ID。
  delete legacyManifest.image.id
  writeFileSync(manifest, JSON.stringify(legacyManifest))
  writeFileSync(deployment, settings.replace(`IMAGE_ID=${imageId}\n`, ''))
  success(f.runInstalled(['up', '--replace']))
  const imageInspect = f.calls().slice(dockerCalls.length).find(args => args[0] === 'image' && args[1] === 'inspect')
  assert.equal(imageInspect?.at(-1), imageId)
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).image, imageId)

  writeFileSync(manifest, originalManifest)
  writeFileSync(deployment, settings)
  success(f.runInstalled(['up', '--replace']))
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).archiveSha256, JSON.parse(originalManifest).image.archiveSha256)
})

test('ZIP 安装器以随包 Node 解包并交给新入口，不要求系统 Python 或 Node', async t => {
  const f = await fixture(t)
  const archive = join(f.parent, 'renamed-by-operator.zip')
  zipCreate(f.root, archive)
  writeZipInstaller(f.parent, 'agent')
  assert.match(success(f.command(['--archive', archive, '--host', 'localhost'],
    { program: join(f.parent, 'install.sh') })), /localhost/)
  assert.ok(existsSync(join(f.installed, 'dsh-dev')))
  assert.equal(existsSync(join(f.installed, 'standalone_agent_launcher')), false)
  assert.equal(existsSync(join(f.parent, 'renamed-by-operator')), false)
  assert.deepEqual(readdirSync(join(f.parent, '.tmp/work')), [])
  assert.deepEqual(readdirSync(join(f.accountHome, 'standalone/.tmp/work')), [])
})

test('独立安装拒绝不同前缀、部署身份冲突及占用目录，且不调用 Docker', async t => {
  const f = await fixture(t)
  const failure = (args, message) => {
    const result = f.command(args)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, message)
    assert.deepEqual(f.calls(), [])
  }
  failure(['install', '--prefix', join(f.parent, 'other')], /固定安装/)
  const deployment = join(f.root, 'config/deployment.env')
  const original = readFileSync(deployment, 'utf8')
  writeFileSync(deployment, original.replace('AGENT_ID=zz-test-node', 'AGENT_ID=zz-test-other'))
  failure(['install'], /AGENT_ID 与 manifest\.json/)
  writeFileSync(deployment, original.replace('AGENT_PROFILE=web', 'AGENT_PROFILE=sdk'))
  failure(['install'], /AGENT_PROFILE 与 manifest\.json/)
  writeFileSync(deployment, original)
  failure(['up'], /尚未安装/)
  failure(['configure'], /尚未安装/)
  const parent = join(f.accountHome, 'standalone')
  symlinkSync(f.parent, parent)
  failure(['install'], /实体目录/)
  rmSync(parent)
  mkdirSync(parent)
  symlinkSync(f.parent, join(parent, '.tmp'))
  failure(['install'], /运行状态必须位于实体目录/)
  assert.equal(existsSync(join(f.parent, 'work')), false)
  rmSync(join(parent, '.tmp'))
  symlinkSync('missing-directory', f.installed)
  failure(['install'], /安装目标已存在/)
  rmSync(f.installed)
  mkdirSync(f.installed)
  writeFileSync(join(f.installed, 'owned-by-other.txt'), '原有内容')
  failure(['install'], /安装目标已存在/)
  assert.equal(readFileSync(join(f.installed, 'owned-by-other.txt'), 'utf8'), '原有内容')
  rmSync(f.installed, { recursive: true })
  success(f.command(['install', '--prefix', f.installed]))
  assert.deepEqual(readdirSync(join(parent, '.tmp/work')), [])
  assert.equal(readdirSync(parent, { withFileTypes: true }).some(entry => entry.isDirectory() && entry.name.startsWith('.hep-agent-install-')), false)
})

test('既有绝对路径上的登记实例可以在原目录继续启动和停止', async t => {
  const f = await fixture(t)
  const owner = createHash('sha256').update(f.root).digest('hex')
  const record = { root: f.root, owner, project: 'hep-agent-zz-test-node-' + owner.slice(0, 12),
    name: 'zz-test-node', profile: 'web' }
  mkdirSync(join(f.root, 'state'))
  writeFileSync(join(f.root, 'state/instance.json'), JSON.stringify(record))
  rmSync(join(f.root, 'manifest.json'))
  success(f.command(['up', '--host', 'localhost']))
  success(f.command(['stop']))
  const migrated = JSON.parse(readFileSync(join(f.root, 'state/instance.json'), 'utf8'))
  assert.equal(migrated.root, f.root)
  assert.equal(migrated.image, imageId)
  assert.equal(existsSync(f.installed), false)
})
