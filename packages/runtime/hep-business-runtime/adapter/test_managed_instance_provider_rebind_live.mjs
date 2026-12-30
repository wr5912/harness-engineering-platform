import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createBusinessRepository, isolateBusinessEnvironment, workspaceSnapshot } from '../../../../tests/support/business-workspace.mjs'
import { readGatewayProjection } from '../../../host/hep-instances/contracts/route-projection.ts'
import { writeGatewayProjection } from '../../../host/hep-instances/contracts/route-projection-write.ts'
import { buildNativeRuntimeFixture, yaml } from './fixtures/business-startup.mjs'
import { installInstanceIoFixture } from './fixtures/managed-instance.mts'
import { installPathsCliFixture } from '../../../../apps/cli/tests/fixtures/paths.mts'
import { switchedSource } from './managed-instance-switch-input.mts'

isolateBusinessEnvironment(test)

const execute = promisify(execFile)
const repo = resolve(import.meta.dirname, '../../../..')
const adapter = 'packages/runtime/hep-business-runtime/adapter'
const name = 'zz-test-provider-rebind-live', workspace = 'workspace-rebind-live'
const previousId = 'a'.repeat(64), nextId = 'b'.repeat(64), image = 'sha256:' + 'c'.repeat(64)
const previousTime = '2026-12-08T00:00:00Z', nextTime = '2026-12-08T00:00:01Z'
const previousRevision = '0'.repeat(32)
const version = JSON.parse(readFileSync(join(repo, adapter, 'source.lock.json'), 'utf8')).cli_version
const read = path => readFileSync(path, 'utf8')
const json = path => JSON.parse(read(path))
const events = path => existsSync(path) ? read(path).trim().split('\n').map(line => JSON.parse(line)) : []
const write = (path, bytes, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes, { mode })
}

function copy(root, file, mode = 0o644) {
  write(join(root, file), readFileSync(join(repo, file)), mode)
}

function link(root, file) {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  symlinkSync(join(repo, file), join(root, file))
}

function stageProgram(root) {
  for (const shell of ['apps/cli/hep', 'packages/tooling/hep-deploy/platform-support/hep']) copy(root, shell, 0o755)
  for (const file of ['apps/cli/hep.mts', 'apps/cli/retired-instance.mts', 'packages/tooling/hep-deploy/platform-support/tool-env.sh', 'packages/tooling/hep-deploy/platform-support/interpreters.sh',
    'packages/tooling/hep-deploy/platform-support/runtime-env.sh', adapter + '/business.ts', adapter + '/managed-instance-provider-rebind.mts']) copy(root, file)
  for (const file of ['packages/host', 'node_modules', 'packages/tooling/hep-deploy/workspace-layout-lock.mts',
    'packages/tooling/hep-deploy/platform-support/profile',
    'packages/tooling/hep-deploy/platform-support/store', 'packages/tooling/hep-deploy/platform-support/plugin/src', 'packages/tooling/hep-deploy/platform-support/plugin/node_modules', 'packages/tooling/hep-deploy/platform-support/plugin/package.json',
    'packages/runtime/hep-business-runtime/contracts', 'packages/runtime/hep-business-runtime/package.json']) link(root, file)
  installPathsCliFixture(root)
  for (const file of readdirSync(join(repo, adapter))) {
    if (!['business.ts', 'managed-instance-provider-rebind.mts'].includes(file) && !file.startsWith('test')) link(root, adapter + '/' + file)
  }
  buildNativeRuntimeFixture(join(root, 'packages/tooling/hep-deploy/platform-support/plugin'))
}

