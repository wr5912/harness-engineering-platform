import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { writeCompactRuntime } from '../agent/runtime/compact.mts'
import { harnessDigest } from '../agent/layout.mts'
import { writeZipInstaller, zipCreate } from '../fsutil.mts'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'

const programRoot = fileURLToPath(new URL('../../../..', import.meta.url))
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const fingerprint = 'sha256:' + 'a'.repeat(64)
const imageConfig = JSON.stringify({ architecture: arch, os: 'linux', rootfs: { type: 'layers', diff_ids: [] },
  config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } } })
const imageDigest = createHash('sha256').update(imageConfig).digest('hex')
const imageId = `sha256:${imageDigest}`
const { cli_version: version } = JSON.parse(readFileSync(join(programRoot, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), 'utf8'))
const taskId = new RegExp(`^${contract.segments.UUID}$`, 'u')

function writeRuntimeArchive(archive, staging, config) {
  const configFile = createHash('sha256').update(config).digest('hex') + '.json'
  mkdirSync(staging, { recursive: true })
  writeFileSync(join(staging, configFile), config)
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify([{ Config: configFile, RepoTags: ['dsh:zz-test'], Layers: [] }]))
  execFileSync('tar', ['-C', staging, '-cf', archive, 'manifest.json', configFile])
}

function writeHarness(root, profile, { legacy, seed }) {
  const harness = join(root, 'harness')
  const seedPath = legacy ? 'dsh/workspace/project' : 'project'
  if (legacy) {
    for (const path of ['workspace', 'presets', 'managed']) mkdirSync(join(harness, 'dsh', path), { recursive: true })
  } else {
    const home = join(harness, 'dsh-home')
    const profileDirectory = join(home, 'profiles', profile)
    const bundle = join(profileDirectory, 'harness-bundle')
    const preset = join(bundle, 'presets', 'zz-test-node')
    mkdirSync(preset, { recursive: true })
    writeFileSync(join(preset, 'agent.cordis.yml'),
      "- id: fixture-agent\n  name: '@deepseek-ai/dsh-agent-preset'\n  config: {id: zz-test-node}\n")
    const name = 'zz-test-harness-bundle'
    writeFileSync(join(home, 'AGENTS.md'), '仅使用测试资产。\n')
    writeFileSync(join(profileDirectory, 'package.json'), JSON.stringify({
      dependencies: { [name]: 'link:./harness-bundle' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', `@deepseek-ai/dsh-${profile}-app`, name] } },
    }))
    writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    for (const directory of [profileDirectory, bundle]) writeFileSync(join(directory, 'cordis.patch.yml'), '[]\n')
  }
  if (seed) {
    mkdirSync(join(harness, seedPath), { recursive: true })
    writeFileSync(join(harness, seedPath, 'original.md'), '业务工作区种子')
  }
  writeFileSync(join(harness, 'harness.yaml'), [
    ...(legacy ? [] : ["schema_version: '3.0'"]),
    'agent: {id: zz-test-node}',
    legacy ? 'loadable_assets: {preset_id: zz-test-node}' : `loadable_assets: {home: dsh-home, profile: ${profile}, preset_id: zz-test-node}`,
    ...(seed ? [`project_workspace: {path: ${seedPath}}`] : []),
    '',
  ].join('\n'))
  return harness
}

async function fixture(t, profile = 'web', { legacy = false, seed = true } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'test-agent-launcher-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'source'), bin = join(parent, 'bin'), trace = join(parent, 'docker.jsonl')
  mkdirSync(bin)
  const harness = writeHarness(root, profile, { legacy, seed })
  const { sdkAdapter, runtimeAdapterSha256 } = await writeCompactRuntime(root, {
    programRoot, arch, agentId: 'zz-test-node', profile,
    imageTag: 'dsh:zz-test', imageId, imageFingerprint: fingerprint,
  })
  const archive = 'images/dsh-runtime.tar', archivePath = join(root, archive)
  mkdirSync(join(root, 'images'))
  writeRuntimeArchive(archivePath, join(parent, 'image-archive'), imageConfig)
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 3, kind: 'standalone-agent', package: { arch },
    source: { agentId: 'zz-test-node', profile, paths: { home: legacy ? 'harness/dsh' : 'harness/dsh-home' }, harnessSha256: harnessDigest(harness) },
    image: { archive, arch, fingerprint, id: imageId, archiveSha256: createHash('sha256').update(readFileSync(archivePath)).digest('hex') },
    runtimeAdapterSha256, ...(sdkAdapter ? { sdkAdapter } : {}),
  }))
  writeFileSync(join(root, 'config/seed/standalone.json'), '{}')
  writeFileSync(join(root, 'config/seed/environment.llm-api-key'), '{}')
  writeFileSync(join(root, 'runtime/bootstrap-docker.sh'), '#!/bin/sh\nexec docker compose version\n', { mode: 0o755 })
  for (const cmd of ['bash', 'dirname', 'realpath', 'mktemp', 'basename', 'chmod', 'unzip', 'rm', 'cat', 'flock', 'tar']) symlinkSync('/usr/bin/' + cmd, join(bin, cmd))
  const state = { trace, active: join(parent, 'active'), root: join(parent, 'root'), failure: join(parent, 'failure'), compose: join(parent, 'compose.json') }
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
  fs.copyFileSync(args[index + 1], state.compose)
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
  const compose = JSON.parse(fs.readFileSync(args[index + 1], 'utf8'))
  const home = compose.services['home-init'].volumes.find(mount => mount.target === '/var/lib/dsh').source
  fs.mkdirSync(join(home, 'standalone'), {recursive:true})
  fs.writeFileSync(join(home, 'standalone/initialized.json'), '{}')
} else if (action === 'run' && args.includes('configure-mcp')) {
  fs.writeFileSync(join(root, 'state/configure-receipt'), String(fs.readFileSync(0).toString().split('\0').length))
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
  const temporary = join(parent, '.tmp/work/test-extraction')
  mkdirSync(temporary, { recursive: true, mode: 0o700 })
  const env = { PATH: bin, HOME: parent, TMPDIR: temporary, NODE_OPTIONS: '--require=' + JSON.stringify(preload),
    HEP_PYTHON: '/missing-python', HARNESS_PYTHON: '/missing-python' }
  const command = (args, opts = {}) => {
    if (opts.fail) writeFileSync(state.failure, opts.fail)
    try { return spawnSync(opts.program ?? join(root, 'dsh-dev'), args, {
      env, cwd: parent, encoding: 'utf8', timeout: 20_000,
    }) } finally { rmSync(state.failure, { force: true }) }
  }
  const calls = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : []
  const runInstalled = (args, opts = {}) => command(args, { ...opts, program: join(installed, 'dsh-dev') })
  const launchedService = () => JSON.parse(readFileSync(state.compose, 'utf8')).services.dsh
  return { parent, root, accountHome, installed, command, runInstalled, calls, launchedService }
}

