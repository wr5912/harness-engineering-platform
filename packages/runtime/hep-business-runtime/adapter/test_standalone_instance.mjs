import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { standaloneCompose } from './standalone-compose.mts'
import { describeStandaloneSdkAdapter, standaloneSdkAdapterFiles } from './standalone-sdk-adapter.mts'
import { sdkPtcRootOperation, sdkPtcRootPermission } from '../../../host/hep-business-control/contracts/contract.ts'
import { harnessDigest } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { businessProviderBindingDigest } from '../../../host/hep-business-control/contracts/configuration.ts'

const driver = fileURLToPath(new URL('./dsh-dev.mts', import.meta.url))
const { cli_version: version } = JSON.parse(readFileSync(new URL('./source.lock.json', import.meta.url), 'utf8'))
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const image = 'sha256:' + 'b'.repeat(64)
const sdkText = '整理今天的待办事项'
const defaultSdkExample = '请介绍你的职责。'
const controlledResponse = 'fixture authorized response from standalone'
const programDigest = 'sha256:' + '1'.repeat(64)
const program = new URL('../../../../', import.meta.url)
const sourceLoader = `data:text/javascript,${encodeURIComponent(`
  import { registerProgramPluginSources } from ${JSON.stringify(new URL('tests/support/program-plugin-sources.mjs', program).href)};
  registerProgramPluginSources(new URL(${JSON.stringify(program.href)}));
`)}`
const controlFixture = `
  import assert from 'node:assert/strict'
  import { createHash, randomUUID } from 'node:crypto'
  import { readFileSync, readdirSync } from 'node:fs'
  import { join } from 'node:path'
  import { acknowledgeSdkControl, authorizeSdkText, bootstrapSdkControl, openSdkPtcWorker, sdkControlStatus }
    from ${JSON.stringify(new URL('./sdk-control-client.mts', import.meta.url).href)}
  import { standaloneBinding } from ${JSON.stringify(new URL('packages/runtime/hep-business-control-client/contracts/binding.ts', program).href)}
  async function authorizeInputAndRefusePtc(connection, input, signal) {
    const boot = await bootstrapSdkControl(connection, signal)
    const { bindingDigest } = standaloneBinding(boot.scope, boot.scope.providerBindingRevision, boot.providers, true)
    await acknowledgeSdkControl(connection, boot.scope, bindingDigest, signal)
    const { textSessionId: sessionId } = await sdkControlStatus(connection, signal)
    const action = { sessionId, bindingDigest }
    await authorizeSdkText(connection, action, { inputDigest: 'sha256:' + createHash('sha256').update(input).digest('hex') }, signal)
    await assert.rejects(openSdkPtcWorker(connection, action, { actionId: randomUUID(), programDigest: ${JSON.stringify(programDigest)} }, signal), /控制通道不可用/)
    return action
  }
`
const controlledFixtureRuntime = controlFixture + `
  const [socketPath, capabilityFile, optionsFile, inputFile, output] = process.argv.slice(1)
  const { control } = JSON.parse(readFileSync(optionsFile, 'utf8'))
  const { input } = JSON.parse(readFileSync(inputFile, 'utf8'))
  const connection = { socketPath, capabilityFile, operationId: control.operationId }
  const signal = AbortSignal.timeout(5000)
  const action = await authorizeInputAndRefusePtc(connection, input, signal)
  await authorizeSdkText(connection, action, { text: output }, signal)
  console.log(JSON.stringify({ type: 'result', status: 'completed', final_response: 'untrusted runtime stdout' }))
`
const unpreparedPtcFixture = controlFixture + `
  import { runStandaloneControlledSdk } from ${JSON.stringify(new URL('./standalone-sdk-controlled.mts', import.meta.url).href)}
  const [root, input] = process.argv.slice(1)
  const directory = join(root, 'state/sdk-control')
  const launch = JSON.parse(readFileSync(join(root, 'state/instance.json'), 'utf8'))
  const registration = JSON.parse(readFileSync(join(directory, 'registration.json'), 'utf8'))
  const prepareFailure = new Error('合成准备失败')
  await assert.rejects(runStandaloneControlledSdk(launch, registration, { input }, {
    async prepare() {
      const staging = join(root, 'state/.tmp/work')
      const operation = readdirSync(staging).find(name => name.startsWith('operation-sdk-'))
      const connection = JSON.parse(readFileSync(join(staging, operation, 'control.json'), 'utf8'))
      await authorizeInputAndRefusePtc(connection, input, AbortSignal.timeout(5000))
      throw prepareFailure
    },
    target() { assert.fail('未完成 prepare 时不得构造执行目标') },
  }), error => error === prepareFailure)
`