function stageAuthority({ program, data, database, storeLog }) {
  const store = installInstanceIoFixture(program, true)
  const url = join(program, 'fixture-db-url')
  write(url, 'postgresql://unused.invalid/isolated\n', 0o600)
  write(join(program, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=' + url + '\n')
  write(join(store, 'instances.mts'), `
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { writeGatewayProjection } from ${JSON.stringify(pathToFileURL(join(repo, 'packages/host/hep-instances/contracts/route-projection-write.ts')).href)}
const expected = ${JSON.stringify({ data, url, name, database, storeLog })}
const current = () => JSON.parse(readFileSync(expected.database, 'utf8'))
const log = value => appendFileSync(expected.storeLog, JSON.stringify(value) + '\\n')
function scope(data, url, name = expected.name) {
  assert.equal(data, expected.data)
  assert.equal(url, expected.url)
  assert.equal(name, expected.name)
}
function save(action, data, value, generation) {
  writeFileSync(expected.database, JSON.stringify(value))
  writeGatewayProjection(data, [value])
  log({ action, generation, revision: value.business_control.runtime_generation, status: value.status, route: value.route_ready })
}
export async function listInstances(data, url, name) {
  scope(data, url, name)
  log({ action: 'read' })
  return [{ payload: current() }]
}
export async function saveInstance(data, url, value, generation) {
  scope(data, url, value.name)
  if (generation && (current().sdk_operation_id !== generation || value.sdk_operation_id !== generation)) throw Error('实例登记已切换运行代次')
  save('write', data, value, generation)
  return { id: 'fixture-registration' }
}
export async function confirmInstanceLifecycle(data, url, name, status, generation) {
  scope(data, url, name)
  const row = current()
  assert.ok(['running', 'creating'].includes(status))
  assert.ok(generation)
  if (row.business_control.runtime_generation !== generation) throw Error('实例登记已变化')
  save('confirm', data, { ...row, status, route_ready: status === 'running' }, generation)
}
export async function deleteInstanceRegistration() { throw Error('不允许测试删除') }
`)
}

function stageDocker({ root, target, home, port }) {
  const commands = join(root, 'docker.jsonl')
  const settings = { target, home, port, commands, previousId, nextId, image,
    previousTime, nextTime, version, switched: join(root, 'switched') }
  write(join(root, 'bin/docker'), '#!' + process.execPath + '\n' + `
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const f = ${JSON.stringify(settings)}
const args = process.argv.slice(2)
const switched = fs.existsSync(f.switched)
const id = switched ? f.nextId : f.previousId, time = switched ? f.nextTime : f.previousTime
fs.appendFileSync(f.commands, JSON.stringify(args) + '\\n')
if (args[0] === 'ps') console.log(JSON.stringify({ ID: id, ConfigFiles: f.target + '/compose.yaml', WorkingDir: f.target }))
else if (args[0] === 'inspect') {
  assert.equal(args[1], id)
  const mounts = [{ Destination: '/var/lib/dsh', Source: f.home, Type: 'bind', RW: true }]
  console.log(JSON.stringify([{ Id: id, Image: f.image, State: { Running: true, StartedAt: time }, Mounts: mounts }]))
} else if (args[0] === 'run') {
  assert.ok(args.includes(f.image))
  assert.ok(args.includes('--read-only'))
  assert.equal(args.at(-1), '--version')
  console.log(f.version)
} else if (args[0] === 'compose') {
  assert.equal(process.env.DSH_IMAGE_TAG, f.image)
  assert.equal(process.env.DSH_HOME_HOST, f.home)
  assert.equal(process.env.FIXTURE_ONLY_DECLARED, undefined)
  assert.equal(args[args.indexOf('--project-directory') + 1], f.target)
  if (args.includes('config')) assert.ok(args.includes('--quiet'))
  else {
    assert.ok(args.includes('up') && args.includes('--force-recreate'))
    assert.equal(switched, false, '恢复来源不可用时不能发第二次 Compose 启动')
    fs.writeFileSync(f.switched, '')
  }
} else if (args[0] === 'exec' && args[1] === f.nextId) {
  if (args[2] === 'node') assert.equal(args.at(-1), String(f.port))
  else {
    assert.equal(args[2], 'cat')
    const expected = JSON.parse(fs.readFileSync(f.target + '/dsh-home/profiles/web/asset-load/expected.json', 'utf8'))
    const digest = createHash('sha256').update(JSON.stringify(expected.files)).digest('hex')
    console.log(JSON.stringify({ ...expected, ok: true, files_digest: 'sha256:' + digest, loaded_at: time, pid: 42 }))
  }
} else process.exit(96)
`, 0o700)
  return commands
}

async function listen(t, host, respond) {
  const server = createServer(respond)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  return server.address().port
}

async function sourceAndRuntime(t, root, data, database) {
  const { agent, source } = createBusinessRepository(data, { id: name })
  const harness = join(agent, 'harness.yaml'), httpLog = join(root, 'http.jsonl')
  const port = await listen(t, '127.0.0.1', (request, response) => {
    const session = request.method === 'POST'
    writeFileSync(httpLog, JSON.stringify({ actor: 'runtime', method: request.method, path: request.url }) + '\n', { flag: 'a' })
    if (session) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ result: { ok: true, value: { items: [] } } }))
    } else {
      response.setHeader('x-harness-business-transport-version', '3')
      response.setHeader('x-harness-provider-binding-revision', json(database).business_control.runtime_generation)
      response.end('固定业务 Runtime')
    }
  })
  const gateway = await listen(t, '127.0.0.2', (request, response) => {
    const observed = json(database)
    writeFileSync(httpLog, JSON.stringify({ actor: 'gateway', method: request.method, path: request.url, exposed: observed.route_ready }) + '\n', { flag: 'a' })
    renameSync(harness, harness + '.fixture-offline')
    response.writeHead(503, { 'content-type': 'text/plain' })
    response.end('固定网关失败')
  })
  return { agent, source, port, gateway, httpLog }
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-rebind-live-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), program = join(root, 'platform-authority'), view = join(root, 'cli-install')
  const database = join(root, 'registration.json'), storeLog = join(root, 'registry.jsonl')
  const runtime = await sourceAndRuntime(t, root, data, database)
  const { source, port, gateway, httpLog } = runtime
  const target = join(data, '.hep/state/instances', name), home = join(target, 'dsh-home')
  const web = '/agents/' + name + '/instances/' + name + '/', project = 'hep-' + workspace + '-' + name
  const manifest = { name, agent_id: name, source_id: source, source_kind: 'business', asset_root: data, workspace_id: workspace,
    instance_id: 'retained-instance-id', profile: 'web', mode: 'eval', port, web_base_path: web, route_ready: true, status: 'running',
    image_id: image, image_tag: 'retained-runtime', home_directory: home, project, container_name: project + '-dsh',
    session_preset: name, target_preset: name, required_env_names: ['FIXTURE_ONLY_DECLARED'],
    business_control: { access_mode: 'anonymous', identity_mode: 'development', runtime_generation: previousRevision,
      source_digest: 'sha256:' + 'd'.repeat(64), origin: 'http://127.0.0.1:' + port } }
  const contract = switchedSource(data, manifest)
  Object.assign(manifest, { harness_schema_version: contract.harness_schema_version, native_home: contract.native_home,
    mounts: { workspace: contract.workspace, presets: contract.presets, managed: contract.managed } })
  write(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  write(join(data, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, gateway: {
    host: '127.0.0.2', port, publicOrigin: 'http://127.0.0.2:' + gateway, instances: [
      { agentId: name, instanceId: name, accessMode: 'authenticated', identityMode: 'published' },
    ],
  } }))
  write(join(data, 'config/deployment.yaml'), 'runtimeEnvironment:\n  FIXTURE_ONLY_DECLARED: do-not-reproject\n')
  write(database, JSON.stringify(manifest))
  writeGatewayProjection(data, [manifest])
  write(join(home, 'session.json'), '{"state":"original"}\n', 0o600)
  write(join(target, 'compose.yaml'), yaml.dump({ services: { dsh: { volumes: [
    { target: '/opt/harness-business/business.patch.yml' },
  ] } } }).replaceAll('\n', '\r\n'))
  write(join(target, 'business.patch.yml'), yaml.dump([{ insert: [{ id: 'hep-business-runtime', config: {
    binding: { agentId: name, instanceId: name, workspaceId: workspace, runtimeGeneration: previousRevision, sourceDigest: manifest.business_control.source_digest },
    providerBindingRevision: previousRevision,
  } }] }]).replaceAll('\n', '\r\n'))
  stageProgram(view)
  stageAuthority({ program, data, database, storeLog })
  const dockerLog = stageDocker({ root, target, home, port })
  const lock = join(root, 'private-lock.mts'), hook = join(root, 'preload.mjs')
  write(lock, `import { acquireManagedInstanceMutationLock as actual } from ${JSON.stringify(pathToFileURL(join(repo, adapter, 'managed-instance-host-lock.mts')).href)}
export const acquireManagedInstanceMutationLock = (dataRoot, directory, timeout, signal) =>
  actual(dataRoot, directory, timeout, signal, ${JSON.stringify(join(root, 'startup.lock'))})
`)
  write(hook, `import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  const rebind = specifier === './managed-instance-host-lock.mts' && context.parentURL?.endsWith('/managed-instance-provider-rebind.mts')
  return next(rebind ? ${JSON.stringify(pathToFileURL(lock).href)} : specifier, context)
} })
`)
  const run = async (...args) => {
    const env = { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, HOME: root,
      HEP_NODE: process.execPath, HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python'),
      HARNESS_ASSET_ROOT: data, HARNESS_PROGRAM_ROOT: view, HARNESS_PLATFORM_SERVICE_ROOT: program, NODE_OPTIONS: '--import=' + hook,
      FIXTURE_ONLY_DECLARED: 'ambient-must-not-leak' }
    try {
      return { status: 0, ...await execute(join(view, 'packages/tooling/hep-deploy/platform-support/hep'), ['instance', '--repo', data, 'provider-rebind', name, ...args],
        { cwd: root, env, encoding: 'utf8', timeout: 30_000 }) }
    } catch (error) {
      if (typeof error.code !== 'number' || error.killed) throw error
      return { status: error.code, stdout: error.stdout, stderr: error.stderr }
    }
  }
  return { data, database, storeLog, dockerLog, httpLog, home, target, web, run }
}