const success = result => { assert.equal(result.status, 0, result.stderr || result.error?.message); return result.stdout }

function assertWorkspaceMounts(service, root, readOnly) {
  assert.equal(service.working_dir, '/work/project')
  const home = service.volumes.filter(({ target }) => target === '/var/lib/dsh')
  assert.equal(home.length, 1)
  assert.equal(home[0].source, join(root, 'harness/dsh-home'))
  assert.equal(home[0].read_only, false)
  const workspace = service.volumes.filter(({ target }) => target === '/work/project')
  assert.equal(workspace.length, 1)
  assert.equal(workspace[0].source, join(root, 'project-workspace'))
  assert.equal(workspace[0].read_only, readOnly)
  assert.equal(service.environment.DSH_PERMISSION_MODE, readOnly ? 'read-only' : 'workspace-write')
  const temporary = service.volumes.filter(({ target }) => target === '/tmp')
  assert.equal(temporary.length, 1)
  const id = basename(temporary[0].source)
  assert.match(id, taskId)
  assert.equal(temporary[0].source, join(root, 'project-workspace/.tmp', id))
  assert.equal(temporary[0].read_only, false)
  const guest = '/work/project/.tmp/' + id
  assert.deepEqual(['TMPDIR', 'TMP', 'TEMP'].map(key => service.environment[key]), [guest, guest, guest])
  assert.equal(service.environment.XDG_CACHE_HOME, guest + '/xdg-cache')
  assert.ok(service.volumes.some(mount => mount.target === guest && mount.source === temporary[0].source && !mount.read_only))
  assert.equal(existsSync(join(root, 'state/project-workspace')), false)
  assert.equal(existsSync(join(root, 'state/home')), false)
}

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
  assert.ok(service.volumes.some(mount => mount.target === '/var/lib/dsh/AGENTS.md' && mount.read_only))
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(join(f.root, 'state')), false)
})