function writeHarness(harness) {
  for (const folder of ['workspace', 'managed', 'presets']) mkdirSync(join(harness, 'dsh', folder), { recursive: true })
  writeFileSync(join(harness, 'harness.yaml'), 'agent: {id: zz-test-instance}\nloadable_assets: {preset_id: zz-test-instance}\n')
}

const dockerFixture = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const configIndex = args.indexOf('-f');
const action = configIndex < 0 ? null : args[configIndex + 2];
fs.appendFileSync(settings.trace, JSON.stringify(args) + '\n');
if (args[0] === 'ps') {
  if (fs.existsSync(settings.runningPort)) console.log(args.includes('label=com.docker.compose.service=dsh') ? 'c'.repeat(64) : 'fixture-container');
} else if (args[0] === 'image' && args[1] === 'inspect') {
  if (args[3] === '{{json .Config.Volumes}}') {
    assert.equal(args[4], settings.image);
    fs.writeFileSync(join(settings.root, 'state/test-ptc-docker-context'), process.env.DOCKER_CONTEXT || '');
    process.exit(54);
  }
  console.log(settings.image + ' linux/' + settings.arch);
} else if (args[0] === 'run') {
  console.log(settings.version);
} else if (args[0] === 'inspect') {
  if (args[2] === '{{json .State.Health}}') {
    assert.equal(args[3], 'c'.repeat(64));
    const detail = fs.existsSync(settings.failStart) ? fs.readFileSync(settings.failStart, 'utf8') : '';
    console.log(JSON.stringify({ Log: [{ ExitCode: 1, Output: detail }] }));
  } else console.log(args[2] === '{{.Image}}' ? settings.image : settings.owner);
} else if (action === 'up') {
  const service = JSON.parse(fs.readFileSync(args[configIndex + 1], 'utf8')).services.dsh;
  const controlled = service.command?.[0] === '/opt/harness-sdk/options.json';
  if (controlled) {
    const source = target => {
      const mount = service.volumes.find(value => value.target === target);
      assert.ok(mount?.read_only, target);
      return mount.source;
    };
    assert.ok(!service.env_file);
    assert.ok(!JSON.stringify(service.volumes).includes('registration.json'));
    assert.ok(!JSON.stringify(service.volumes).includes('.credentials.yaml'));
    assert.ok(!JSON.stringify(service.volumes).includes('/release'));
    const patch = JSON.parse(fs.readFileSync(source('/opt/harness-sdk/control.patch.json'), 'utf8'));
    assert.ok(patch.some(row => row.id === 'standalone-agent' && row.disabled));
    assert.ok(patch.some(row => row.id === 'mcp-client' && row.disabled));
    const options = JSON.parse(fs.readFileSync(source('/opt/harness-sdk/options.json'), 'utf8'));
    assert.equal(service.container_name, 'hep-sdk-' + options.control.operationId);
    const { spawnSync } = require('node:child_process');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', settings.controlledFixtureRuntime,
      source('/opt/harness-sdk-control/control.sock'), source('/opt/harness-sdk-control/capability'),
      source('/opt/harness-sdk/options.json'), source('/opt/harness-sdk/input.json'), settings.controlledResponse],
    { encoding: 'utf8', timeout: 8000 });
    if (result.error || result.status !== 0) {
      fs.writeFileSync(join(settings.root, 'state/test-runtime-error'), result.error?.message || result.stderr);
      process.exit(37);
    }
    process.stdout.write(result.stdout);
    process.exit(0);
  }
  const sdk = args.includes('--abort-on-container-exit');
  if (sdk) {
    const mount = service.volumes.find(value => value.target === '/opt/harness-sdk/input.json');
    const input = mount?.source;
    assert.ok(mount?.read_only && input.startsWith(join(settings.root, 'state/.tmp/work') + '/operation-'));
    assert.equal(JSON.parse(fs.readFileSync(input, 'utf8')).input, settings.sdkText);
  }
  if (fs.existsSync(settings.failStart)) {
    console.error('模拟 Compose 启动失败');
    process.exit(37);
  }
  if (sdk) console.log(JSON.stringify({ type: 'result', status: 'completed' }));
  else {
    const service = JSON.parse(fs.readFileSync(args[configIndex + 1], 'utf8')).services.dsh;
    assert.ok(args.includes('--wait'));
    fs.writeFileSync(settings.runningPort, service.ports[0].split(':').at(-1));
  }
} else if (action === 'ps') {
  const running = fs.existsSync(settings.runningPort);
  const service = JSON.parse(fs.readFileSync(args[configIndex + 1], 'utf8')).services.dsh;
  if (service.command?.[0] === '/opt/harness-sdk/options.json') {
    console.log(JSON.stringify([{ ID: 'c'.repeat(64), Project: args[args.indexOf('-p') + 1], Service: 'dsh',
      Name: service.container_name,
      State: fs.existsSync(settings.controlledStillRunning) ? 'running' : 'exited', ExitCode: 0 }]));
  } else console.log(JSON.stringify(running ? [{ Name: 'fixture-container', State: 'running' }] : []));
} else if (action === 'run' && args.includes('home-init') && fs.existsSync(settings.stagedConfig)) {
  const init = JSON.parse(fs.readFileSync(args[configIndex + 1], 'utf8')).services['home-init'];
  const scratch = init.volumes.find(mount => mount.target === init.environment.STANDALONE_CONFIG_STAGING);
  assert.ok(scratch && !scratch.read_only);
  assert.ok(scratch.source.startsWith(join(settings.root, 'state/.tmp/work') + '/'));
  fs.copyFileSync(settings.stagedConfig, join(scratch.source, 'standalone-config.json'));
  fs.chmodSync(join(scratch.source, 'standalone-config.json'), 0o600);
} else if (action === 'run' && args.includes('sdk-prepare')) {
  if (fs.existsSync(settings.failPrepare)) {
    console.error('尚未配置 SDK 调用模型');
    process.exit(38);
  }
  fs.writeFileSync(join(settings.root, 'state/home/standalone/sdk-options.json'),
    JSON.stringify({ profile: 'sdk', provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'off' }));
  fs.writeFileSync(join(settings.root, 'state/home/standalone/runtime.patch.yml'), '[]\n');
  console.log(JSON.stringify({ prepared: true }));
} else if (action === 'run' && args.includes('sdk-example-json')) {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  const service = JSON.parse(fs.readFileSync(args[configIndex + 1], 'utf8')).services.dsh;
  const bootstrap = service.volumes.find(mount => mount.target === '/opt/dsh-standalone/standalone-bootstrap.js');
  assert.equal(service.image, settings.image);
  assert.ok(bootstrap.read_only);
  assert.equal(fs.readFileSync(bootstrap.source, 'utf8'), 'standalone-bootstrap.js');
  assert.ok([settings.sdkText, settings.defaultSdkExample].includes(request.input));
  assert.equal(args.at(-1), 'sdk-example-json');
  if (fs.existsSync(settings.failStart)) process.exit(37);
  console.log(JSON.stringify({ answer: request.input }));
} else if (action === 'run' && args.includes('sdk-example')) {
  assert.equal(args.at(-1), settings.sdkText);
  console.log(JSON.stringify({ answer: settings.sdkText }));
} else if (!['config', 'run'].includes(action) && args.join(' ') !== 'compose version') {
  assert.fail('未声明的 Docker 调用：' + JSON.stringify(args));
}
`

function writeDocker(bin, settings) {
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}\nconst settings = ${JSON.stringify(settings)}\n` + dockerFixture, { mode: 0o755 })
}