test('provider-rebind 公开执行保留原环境，且真实网关拒绝后按 Web 代次隐藏路由', async t => {
  const f = await fixture(t), original = workspaceSnapshot(f.target)
  const preview = await f.run('--preview', '--bindings', '{}')
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  assert.equal(plan.status, 'preview')
  assert.equal(plan.changed, true)
  assert.deepEqual(workspaceSnapshot(f.target), original)
  const paths = ['compose.yaml', 'business.patch.yml'].map(file => join(f.target, file))
  const previousArtifacts = paths.map(read)
  try {
    paths.forEach((path, index) => writeFileSync(path, previousArtifacts[index].replaceAll('\r\n', '\n')))
    const normalized = await f.run('--preview', '--bindings', '{}')
    assert.equal(normalized.status, 0, normalized.stderr)
    assert.equal(JSON.parse(normalized.stdout).digest, plan.digest)
  } finally { paths.forEach((path, index) => writeFileSync(path, previousArtifacts[index])) }
  const applied = await f.run('--expected', plan.digest, '--bindings', '{}')
  assert.equal(applied.status, 1, applied.stdout + applied.stderr)
  assert.match(applied.stderr, /provider_binding_recovery_required/)
  const changes = events(f.storeLog).filter(event => event.action !== 'read')
  const published = changes.find(event => event.action === 'confirm' && event.status === 'running')
  assert.ok(published, applied.stderr + '\n' + JSON.stringify(changes))
  assert.match(published.generation, /^[0-9a-f]{32}$/)
  assert.notEqual(published.generation, previousRevision)
  assert.deepEqual(changes.filter(event => event.action === 'confirm').map(event => [event.status, event.generation]),
    [['running', published.generation], ['creating', published.generation]])
  assert.deepEqual(changes[0], { action: 'write', revision: published.generation, status: 'creating', route: false })
  assert.equal(changes.at(-1).route, false)
  const current = json(f.database)
  assert.equal(current.route_ready, false)
  assert.equal(current.business_control.runtime_generation, previousRevision)
  assert.deepEqual(readGatewayProjection(f.data), [])
  const state = json(join(f.target, 'provider-rebind.json'))
  assert.equal(state.status, 'recovery_required')
  assert.equal(state.rollbackVerified, false)
  assert.match(state.error, /503|网关/)
  assert.match(state.recoveryError, /harness\.yaml|Harness|来源/)
  const rollback = json(join(f.target, '.provider-rebind-rollback.json'))
  assert.equal(rollback.manifest.business_control.runtime_generation, previousRevision)
  assert.ok(rollback.artifacts.compose.includes('\r\n'))
  const retry = await f.run('--preview', '--bindings', '{}')
  assert.equal(retry.status, 1)
  assert.match(retry.stderr, /provider_binding_recovery_required/)
  assert.deepEqual(json(join(f.target, 'provider-rebind.json')), state)
  assert.equal(read(join(f.home, 'session.json')), '{"state":"original"}\n')
  assert.equal(events(f.dockerLog).filter(args => args[0] === 'compose' && args.includes('up')).length, 1)
  assert.ok(events(f.httpLog).some(event => event.actor === 'runtime' && event.method === 'POST'))
  assert.deepEqual(events(f.httpLog).filter(event => event.actor === 'gateway'), [
    { actor: 'gateway', method: 'GET', path: f.web, exposed: true },
  ])
})