test('启动、停机、配置和清理使用同一实例身份，重启保留任务工作区', async t => {
  const f = await fixture(t)
  assert.match(success(f.command(['install', '--host', 'localhost', '--port', '18533'])), /localhost:18533/)
  assert.equal(JSON.parse(readFileSync(join(f.installed, 'state/instance.json'), 'utf8')).root, f.installed)
  assert.equal(existsSync(join(f.root, 'state')), false)
  const project = join(f.installed, 'project-workspace')
  assertWorkspaceMounts(f.launchedService(), f.installed, false)
  assert.equal(readFileSync(join(project, 'original.md'), 'utf8'), '业务工作区种子')
  writeFileSync(join(project, 'task.md'), '本次任务')
  success(f.runInstalled(['up']))
  assert.notEqual(f.runInstalled(['up', '--port', '18534']).status, 0)
  assert.match(success(f.runInstalled(['up', '--replace', '--port', '18534'])), /localhost:18534/)
  assert.equal(readFileSync(join(project, 'task.md'), 'utf8'), '本次任务')
  const deployment = join(f.installed, 'config/deployment.env')
  writeFileSync(deployment, readFileSync(deployment, 'utf8') + '\nAGENT_WORKSPACE_MODE=read-only\n')
  success(f.runInstalled(['up', '--replace']))
  assertWorkspaceMounts(f.launchedService(), f.installed, true)
  assert.equal(readFileSync(join(project, 'task.md'), 'utf8'), '本次任务')
  const secret = 'isolated-fixture-secret'
  success(f.runInstalled(['configure', '--mcp-server', 'fixture', '--mcp-url', 'http://example.test/mcp', '--mcp-token', secret]))
  assert.ok(f.calls().some(args => args.includes('configure-mcp')))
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
  assert.equal(failed.status, 37, failed.stderr || failed.error?.message)
  assert.match(failed.stderr, /模拟 Compose 启动失败/)
  assert.ok(existsSync(join(f.installed, 'project-workspace/original.md')))
  success(f.runInstalled(['up']))
  const sdk = await fixture(t, 'sdk')
  success(sdk.command(['install']))
  assert.ok(sdk.calls().every(args => !args.includes('--abort-on-container-exit')))
  assert.notEqual(sdk.runInstalled(['up']).status, 0)
  const input = join(sdk.parent, 'input.json')
  writeFileSync(input, JSON.stringify({ input: '列出本次待办', session_id: 'fixture-session' }))
  success(sdk.runInstalled(['sdk-run', '--input-file', input]))
  assert.ok(sdk.calls().some(args => args.includes('--abort-on-container-exit')))
  const service = sdk.launchedService()
  assertWorkspaceMounts(service, sdk.installed, false)
  assert.equal(service.entrypoint.at(-1), '/opt/dsh-adapter/sdk-runner.mts')
  assert.ok(service.volumes.some(volume => volume.target === '/opt/dsh-adapter'
    && volume.source === join(sdk.installed, 'runtime/sdk-adapter') && volume.read_only === true))
  assert.equal(service.ports, undefined)
  success(sdk.runInstalled(['sdk-run', '--input-file', input, '--read-only']))
  assertWorkspaceMounts(sdk.launchedService(), sdk.installed, true)
  assert.equal(readFileSync(join(sdk.installed, 'project-workspace/original.md'), 'utf8'), '业务工作区种子')
  const calls = sdk.calls()
  const lock = openConfigLock(join(sdk.installed, 'state/package-update.lock'))
  try {
    assert.equal(tryConfigLock(lock), true)
    const busy = sdk.runInstalled(['sdk-run', '--input-file', input])
    assert.notEqual(busy.status, 0)
    assert.match(busy.stderr, /独立包正在更新/)
    assert.deepEqual(sdk.calls(), calls)
  } finally { closeSync(lock) }
  rmSync(join(sdk.installed, 'runtime/sdk-adapter/sdk-task.mts'))
  const missing = sdk.runInstalled(['sdk-run', '--input-file', input])
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /SDK 适配器文件集合不符/)
  assert.deepEqual(sdk.calls(), calls)
})