function fixture(t, profile = 'web', { legacySdk = false, sourceAuthority = false } = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'hep-standalone-launch-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'installed'), bin = join(parent, 'bin')
  for (const folder of ['config', 'runtime', 'state']) mkdirSync(join(root, folder), { recursive: true })
  mkdirSync(bin)
  const harness = join(root, 'harness')
  writeHarness(harness)
  const owner = createHash('sha256').update(root).digest('hex')
  const previous = {
    root, owner, image, arch, profile, harness, name: 'zz-test-instance', project: 'hep-test-instance', host: 'localhost', port: 18533,
    uid: process.getuid?.() || 1000, gid: process.getgid?.() || 1000, writable: profile === 'web', offlineKnowledge: false,
  }
  const deployment = join(root, 'config/deployment.env'), record = join(root, 'state/instance.json'), compose = join(root, 'state/compose.yaml')
  const values = { AGENT_ID: previous.name, COMPOSE_PROJECT_NAME: previous.project, AGENT_PROFILE: profile,
    AGENT_HOST: previous.host, AGENT_PORT: previous.port, AGENT_ARCH: arch, IMAGE_ID: image }
  const deploy = (changes = {}) => writeFileSync(deployment, Object.entries({ ...values, ...changes }).map(([name, value]) => `${name}=${value}\n`).join(''))
  deploy()
  let sdkAdapter
  if (profile === 'sdk' && !legacySdk) {
    const adapter = join(root, 'runtime/sdk-adapter')
    mkdirSync(adapter)
    for (const name of standaloneSdkAdapterFiles) {
      const file = join(adapter, name)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, name)
    }
    sdkAdapter = describeStandaloneSdkAdapter(adapter)
  }
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({
    schemaVersion: 3, kind: 'standalone-agent', source: { agentId: previous.name, profile }, package: { arch }, image: { id: image }, sdkAdapter,
  }))
  writeFileSync(record, JSON.stringify(previous, null, 2) + '\n')
  writeFileSync(compose, JSON.stringify(standaloneCompose(previous), null, 2) + '\n')
  writeFileSync(join(root, 'runtime/bootstrap-docker.sh'), 'exec docker compose version\n')
  const trace = join(parent, 'docker.jsonl'), runningPort = join(parent, 'running-port'), failStart = join(parent, 'fail-start')
  const failPrepare = join(parent, 'fail-prepare')
  const stagedConfig = join(parent, 'staged-config.json')
  const controlledStillRunning = join(parent, 'controlled-still-running')
  if (profile === 'web') writeFileSync(runningPort, String(previous.port))
  writeDocker(bin, { root, trace, runningPort, failStart, failPrepare, stagedConfig, image, arch, version, owner, sdkText, defaultSdkExample,
    controlledFixtureRuntime, controlledResponse, controlledStillRunning })
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, ['--experimental-transform-types', ...(sourceAuthority ? ['--import', sourceLoader] : []),
      driver, '--standalone-root', root, ...args], {
      cwd: root, env: { HOME: parent, PATH: `${bin}:/usr/bin:/bin`, NODE_NO_WARNINGS: '1',
        ...(sourceAuthority && { DOCKER_CONTEXT: 'standalone-fixture' }) }, encoding: 'utf8', timeout: 18_000,
    })
    assert.ifError(result.error)
    return result
  }
  return { root, parent, bin, deployment, record, compose, deploy, invoke, runningPort, failStart, failPrepare, stagedConfig, controlledStillRunning,
    calls: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [] }
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

