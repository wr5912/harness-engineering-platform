import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { buildNativeRuntimeFixture } from './business-startup.mjs'
import { managedRuntimeFileRoot } from '../instance-assets.ts'
import { writeNativeHarnessFixture } from '../../../../../tests/support/business-workspace.mjs'
import { initializeTestWorkspace, prepareResilienceProgram } from '../../../../../tests/support/resilience-program.mts'

const fixtureKey = '1'.repeat(64)
const digest = char => 'sha256:' + char.repeat(64)

export function publicFixture(t, { apply = false, occupied = false, requireConfiguration = false } = {}) {
  const sourceProgram = resolve(import.meta.dirname, '../../../../..'), root = mkdtempSync(join(tmpdir(), 'hep-up-confirm-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { program, data, business: git } = initializeTestWorkspace(root, { split: true })
  prepareResilienceProgram(program, sourceProgram, { workspaceDependencies: true })
  const bin = join(root, 'bin'), home = join(root, 'home')
  const service = join(root, 'service')
  const id = 'zz-test-confirmation', agent = join(git, 'agents', id), envName = 'CONFIRMATION_FIXTURE_TOKEN'
  const image = digest('2'), deployment = join(data, 'config/deployment.yaml'), log = join(root, 'docker.jsonl'), imageFile = join(root, 'image.json')
  const instance = join(data, '.hep/state/instances', id, 'instance.json'), configuration = join(root, 'compose-configuration')
  const existing = join(data, '.hep/state/instances/zz-test-confirmation-other/instance.json')
  const python = join(bin, 'absent-python')
  const env = { PATH: bin + ':' + process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', DOCKER_HOST: 'unix://' + join(root, 'blocked-docker.sock'),
    HEP_NODE: join(bin, 'node'), HARNESS_NODE: join(bin, 'node'), HEP_PYTHON: python, HARNESS_PYTHON: python, HARNESS_ASSET_ROOT: data,
    HARNESS_BUSINESS_AGENTS_ROOT: git, HARNESS_PLATFORM_SERVICE_ROOT: service, HEP_TEST_INSTANCE_REGISTRY: 'file',
    HEP_INSTANCE_PREVIEW_KEY: fixtureKey, XDG_CONFIG_HOME: join(root, 'xdg') }
  const runOptions = { env, cwd: root, encoding: 'utf8', timeout: 45_000 }
  const run = (entry, args) => spawnSync(entry, args, runOptions)
  const file = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
  const json = (path, value) => file(path, JSON.stringify(value) + '\n')
  mkdirSync(home); mkdirSync(bin); symlinkSync(process.execPath, env.HEP_NODE)
  mkdirSync(service)
  symlinkSync(join(program, 'packages'), join(service, 'packages'), 'dir')
  json(join(data, 'workspace.json'), { schemaVersion: 1, id: 'workspace-confirmation-fixture', legacyRoots: [] })
  json(join(data, 'config/repositories.json'), { schemaVersion: 1, repositories: [{ id: 'business-agents', path: relative(data, git) }] })
  json(join(data, 'config/sites.json'), { assistant: '/assistant/' })
  json(join(data, 'config/business-model-default.json'), { schema_version: '1.2', default: { provider: 'deepseek-official', model: 'deepseek-flash' } })
  json(existing, { name: 'zz-test-confirmation-other', asset_root: data, source_id: `business:${id}`, profile: 'sdk', image_id: digest('9') })
  json(join(git, 'manifest.yaml'), { schema_version: 1, agents: [
    { agent_id: id, path: `agents/${id}`, status: 'active', evaluation_path: `agents/${id}/evaluation.md` },
  ] })
  writeNativeHarnessFixture(git, agent, id, { name: 'Confirmation Fixture', credentialEnvironmentKeys: [envName] })
  file(join(agent, 'dsh-home/AGENTS.md'), '固定的验收身份\n')
  file(join(agent, 'evaluation.md'), '# 固定验收\n')
  for (const args of [['-C', git, 'add', '.'],
    ['-C', git, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'fixture']]) {
    const result = run('git', args)
    assert.equal(result.status, 0, result.stderr)
  }
  const lock = JSON.parse(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), 'utf8'))
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const assetReceipt = join(managedRuntimeFileRoot(dirname(instance), '3.0'), 'asset-load/expected.json')
  json(imageFile, image)
  if (requireConfiguration) file(configuration, 'waiting')
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
const args = process.argv.slice(2)
const image = JSON.parse(readFileSync(${JSON.stringify(imageFile)}, 'utf8'))
const active = ${JSON.stringify(join(root, 'running'))}, dir = dirname(${JSON.stringify(instance)})
const container = 'd'.repeat(64), startedAt = '2026-12-09T00:00:01Z'
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
if (args[0] === 'ps') {
  if (${JSON.stringify(occupied)} && args.includes('name=^/hep-workspace-confirmation-fixture-zz-test-confirmation-dsh$')) {
    console.log(container.slice(0,12));process.exit(0)
  }
  if (existsSync(active) && args.some(value => value === 'label=com.docker.compose.project=hep-workspace-confirmation-fixture-zz-test-confirmation')) {
    console.log(JSON.stringify({ID:container,State:'running',Name:'fixture-runtime',Status:'running',Service:'dsh',
      ConfigFiles:join(dir,'compose.yaml'),WorkingDir:dir}))
  }
  process.exit(0)
}
if (args[0] === 'volume' && args[1] === 'ls') process.exit(0)
if (args[0] === 'image' && args[1] === 'inspect') console.log(JSON.stringify({ Id: image, Os: 'linux',
  Architecture: ${JSON.stringify(arch)}, Config: { Labels: { 'io.hep.runtime-role': 'managed' } } }))
else if (args[0] === 'run' && args.includes('--version') && args.includes(image)) console.log(${JSON.stringify(lock.cli_version)})
else if (${JSON.stringify(apply)} && args[0] === 'compose' && args.includes('config')) {
  const gate = ${JSON.stringify(configuration)}
  if (existsSync(gate)) {
    const end = performance.now() + 5000
    while (readFileSync(gate, 'utf8') === 'waiting' && performance.now() < end) await delay(25)
    if (readFileSync(gate, 'utf8') !== 'allow') { console.error('fixture Compose config refused'); process.exit(29) }
  }
  process.exit(0)
}
else if (${JSON.stringify(apply)} && args[0] === 'compose' && args.includes('down') && args.includes('--remove-orphans')) rmSync(active, { force: true })
else if (${JSON.stringify(apply)} && args[0] === 'compose' && args.includes('up') && args.includes('--no-build')) writeFileSync(active, 'up')
else if (${JSON.stringify(apply)} && args[0] === 'inspect' && args[1] === container) {
  console.log(JSON.stringify([{Id:container,Image:image,State:{Running:true,StartedAt:startedAt}}]))
} else if (${JSON.stringify(apply)} && args[0] === 'exec' && args[1] === container && args[2] === 'node') process.exit(0)
else if (${JSON.stringify(apply)} && args[0] === 'exec' && args[1] === container && args[2] === 'cat') {
  const { nonce, source_id, digest, preset_id, files } = JSON.parse(readFileSync(${JSON.stringify(assetReceipt)},'utf8'))
  console.log(JSON.stringify({ok:true,nonce,source_id,digest,preset_id,pid:42,loaded_at:startedAt,
    files_digest:'sha256:'+createHash('sha256').update(JSON.stringify(files)).digest('hex')}))
}
else process.exit(99)
`, { mode: 0o755 })
  const entry = join(program, 'packages/tooling/hep-deploy/platform-support/hep')
  const bare = ['instance', '--repo', data, 'up', '--source', `business:${id}`, '--mode', 'verification', '--image-id', image]
  const args = [...bare, '--name', id, '--port', '31890']
  const businessLaunch = () => {
    const pluginRoot = join(root, 'fixture-plugin'), sharedSecretFile = join(root, 'fixture-signing-key')
    const config = join(data, 'config/fixture-launch.json')
    buildNativeRuntimeFixture(pluginRoot)
    file(sharedSecretFile, 'inert-fixture-signing-material-'.padEnd(48, 'x'))
    json(config, { assetRoot: data, pluginRoot, sharedSecretFile, coordinatorOrigin: 'http://fixture.invalid:53100' })
    json(join(data, 'config/business-access.json'), { schemaVersion: 1, enabled: true })
    return { config, data }
  }
  return { program, root, data, agent, id, instance, existing, json, file, env,
    setConfiguration: value => file(configuration, value),
    setEnvironment: value => json(deployment, { runtimeEnvironment: { [envName]: value } }), setImage: value => json(imageFile, value),
    call: (...flags) => run(entry, [...args, ...flags]), callBare: (...flags) => run(entry, [...bare, ...flags]),
    callBareAsync: (...flags) => new Promise(resolve => execFile(entry, [...bare, ...flags], runOptions,
      (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }))),
    callNative: (...flags) => run(process.execPath, [join(program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-up.mts'), ...args.slice(1), ...flags]),
    dockerCalls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [], businessLaunch }
}