test('独立 SDK 无种子时默认装载空的可写工作区，单次只读任务仍可写入暂存', async t => {
  const f = await fixture(t, 'sdk', { seed: false })
  success(f.command(['install']))
  assert.deepEqual(readdirSync(join(f.installed, 'project-workspace')), [])
  const input = join(f.parent, 'input.json')
  writeFileSync(input, JSON.stringify({ input: '读取本次任务资料' }))
  success(f.runInstalled(['sdk-run', '--input-file', input]))
  assertWorkspaceMounts(f.launchedService(), f.installed, false)
  success(f.runInstalled(['sdk-run', '--input-file', input, '--read-only']))
  assertWorkspaceMounts(f.launchedService(), f.installed, true)
  success(f.runInstalled(['sdk-run', '--input-file', input]))
  assertWorkspaceMounts(f.launchedService(), f.installed, false)
})

test('Web 和 SDK 安装拒绝旧 DSH 镜像，且未启动 Compose 或写入登记', async t => {
  for (const profile of ['web', 'sdk']) {
    const f = await fixture(t, profile)
    const result = f.command(['install'], { fail: 'version' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /实际 0\.2\.1-rc\.5/)
    assert.ok(result.stderr.includes(version))
    assert.ok(f.calls().some(args => args[0] === 'run' && args.at(-4) === imageId
      && args.at(-2).includes('--version') && args.at(-1) === 'standard'))
    assert.ok(f.calls().every(args => args[0] !== 'compose' || args[1] === 'version'))
    assert.equal(existsSync(join(f.installed, 'state/instance.json')), false)
  }
})

test('SDK 安装先核验暂存适配目录，损坏的包不占用目标且修复后可重试', async t => {
  const f = await fixture(t, 'sdk')
  const runner = join(f.root, 'runtime/sdk-adapter/sdk-runner.mts')
  const original = readFileSync(runner)
  writeFileSync(runner, 'export {}\n')
  const rejected = f.command(['install'])
  assert.notEqual(rejected.status, 0)
  assert.match(rejected.stderr, /SDK 适配器摘要不符/)
  assert.equal(existsSync(f.installed), false)
  assert.deepEqual(f.calls(), [])
  writeFileSync(runner, original)
  success(f.command(['install']))
  const input = join(f.parent, 'input.json')
  writeFileSync(input, JSON.stringify({ input: '列出本次待办', session_id: 'fixture-session' }))
  success(f.runInstalled(['sdk-run', '--input-file', input]))
  assert.ok(f.calls().some(args => args.includes('--abort-on-container-exit')))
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
  symlinkSync('missing-directory', f.installed)
  failure(['install'], /安装目标已存在/)
  rmSync(f.installed)
  mkdirSync(f.installed)
  writeFileSync(join(f.installed, 'owned-by-other.txt'), '原有内容')
  failure(['install'], /安装目标已存在/)
  assert.equal(readFileSync(join(f.installed, 'owned-by-other.txt'), 'utf8'), '原有内容')
  rmSync(f.installed, { recursive: true })
  success(f.command(['install', '--prefix', f.installed]))
})

test('旧 v3 介质被新独立安装入口拒绝，安装目录和 Docker 现场未写入', async t => {
  const f = await fixture(t, 'web', { legacy: true })
  const result = f.command(['install'])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /重新导出安装原生 dsh-home/)
  assert.equal(existsSync(f.installed), false)
  assert.deepEqual(f.calls(), [])
})

test('既有绝对路径上的原生登记实例可以在原目录继续启动和停止', async t => {
  const f = await fixture(t)
  const owner = createHash('sha256').update(f.root).digest('hex')
  const record = { root: f.root, owner, project: 'hep-agent-zz-test-node-' + owner.slice(0, 12),
    name: 'zz-test-node', profile: 'web' }
  mkdirSync(join(f.root, 'state'))
  writeFileSync(join(f.root, 'state/instance.json'), JSON.stringify(record))
  success(f.command(['up', '--host', 'localhost']))
  success(f.command(['stop']))
  const migrated = JSON.parse(readFileSync(join(f.root, 'state/instance.json'), 'utf8'))
  assert.equal(migrated.root, f.root)
  assert.equal(migrated.image, imageId)
  assert.equal(existsSync(f.installed), false)
})