test('独立 Web 已登记身份变化时不得调用 Docker', async t => {
  for (const [field, value] of [['AGENT_ID', 'zz-test-other'], ['COMPOSE_PROJECT_NAME', 'hep-other'], ['AGENT_PROFILE', 'sdk']]) {
    await t.test(field, subtest => {
      const f = fixture(subtest)
      const original = readFileSync(f.record, 'utf8')
      f.deploy({ [field]: value })
      assert.notEqual(f.invoke('up').status, 0)
      assert.notEqual(f.invoke('up', '--dry-run').status, 0)
      assert.deepEqual(f.calls(), [])
      assert.equal(readFileSync(f.record, 'utf8'), original)
    })
  }
})

test('独立 Web 把可写 Profile 装载到单一 HOME，随包 Profile 保持原字节', t => {
  const f = fixture(t)
  const harness = join(f.root, 'harness')
  const profile = join(harness, 'dsh-home/profiles/web')
  const bundle = join(profile, 'harness-bundle')
  const name = 'zz-test-harness-bundle'
  const preset = join(bundle, 'presets/zz-test-instance')
  const manifest = JSON.stringify({ name: 'dsh-profile-web', dependencies: { [name]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-experimental-schedule-bundle', name] } } }) + '\n'
  const frozenPatch = '- id: bundled-setting\n  disabled: true\n'
  rmSync(join(harness, 'dsh'), { recursive: true })
  mkdirSync(preset, { recursive: true })
  writeFileSync(join(harness, 'harness.yaml'), 'schema_version: "3.0"\nloadable_assets: {home: dsh-home, profile: web, preset_id: zz-test-instance}\n')
  writeFileSync(join(harness, 'dsh-home/AGENTS.md'), '随包指令\n')
  writeFileSync(join(profile, 'package.json'), manifest)
  writeFileSync(join(profile, 'cordis.patch.yml'), frozenPatch)
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(bundle, 'cordis.patch.yml'), '- insert:\n    - id: preset-test\n      name: "@deepseek-ai/dsh-agent-preset"\n      config: {id: zz-test-instance}\n')
  writeFileSync(join(preset, 'agent.cordis.yml'), '[]\n')
  const recordPath = join(f.root, 'manifest.json')
  const installed = JSON.parse(readFileSync(recordPath, 'utf8'))
  installed.source.harnessSha256 = harnessDigest(harness)
  writeFileSync(recordPath, JSON.stringify(installed))
  const config = { agentId: 'zz-test-instance', experimentId: 'fixture', presetId: 'zz-test-instance',
    profilePatch: 'cordis.patch.yml', mcp: { servers: [], groups: [], sharedToken: 'fixture' } }
  writeFileSync(f.stagedConfig, JSON.stringify(config), { mode: 0o600 })
  ok(f.invoke('up', '--replace'))
  assert.deepEqual(JSON.parse(readFileSync(join(harness, 'dsh-home/standalone/config.json'), 'utf8')), config)
  const work = join(f.root, 'state/.tmp/work')
  assert.ok(readdirSync(work).every(operation => !existsSync(join(work, operation, 'container-tmp/standalone-config.json'))))
  assert.ok(f.calls().some(args => args.includes('up') && args.includes('--no-deps')))
  const compose = JSON.parse(readFileSync(f.compose, 'utf8'))
  const applied = join(harness, 'dsh-home/standalone/profile')
  for (const service of [compose.services['home-init'], compose.services.dsh]) {
    const mount = service.volumes.find(volume => volume.target === '/var/lib/dsh/profiles/web')
    assert.equal(mount?.source, applied)
    assert.equal(mount?.read_only, false)
    assert.equal(service.environment.DSH_HOME, '/var/lib/dsh')
  }
  assert.equal(readFileSync(join(applied, 'package.json'), 'utf8'), manifest)
  const localPatch = join(applied, 'cordis.patch.yml')
  assert.equal(readFileSync(localPatch, 'utf8'), '[]\n')
  const saved = '# 现场原生设置\n[]\n'
  writeFileSync(localPatch, saved)
  writeFileSync(join(applied, 'package.json'), '{}\n')
  ok(f.invoke('up', '--replace'))
  assert.equal(readFileSync(localPatch, 'utf8'), saved)
  assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), manifest)
  assert.equal(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), frozenPatch)
  assert.equal(existsSync(join(profile, 'node_modules')), false)
})

test('独立 Web 替换前拒绝无法落盘的 Harness 路径', t => {
  const f = fixture(t), unsafePath = join(f.parent, "operator's harness")
  writeHarness(unsafePath)
  const previous = [f.record, f.compose, f.deployment].map(path => readFileSync(path, 'utf8'))
  for (const mode of ['--replace', '--dry-run']) {
    const result = f.invoke('up', mode, '--harness-root', unsafePath)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /部署参数.*(?:引号|单行)/)
  }
  assert.deepEqual(f.calls(), [])
  assert.deepEqual([f.record, f.compose, f.deployment].map(path => readFileSync(path, 'utf8')), previous)
})

test('独立 Web 替换失败不发布未就绪的地址，仍可查询并重新启动', t => {
  const f = fixture(t), previousDeployment = readFileSync(f.deployment, 'utf8')
  assert.equal(ok(f.invoke('url')), 'http://localhost:18533/assistant/')
  writeFileSync(f.failStart, '独立 Web 未就绪：远端未响应 WebSocket 升级\n')
  const failed = f.invoke('up', '--replace', '--port', '18534')
  assert.equal(failed.status, 37, failed.stderr)
  assert.match(failed.stderr, /模拟 Compose 启动失败/)
  assert.match(failed.stderr, /独立 Web 未就绪：远端未响应 WebSocket 升级/)
  assert.doesNotMatch(failed.stdout, /18534/)
  assert.equal(readFileSync(f.deployment, 'utf8'), previousDeployment)
  assert.equal(readFileSync(f.runningPort, 'utf8'), '18533')
  assert.equal(JSON.parse(readFileSync(f.record, 'utf8')).web_startup, 'failed')
  const unavailable = f.invoke('url')
  assert.notEqual(unavailable.status, 0)
  assert.match(unavailable.stderr, /尚未确认就绪.*dsh-dev ps/)
  assert.doesNotMatch(unavailable.stdout, /18534/)
  assert.deepEqual(JSON.parse(ok(f.invoke('ps', '--all'))), [{ Name: 'fixture-container', State: 'running' }])
  rmSync(f.failStart)
  assert.equal(ok(f.invoke('up', '--replace', '--port', '18534')), 'http://localhost:18534/assistant/')
  assert.equal(ok(f.invoke('url')), 'http://localhost:18534/assistant/')
  assert.equal(JSON.parse(readFileSync(f.record, 'utf8')).web_startup, 'ready')
  assert.equal(parseEnv(readFileSync(f.deployment, 'utf8')).AGENT_PORT, '18534')
  assert.equal(readFileSync(f.runningPort, 'utf8'), '18534')
})

test('独立 SDK 的工作输入在运行成功或失败后清理', async t => {
  for (const failure of [false, true]) await t.test(failure ? 'Compose 失败' : '成功返回', subtest => {
    const f = fixture(subtest, 'sdk'), input = join(f.parent, 'request.json')
    const request = JSON.stringify({ input: sdkText, session_id: 'fixture-session' })
    writeFileSync(input, request)
    if (failure) writeFileSync(f.failStart, '')
    const result = f.invoke('sdk-run', '--input-file', input)
    assert.equal(result.status, failure ? 37 : 0, result.stderr)
    assert.equal(f.calls().filter(args => args.includes('sdk-prepare')).length, 1)
    assert.ok(f.calls().some(args => args.includes('--abort-on-container-exit')))
    assert.equal(existsSync(join(f.root, 'state/home/standalone/input.json')), false)
    assert.equal(readFileSync(input, 'utf8'), request)
  })
})

test('独立 SDK 示例通过标准输入保留默认、用户输入和退出码', t => {
  const f = fixture(t, 'sdk')
  const staged = join(f.root, 'state/home/standalone/input.json')
  assert.deepEqual(JSON.parse(ok(f.invoke('sdk-example'))), { answer: defaultSdkExample })
  assert.equal(existsSync(staged), false)
  assert.deepEqual(JSON.parse(ok(f.invoke('sdk-example', ''))), { answer: defaultSdkExample })
  assert.equal(existsSync(staged), false)
  assert.deepEqual(JSON.parse(ok(f.invoke('sdk-example', sdkText))), { answer: sdkText })
  assert.equal(existsSync(staged), false)
  writeFileSync(f.failStart, '')
  assert.equal(f.invoke('sdk-example', sdkText).status, 37)
  assert.equal(existsSync(staged), false)
  assert.equal(f.calls().filter(args => args.at(-1) === 'sdk-example-json').length, 4)
  assert.ok(f.calls().every(args => !args.includes(sdkText)))
  const calls = f.calls()
  assert.match(f.invoke('sdk-example', ' \t ').stderr, /非空 input/)
  assert.deepEqual(f.calls(), calls)
})

test('无适配器的历史安装保留镜像原有的示例入口', t => {
  const f = fixture(t, 'sdk', { legacySdk: true })
  assert.deepEqual(JSON.parse(ok(f.invoke('sdk-example', sdkText))), { answer: sdkText })
  assert.ok(f.calls().some(args => args.at(-2) === 'sdk-example'))
  assert.equal(existsSync(join(f.root, 'state/home/standalone/input.json')), false)
})

function fixtureEnrollment(f) {
  const directory = join(f.root, 'state/sdk-control'), harness = join(f.root, 'harness')
  const manifestPath = join(f.root, 'manifest.json'), manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const source = { ...manifest.source, dirty: false, commit: 'a'.repeat(40), candidateSha256: 'b'.repeat(64),
    harnessSha256: harnessDigest(harness) }
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, source }))
  mkdirSync(directory, { mode: 0o700 })
  return { directory, harness, manifest, source }
}

test('独立 SDK 两个入口在本地控制登记缺失或冻结 Harness 被改写时零派发', t => {
  const f = fixture(t, 'sdk'), input = join(f.parent, 'request.json')
  writeFileSync(input, JSON.stringify({ input: sdkText }))
  f.deploy({ SDK_CONTROL_MODE: 'local' })
  for (const command of [['sdk-run', '--input-file', input], ['sdk-example', sdkText]]) {
    assert.match(f.invoke(...command).stderr, /要求宿主受控安装登记/)
  }
  assert.deepEqual(f.calls(), [])

  const { directory, harness, manifest, source } = fixtureEnrollment(f)
  const record = { schemaVersion: 1, installRoot: f.root, installationId: 'test-install', workspaceId: 'workspace-fixture',
    instanceId: 'test-sdk', agentId: source.agentId, profile: 'sdk', commit: source.commit, candidateSha256: source.candidateSha256,
    harnessSha256: source.harnessSha256, sdkAdapter: manifest.sdkAdapter, image, uid: process.getuid?.() || 1000,
    gid: process.getgid?.() || 1000, subjectId: 'fixture-machine', providers: { authentication: 'auth', identityTrust: 'trust' },
    providerBindingRevision: 'sha256:' + 'c'.repeat(64), nativeMcpGroupIds: [] }
  writeFileSync(join(directory, 'registration.json'), JSON.stringify(record), { mode: 0o600 })
  writeFileSync(join(harness, 'dsh/workspace/drift.txt'), 'sandbox fixture')
  for (const command of [['sdk-run', '--input-file', input], ['sdk-example', sdkText]]) {
    assert.match(f.invoke(...command).stderr, /实际 Harness 摘要与安装登记不符/)
  }
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(join(f.root, 'state/home/standalone/input.json')), false)
})

test('独立 SDK 两个命令使用当前 H04 与 H09 授权，PTC 需要已准备的镜像和明确授权', async t => {
  assert.ok(process.env.HEP_DSH, '请先通过工作区入口加载 HEP_DSH')
  const f = fixture(t, 'sdk', { sourceAuthority: true }), input = join(f.parent, 'request.json')
  writeFileSync(input, JSON.stringify({ input: sdkText }))
  f.deploy({ SDK_CONTROL_MODE: 'local' })
  const { directory, manifest, source } = fixtureEnrollment(f)
  mkdirSync(join(directory, 'config'), { mode: 0o700 })
  const instanceId = 'test-sdk', agentId = source.agentId
  const subject = { id: 'fixture-machine', kind: 'service', credentialRef: 'HEP_CONTROL_IDENTITY_FIXTURE_CLI', credentialVersion: 'v1' }
  const identity = { providerPluginId: 'hep-identity-provider', providerMode: 'local', implementationVersion: '1.0.0',
    settings: { audience: agentId + '/' + instanceId, subjects: [subject] } }
  const providers = { authentication: 'machine-authentication', identityTrust: 'machine-trust', accessAuthorization: 'machine-policy' }
  const operations = ['session-prompt', 'session-output'].map((operationId, index) => ({
    operationId, serverId: 'dsh-sdk', target: 'dsh-sdk:' + operationId, method: 'POST', kind: index === 0 ? 'write' : 'publish',
  }))
  operations.push(sdkPtcRootOperation)
  const providerRegistrations = [
    { ...identity, kind: 'authentication', id: providers.authentication },
    { ...identity, kind: 'identityTrust', id: providers.identityTrust },
    { kind: 'accessAuthorization', id: providers.accessAuthorization, providerPluginId: 'hep-policy-provider',
      providerMode: 'local', implementationVersion: '1.0.0',
      settings: { defaultDecision: 'deny', rules: operations.map(({ operationId, serverId }) => ({ operationId, serverId, decision: 'allow' })) } },
  ]
  const writePrivate = (name, value) => writeFileSync(join(directory, name), JSON.stringify(value), { mode: 0o600 })
  const configurePtc = enabled => writePrivate('config/business-access.json', { schemaVersion: 1, enabled: true, operations, agents: [
    { agentId, enabled: true, subjects: [subject.id], actions: ['agent:access', 'session:prompt', 'publish', ...(enabled ? [sdkPtcRootPermission] : [])] },
  ], gateway: { providerRegistrations } })
  configurePtc(false)
  writeFileSync(join(directory, '.credentials.yaml'),
    'version: 1\nrefs:\n  ' + subject.credentialRef + ': ' + randomBytes(32).toString('base64url') + '\n', { mode: 0o600 })
  writePrivate('runtime.json', { dshManifest: realpathSync(resolve(process.env.HEP_DSH, '../../package.json')) })
  writePrivate('registration.json', {
    schemaVersion: 1, installRoot: f.root, installationId: 'test-install', workspaceId: 'workspace-fixture', instanceId, agentId,
    profile: 'sdk', commit: source.commit, candidateSha256: source.candidateSha256, harnessSha256: source.harnessSha256,
    sdkAdapter: manifest.sdkAdapter, image, uid: process.getuid?.() || 1000, gid: process.getgid?.() || 1000,
    subjectId: subject.id, providers, providerBindingRevision: businessProviderBindingDigest(providers, providerRegistrations), nativeMcpGroupIds: [],
  })
  const assertClean = () => {
    assert.ok(readdirSync(directory).every(name => !name.startsWith('operation-')))
    const staging = join(f.root, 'state/.tmp/work')
    assert.ok(!existsSync(staging) || readdirSync(staging).every(name => !name.startsWith('operation-sdk-')))
    assert.equal(existsSync(join(f.root, 'state/home/standalone/input.json')), false)
  }
  const workerLookups = () => f.calls().filter(args => args[0] === 'image' && args[3] === '{{json .Config.Volumes}}')
  const commands = [['sdk-run', '--input-file', input], ['sdk-example', sdkText]]
  for (const [index, command] of commands.entries()) {
    if (index) configurePtc(true)
    const execution = f.invoke(...command)
    const runtimeError = join(f.root, 'state/test-runtime-error')
    assert.equal(execution.status, 0, execution.stderr || (existsSync(runtimeError) ? readFileSync(runtimeError, 'utf8') : execution.stdout))
    assert.equal(JSON.parse(execution.stdout).final_response, controlledResponse)
    assert.equal(workerLookups().length, index)
    assertClean()
  }
  assert.deepEqual(workerLookups()[0], ['image', 'inspect', '--format', '{{json .Config.Volumes}}', image])
  assert.equal(readFileSync(join(f.root, 'state/test-ptc-docker-context'), 'utf8'), 'standalone-fixture')
  assert.equal(f.calls().some(args => args[0] === 'create'), false)

  await t.test('准备期间的已授权会话无法启动 PTC Worker', () => {
    const result = spawnSync(process.execPath, ['--experimental-transform-types', '--import', sourceLoader,
      '--input-type=module', '-e', unpreparedPtcFixture, f.root, sdkText], {
      cwd: f.root, env: { HOME: f.parent, PATH: `${f.bin}:/usr/bin:/bin`, NODE_NO_WARNINGS: '1' }, encoding: 'utf8', timeout: 8000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(workerLookups().length, 1)
    assertClean()
  })

  writeFileSync(f.controlledStillRunning, '')
  const running = f.invoke('sdk-run', '--input-file', input)
  assert.equal(running.status, 1, running.stderr)
  assert.equal(running.stdout, '')
  assertClean()
})

test('独立 sdk-prepare 确认调用配置并保留准备失败的退出码', async t => {
  for (const failure of [false, true]) await t.test(failure ? '模型准备失败' : '模型准备成功', subtest => {
    const f = fixture(subtest, 'sdk')
    const state = join(f.root, 'state/home/standalone')
    if (failure) writeFileSync(f.failPrepare, '')
    const result = f.invoke('sdk-prepare')
    assert.equal(result.status, failure ? 38 : 0, result.stderr)
    assert.equal(f.calls().filter(args => args.includes('home-init')).length, 1)
    assert.equal(f.calls().filter(args => args.includes('sdk-prepare')).length, 1)
    assert.ok(f.calls().every(args => !args.includes('--abort-on-container-exit')))
    assert.equal(existsSync(join(state, 'input.json')), false)
    assert.equal(existsSync(join(state, 'sdk-options.json')), !failure)
    if (failure) assert.match(result.stderr, /尚未配置 SDK 调用模型/)
    else assert.deepEqual(JSON.parse(result.stdout), { prepared: true })
  })
})
