import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'
import { installPathsCliFixture } from '../../../../apps/cli/tests/fixtures/paths.mts'
import { createSdkWorkspaceLayout } from '../../../../tests/support/sdk-workspace.mjs'
import { allocateCommandScratch, inspectTemporaryRegistration } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { sdkOperationPath } from '../../../host/hep-instances/contracts/sdk-operation-paths.ts'
import { businessSourceDigest } from './business.ts'
import { IMAGE_LABEL_KEY } from './source-contract.mts'

isolateBusinessEnvironment(test)

const adapter = import.meta.dirname, sourceProgram = resolve(adapter, '../../../..')
const imageId = 'sha256:' + 'a'.repeat(64)
const fingerprint = 'sha256:' + 'd'.repeat(64)
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const version = JSON.parse(readFileSync(join(adapter, 'source.lock.json'), 'utf8')).cli_version
const name = 'fixture-sdk', source = 'business:' + name
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

function write(path, contents, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents, { mode })
}

function cliFixtureBranches(pg) {
  const branches = {
    packages: ['runtime', 'tooling', ...(pg ? ['host'] : [])],
    'packages/runtime': ['hep-business-runtime'],
    'packages/runtime/hep-business-runtime': ['adapter'],
    'packages/tooling': ['hep-deploy'],
    'packages/tooling/hep-deploy': ['platform-support'],
  }
  if (pg) Object.assign(branches, {
    'packages/host': ['hep-persistence-postgres'],
    'packages/host/hep-persistence-postgres': ['contracts', 'package.json'],
    'packages/host/hep-persistence-postgres/contracts': ['instance-database.ts'],
  })
  return branches
}

function stageCli(program, root, pg) {
  for (const folder of ['apps/cli', 'packages/tooling/hep-deploy/platform-support/store', 'packages/runtime/hep-business-runtime/adapter']) {
    mkdirSync(join(program, folder), { recursive: true })
  }
  for (const path of ['apps/cli/hep', 'apps/cli/hep.mts', 'apps/cli/package.json', 'apps/cli/instance-io.mts', 'apps/cli/retired-instance.mts',
    'packages/tooling/hep-deploy/platform-support/hep', 'packages/tooling/hep-deploy/platform-support/tool-env.sh', 'packages/tooling/hep-deploy/platform-support/interpreters.sh', 'packages/tooling/hep-deploy/platform-support/runtime-env.sh']) {
    copyFileSync(join(sourceProgram, path), join(program, path))
  }
  for (const [directory, children] of Object.entries(cliFixtureBranches(pg))) {
    mkdirSync(join(program, directory), { recursive: true })
    for (const name of readdirSync(join(sourceProgram, directory))) {
      if (!children.includes(name)) symlinkSync(join(sourceProgram, directory, name), join(program, directory, name))
    }
  }
  const plugin = 'packages/tooling/hep-deploy/platform-support/plugin'
  symlinkSync(join(sourceProgram, plugin), join(program, plugin))
  installPathsCliFixture(program)
  for (const path of readdirSync(adapter)) {
    if (path.startsWith('.') || path.startsWith('test')) continue
    const file = join(program, 'packages/runtime/hep-business-runtime/adapter', path)
    if (['managed-instance-sdk-run.mts', 'managed-instance-sdk-register.mts', 'sdk-instance.mts'].includes(path)) copyFileSync(join(adapter, path), file)
    else symlinkSync(join(adapter, path), file)
  }
  const lock = join(root, 'startup.lock')
  const shim = join(root, 'lock.mts')
  const extension = join(root, 'lock-hook.mjs')
  write(shim, `import { acquireManagedInstanceMutationLock as acquire } from ${JSON.stringify(join(adapter, 'managed-instance-host-lock.mts'))}
export const acquireManagedInstanceMutationLock = (dataRoot, directory, wait, signal) =>
  acquire(dataRoot, directory, wait, signal, ${JSON.stringify(lock)})
`)
  write(extension, `import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === './managed-instance-host-lock.mts' && context.parentURL?.endsWith('/managed-sdk-target.mts')
    ? pathToFileURL(${JSON.stringify(shim)}).href : specifier, context)
} })
`)
  return extension
}

function fakeDocker(root, marker, registration) {
  const path = join(root, 'bin/docker'), calls = join(root, 'docker.jsonl')
  write(path, `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n')
if (args[0] === 'ps') {
  if (fs.existsSync(${JSON.stringify(join(root, 'foreign-name'))})) console.log('foreign-container')
} else if (args[0] === 'image' && args[1] === 'inspect') {
  if (fs.existsSync(${JSON.stringify(join(root, 'cancel-image'))})) fs.writeFileSync(${JSON.stringify(marker)}, '')
  console.log(JSON.stringify([{ Id: ${JSON.stringify(imageId)}, Os: 'linux', Architecture: ${JSON.stringify(arch)},
    Config: { Labels: { [${JSON.stringify(IMAGE_LABEL_KEY)}]: ${JSON.stringify(fingerprint)} } } }]))
} else if (args[0] === 'run') {
  console.log(${JSON.stringify(version)})
} else if (args[0] === 'compose') {
  if (!fs.existsSync(${JSON.stringify(registration)})) process.exit(92)
  const registered = JSON.parse(fs.readFileSync(${JSON.stringify(registration)}, 'utf8'))
  const compose = JSON.parse(fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8'))
  const environmentFile = compose.secrets.hep_runtime_environment.file
  const environment = JSON.parse(fs.readFileSync(environmentFile, 'utf8'))
  const environmentMode = fs.statSync(environmentFile).mode & 0o777
  const controlFile = compose.services.dsh.volumes.find(volume => volume.target === '/opt/harness-sdk/control.patch.json')?.source
  const controlPatch = controlFile && JSON.parse(fs.readFileSync(controlFile, 'utf8'))
  fs.writeFileSync(${JSON.stringify(join(root, 'runtime-observation.json'))},
    JSON.stringify({ environmentFile, environment, environmentMode, controlPatch }), { mode: 0o600 })
  if (registered.business_control) {
    console.log(JSON.stringify({ type: 'sdk-control-ack', sdk_operation_id: registered.sdk_operation_id, runtime_generation: registered.sdk_operation_id,
      binding_digest: 'sha256:' + 'b'.repeat(64), private_marker: 'fixture-private-output' }))
    console.error('fixture-private-output')
  }
  console.log(JSON.stringify({ type: 'initialized', session_id: 'fixture-session' }))
  console.log(JSON.stringify({ type: 'result', status: 'completed', session_id: 'fixture-session', final_response: 'fixture-response' }))
} else process.exit(91)
`, 0o700)
  return () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : []
}

function stagePostgresFixture(root, program, data, database, pgCalls) {
  const url = join(root, 'database.url')
  write(url, 'postgresql://fixture@127.0.0.1/fixture\n', 0o600)
  write(join(program, '.hep/state/config/hep-platform.env'), [
    'HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true', 'HEP_EVALUATION_PG_ENABLED=true',
    'HEP_DATABASE_URL_FILE=' + url, '',
  ].join('\n'))
  const persistence = 'packages/host/hep-persistence-postgres'
  write(join(program, persistence, 'package.json'), readFileSync(join(sourceProgram, persistence, 'package.json')))
  write(join(program, persistence, 'contracts/instance-database.ts'), `import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
export async function listInstances(dataRoot: string, config: string, name?: string) {
  assert.equal(dataRoot, ${JSON.stringify(data)})
  assert.equal(config, ${JSON.stringify(url)})
  const path = ${JSON.stringify(database)}
  if (!existsSync(path)) return []
  const payload = JSON.parse(readFileSync(path, 'utf8'))
  return !name || name === payload.name ? [{ payload }] : []
}
`)
  write(join(program, 'apps/cli/instance-io.mts'), `import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const [operation, program, data, name, generation] = process.argv.slice(2)
assert.equal(program, ${JSON.stringify(program)})
assert.equal(data, ${JSON.stringify(data)})
const row = ${JSON.stringify(database)}
if (operation !== 'authority') assert.equal(name, ${JSON.stringify(name)})
appendFileSync(${JSON.stringify(pgCalls)}, JSON.stringify({ operation, generation }) + '\\n')
if (operation === 'authority') console.log('{"enabled":true}')
else if (operation === 'read') console.log(existsSync(row) ? readFileSync(row, 'utf8') : 'null')
else {
  assert.ok(['create', 'write'].includes(operation))
  if (generation) assert.equal(readFileSync(row, 'utf8').includes(generation), true)
  writeFileSync(row, readFileSync(0), { flag: operation === 'create' ? 'wx' : 'w' })
  console.log('{}')
}
`)
}

function fixture(t, { sdk = true, pg = false, frozen = false, publishedGroups = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-sdk-run-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { data, program, business, home: managerHome } = createSdkWorkspaceLayout(root, { installed: pg })
  const profile = sdk ? 'sdk' : 'web'
  const { agent, git } = createBusinessRepository(data, { id: name, profile, business, managerHome })
  const harness = join(agent, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8') + 'project_workspace: {path: project}\n')
  write(join(agent, 'project/AGENTS.md'), '固定 SDK 项目\n')
  write(join(agent, 'deployment.env.example'), 'SERVICE_URL=https://fixture.invalid\nOPTIONAL_MODEL=\n')
  if (publishedGroups) {
    write(join(agent, 'dsh-home/profiles', profile, 'cordis.patch.yml'), JSON.stringify([{ insert: [{ id: 'mcp-session-manager',
      name: 'file:///opt/harness-native-mcp/index.mjs', config: { servers: [{ id: 'inventory', url: '/mcp/groups/inventory/v2', nativeBusiness: true }], groups: [] } }] }]))
    write(join(data, '.hep/state/mcp/cache/host/manager.json'), JSON.stringify({ schemaVersion: 'runtime', publicationAuth: { bearerToken: 'fixture' },
      servers: [{ id: 'local-inventory', enabled: true, url: 'http://127.0.0.1:18087/mcp/' }],
      groups: [{ id: 'inventory', members: [{ serverId: 'local-inventory', names: ['read_inventory'] }] }] }))
    write(join(data, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], operations: [
      { serverId: 'local-inventory', operationId: 'read_inventory', method: 'TOOLS/CALL', kind: 'read', target: 'http://127.0.0.1:18087/mcp/' },
    ] }))
  }
  const variantId = 'VAR-sdk', variant = join(agent, 'variants', variantId)
  let selectedSource = source, commit
  if (frozen) {
    mkdirSync(variant, { recursive: true })
    copyFileSync(harness, join(variant, 'harness.yaml'))
    for (const directory of ['dsh-home', 'project']) cpSync(join(agent, directory), join(variant, directory), { recursive: true })
    copyFileSync(join(agent, 'deployment.env.example'), join(variant, 'deployment.env.example'))
    git(['add', '.']); git(['commit', '-m', '固定 SDK 变体'])
    commit = git(['rev-parse', 'HEAD'])
    selectedSource = `${source}/variants/${variantId}@${commit}`
  }
  write(join(data, 'config/business-model-default.json'), JSON.stringify({ schema_version: '1.2',
    default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' } }))
  write(join(data, '.hep/state/artifacts/runtime-images/registry.json'), JSON.stringify({
    schemaVersion: 1, selected: { id: imageId, arch, fingerprint },
  }))
  const hook = stageCli(program, root, pg)
  const target = join(data, '.hep/state/instances', name)
  const registration = join(target, 'instance.json'), database = join(root, 'database.json')
  const marker = join(root, 'stop-requested')
  const commands = fakeDocker(root, marker, pg ? database : registration)
  const pgCalls = join(root, 'pg.jsonl')
  if (pg) stagePostgresFixture(root, program, data, database, pgCalls)
  const input = join(root, 'input.json')
  write(input, '{"input":"neutral fixture"}\n')
  const env = { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, HEP_NODE: process.execPath,
    HARNESS_PROGRAM_ROOT: program, HEP_ROOT: program, HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python'),
    HARNESS_SDK_STOP_FILE: marker, NODE_OPTIONS: '--import=' + hook, HARNESS_SDK_OPERATION_ID: 'fixture-sdk-operation', HARNESS_SDK_CONTROL_FILE: undefined, SERVICE_URL: '' }
  const args = ['instance', '--repo', data, 'sdk-run', '--source', selectedSource, '--instance', name, '--input-file', input]
  const run = (extra = [], operationId = env.HARNESS_SDK_OPERATION_ID) => spawnSync(join(program, 'packages/tooling/hep-deploy/platform-support/hep'), [...args, ...extra], {
    cwd: root, env: { ...env, HARNESS_SDK_OPERATION_ID: operationId }, encoding: 'utf8', timeout: 20_000 })
  return { root, data, program, input, env, target, marker, registration, database, pgCalls, commands, run, selectedSource, variant, variantId, commit }
}

test('正式托管 SDK CLI 复用现有 Node 执行器，保持空环境、文件与 PG 代次', t => {
  for (const pg of [false, true]) {
    const fx = fixture(t, { pg })
    write(join(fx.data, 'config/business-access.json'), '{"schemaVersion":1,"enabled":true,"agents":[]}')
    if (pg) write(join(fx.data, 'config/deployment.yaml'), 'runtimeEnvironment:\n  SERVICE_URL: https://deployment.fixture.invalid\n  UNDECLARED: unused\n')
    const result = fx.run()
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    const events = result.stdout.trim().split('\n').map(JSON.parse)
    assert.deepEqual(events.map(event => event.type), ['launching', 'initialized', 'result'])
    assert.equal(events.at(-1).final_response, 'fixture-response')
    const saved = readJson(pg ? fx.database : fx.registration)
    assert.equal(saved.sdk_operation_id, 'fixture-sdk-operation')
    assert.equal(saved.status, 'completed')
    assert.equal(saved.port, null)
    assert.equal(Object.hasOwn(readJson(join(fx.target, 'compose.yaml')).services.dsh, 'ports'), false)
    const { environment, environmentFile, environmentMode } = readJson(join(fx.root, 'runtime-observation.json'))
    assert.deepEqual(environment,
      { SERVICE_URL: pg ? 'https://deployment.fixture.invalid' : '', OPTIONAL_MODEL: '' })
    assert.equal(environmentMode, 0o600)
    assert.ok(environmentFile.startsWith(join(fx.data, '.tmp/work') + '/'))
    if (existsSync(environmentFile)) {
      const scratch = inspectTemporaryRegistration(fx.root, relative(fx.root, dirname(environmentFile)))
      assert.equal(scratch?.state, 'terminal', '宿主尚未回收时须解除本次运行的暂存租约')
    }
    if (pg) {
      assert.equal(existsSync(fx.registration), false)
      const writes = readFileSync(fx.pgCalls, 'utf8').trim().split('\n').map(JSON.parse).filter(item => item.operation === 'write')
      assert.deepEqual(writes.map(item => item.generation), [undefined, 'fixture-sdk-operation'])
    }
  }
})

test('托管 SDK 连续两次运行同一冻结变体，保持来源和已登记 HOME', async t => {
  for (const pg of [false, true]) await t.test(pg ? 'PG 登记 CLI' : '文件登记', t => {
    const fx = fixture(t, { pg, frozen: true })
    const path = pg ? fx.database : fx.registration
    const first = fx.run()
    assert.equal(first.status, 0, first.error?.message ?? first.stderr)
    const initial = readJson(path)
    const marker = join(initial.home_directory, 'keep-fixture.txt')
    const workspaceFile = 'AGENTS.md'
    const frozenText = readFileSync(join(initial.mounts.workspace, workspaceFile), 'utf8')
    write(marker, '保留已登记 HOME')
    write(join(fx.variant, 'project', workspaceFile), '本次本地修改不能进入已冻结 SDK')

    const second = fx.run([], 'fixture-sdk-next-operation')
    assert.equal(second.status, 0, second.error?.message ?? second.stderr)
    const current = readJson(path)
    for (const registration of [initial, current]) {
      assert.equal(registration.source_id, fx.selectedSource)
      assert.equal(registration.source_ref, `git:${fx.commit}`)
      assert.equal(registration.source_path, `agents/${name}/variants/${fx.variantId}`)
      assert.equal(registration.variant_id, fx.variantId)
    }
    assert.equal(current.instance_id, initial.instance_id)
    assert.equal(current.home_directory, initial.home_directory)
    assert.equal(current.sdk_operation_id, 'fixture-sdk-next-operation')
    assert.equal(current.status, 'completed')
    assert.equal(readFileSync(marker, 'utf8'), '保留已登记 HOME')
    assert.equal(readFileSync(join(current.mounts.workspace, workspaceFile), 'utf8'), frozenText)
    assert.equal(fx.commands().filter(args => args[0] === 'compose').length, 2)
    if (pg) {
      assert.equal(existsSync(fx.registration), false)
      const writes = readFileSync(fx.pgCalls, 'utf8').trim().split('\n').map(JSON.parse).filter(item => item.operation === 'write')
      assert.deepEqual(writes.map(item => item.generation), [undefined, 'fixture-sdk-operation', undefined, 'fixture-sdk-next-operation'])
    }
  })
})

test('SDK 公开入口拒绝把已有受控 SDK 登记当作普通提示词运行', t => {
  for (const pg of [false, true]) {
    const fx = fixture(t, { pg })
    const home = join(fx.target, 'dsh-home')
    const path = pg ? fx.database : fx.registration
    mkdirSync(home, { recursive: true })
    const registered = JSON.stringify({ profile: 'sdk', mode: 'verification', name, home_directory: home,
      asset_root: fx.data, workspace_id: 'workspace-fixture-sdk', source_id: source,
      business_control: { runtime_generation: 'bound-generation', provider_bindings: { authentication: 'fixture-identity' } } })
    write(path, registered)
    const rejected = fx.run()
    assert.equal(rejected.status, 1, rejected.stderr)
    assert.match(rejected.stderr, /受控 SDK 尚未接入 R02/)
    assert.equal(JSON.parse(rejected.stdout).runtime_started, false)
    assert.deepEqual(fx.commands(), [])
    assert.equal(readFileSync(path, 'utf8'), registered)
    assert.equal(existsSync(join(fx.target, 'sdk-launch.json')), false)
  }
})

async function attachSdkControlFixture(t, fx, operation) {
  const scratch = allocateCommandScratch(fx.root, fx.data)
  const privateDir = join(scratch.path, 'sdk-control'), socketPath = join(privateDir, 'control.sock'), capabilityFile = join(privateDir, 'capability')
  mkdirSync(privateDir, { mode: 0o700 })
  const directoryFd = openSync(privateDir, constants.O_RDONLY | constants.O_DIRECTORY)
  const server = createServer(socket => socket.destroy()).listen(`/proc/self/fd/${directoryFd}/control.sock`)
  t.after(async () => {
    try { await new Promise(resolve => server.close(resolve)) }
    finally { closeSync(directoryFd); if (existsSync(scratch.path)) scratch.close() }
  })
  await once(server, 'listening')
  chmodSync(socketPath, 0o600)
  const opaqueToken = 'sdk_fixture_private_channel_capability_V001'
  write(capabilityFile, opaqueToken, 0o600)
  const descriptor = join(scratch.path, 'control.json')
  write(join(sdkOperationPath(fx.data, operation), 'operation.json'), JSON.stringify({ id: operation, instance_id: name,
    temporary: basename(scratch.path), status: 'running' }), 0o600)
  write(descriptor, JSON.stringify({ version: 1, instanceId: name, operationId: operation, socketPath, capabilityFile }), 0o600)
  fx.env.HARNESS_SDK_CONTROL_FILE = descriptor
  return opaqueToken
}

function assertNativeSdkProfile(patch) {
  assert.equal(patch.find(row => row.id === 'tool-registry-native')?.disabled, false)
  assert.equal(patch.find(row => row.id === 'tool-registry-ptc')?.disabled, true)
  assert.equal(patch.flatMap(row => row.insert ?? []).find(row => row.id === 'hep-sdk-control')?.config.nativeTools, true)
}

function registerNativeSdkFixture(fx) {
  const register = (...args) => spawnSync(process.execPath,
    [join(fx.program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-sdk-register.mts'), '--repo', fx.data,
      'sdk-register', '--instance', name, '--source', fx.selectedSource, ...args],
    { cwd: fx.root, env: fx.env, encoding: 'utf8', timeout: 20_000 })
  const prepared = register()
  assert.equal(prepared.status, 0, prepared.stderr)
  const preview = JSON.parse(prepared.stdout)
  const revision = 'sha256:' + '9'.repeat(64)
  const binding = { sourceDigest: preview.source_digest, subjectId: 'fixture-machine',
    providerBindingRevision: revision, authentication: 'fixture-auth', identityTrust: 'fixture-trust', accessAuthorization: 'fixture-policy',
    nativeMcpGroupIds: ['inventory'] }
  assert.equal(preview.source_ref, 'git:' + fx.commit)
  assert.deepEqual(preview.native_mcp_group_ids, ['inventory'])
  assert.ok(fx.commands().every(args => args[0] === 'ps'), '预览仅允许核对现有容器')
  assert.equal(existsSync(fx.database), false)
  const wrong = register('--registration', JSON.stringify({ ...binding, sourceDigest: 'sha256:' + 'f'.repeat(64) }))
  assert.match(wrong.stderr, /来源摘要已变化/)
  const { accessAuthorization: _policyProvider, ...withoutPolicy } = binding
  assert.match(register('--registration', JSON.stringify(withoutPolicy)).stderr, /防护策略提供方/)
  for (const ids of [[], ['inventory', 'inventory'], ['somewhere-else']]) {
    const rejected = register('--registration', JSON.stringify({ ...binding, nativeMcpGroupIds: ids }))
    assert.match(rejected.stderr, /发布组|登记参数无效/)
  }
  const policy = join(fx.data, 'config/business-access.json')
  const readAccess = readJson(policy)
  write(policy, JSON.stringify({ ...readAccess, operations: readAccess.operations.map(value => ({ ...value, kind: 'write' })) }))
  assert.match(register('--registration', JSON.stringify(binding)).stderr, /发布组/)
  write(policy, JSON.stringify(readAccess))
  assert.ok(fx.commands().every(args => args[0] === 'ps'), '拒绝的登记没有启动容器')
  const created = register('--registration', JSON.stringify(binding))
  assert.equal(created.status, 0, created.stderr)
  const prior = readJson(fx.database)
  const control = prior.business_control
  const { workspace, presets, managed } = prior.mounts
  assert.equal(prior.status, 'stopped')
  assert.equal(prior.sdk_registration_pending, true)
  assert.equal(prior.sdk_operation_id, undefined)
  assert.deepEqual(JSON.parse(created.stdout).native_mcp_group_ids, ['inventory'])
  assert.ok(existsSync(join(prior.home_directory, 'profiles', 'sdk')))
  assert.equal(existsSync(join(prior.home_directory, 'sessions')), false, '登记尚未创建原生会话')
  assert.equal(existsSync(join(fx.target, 'compose.yaml')), false)
  const project = join(fx.target, 'project-workspace')
  const originFile = join(fx.target, 'project-workspace-source.json')
  const origin = readJson(originFile)
  assert.equal(origin.agent_id, name)
  assert.equal(origin.project_path, 'project')
  assert.equal(readFileSync(join(project, 'AGENTS.md'), 'utf8'), '固定 SDK 项目\n')
  write(join(project, 'local.txt'), '保留工作副本')
  assert.equal(control.source_digest, businessSourceDigest({ workspace, presets, managed, optionalManaged: true }))
  assert.equal(control.sdk_provider_binding_revision, revision)
  assert.deepEqual(control.native_mcp_group_ids, ['inventory'])
  assert.ok(fx.commands().every(args => args[0] === 'ps'))
  const duplicate = register('--registration', JSON.stringify(binding))
  assert.match(duplicate.stderr, /已有登记/)
  assert.deepEqual(readJson(fx.database), prior)
  assert.equal(existsSync(fx.registration), false)
  return { prior, revision, project, originFile, origin }
}

test('受控 SDK 从空名登记后使用同一固定来源装配 R02，并阻止未授权终态与输出', async t => {
  const fx = fixture(t, { frozen: true, publishedGroups: true, pg: true })
  const { prior, revision, project, originFile, origin } = registerNativeSdkFixture(fx)
  const control = prior.business_control
  const operation = 'controlled-fixture-operation'
  const opaqueToken = await attachSdkControlFixture(t, fx, operation)
  write(fx.database, JSON.stringify({ ...prior, business_control: { ...control, source_digest: 'sha256:' + 'f'.repeat(64) } }))
  assert.match(fx.run([], operation).stderr, /装载资产摘要与已登记来源不一致/)
  write(fx.database, JSON.stringify({ ...prior, business_control: control }))
  const result = fx.run([], operation)
  assert.equal(result.status, 1, result.error?.message ?? result.stderr)
  const events = result.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(events.map(event => event.type), ['launching', 'sdk-control-ack', 'result'], result.stderr || JSON.stringify(events.at(-1)))
  assert.deepEqual(events[1], { type: 'sdk-control-ack', name, sdk_operation_id: operation, runtime_generation: operation,
    binding_digest: 'sha256:' + 'b'.repeat(64) })
  assert.equal(events[2].status, 'failed')
  assert.equal(events[2].final_response, '')
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-output|fixture-response/)
  const saved = readJson(fx.database)
  assert.equal(saved.sdk_registration_pending, undefined)
  assert.equal(saved.instance_id, prior.instance_id)
  assert.equal(saved.business_control.sdk_provider_binding_revision, revision)
  assert.equal(saved.business_control.runtime_generation, operation)
  assert.equal(saved.business_control.source_digest, control.source_digest)
  assert.deepEqual(saved.business_control.native_mcp_group_ids, ['inventory'])
  assert.equal(saved.web_base_path, null)
  const compose = readJson(join(fx.target, 'compose.yaml')).services.dsh
  assertNativeSdkProfile(readJson(join(fx.root, 'runtime-observation.json')).controlPatch)
  assert.deepEqual(readJson(originFile), origin)
  assert.equal(readFileSync(join(project, 'local.txt'), 'utf8'), '保留工作副本')
  for (const target of ['/opt/hep-sdk-r02', '/opt/harness-sdk-control/control.sock', '/opt/harness-sdk-control/capability', '/opt/harness-sdk/control.patch.json']) {
    assert.equal(compose.volumes.find(volume => volume.target === target)?.read_only, true)
  }
  assert.equal(Object.hasOwn(compose, 'ports'), false)
  assert.equal(compose.volumes.some(volume => volume.target === '/opt/harness-native-mcp'), false)
  assert.ok(!JSON.stringify(compose).includes(opaqueToken))
})

test('H07 登记 RPC 用预览锁定固定 Harness 发布组，拒绝调用者另选', t => {
  const fx = fixture(t, { frozen: true, publishedGroups: true, pg: true })
  const script = `import assert from 'node:assert/strict';
import { sdkEnrollmentHandler } from ${JSON.stringify(new URL('../../../host/hep-instances/src/sdk-enrollment.ts', import.meta.url).href)};
const [root, name, source] = process.argv.slice(1);
const signal = new AbortController().signal;
const enroll = sdkEnrollmentHandler(root, () => ({ prepareSdkMachineBinding: () => 'sha256:' + '9'.repeat(64) }));
const request = { name, source, subject_id: 'fixture-machine', provider_bindings: {
  authentication: 'fixture-auth', identityTrust: 'fixture-trust', accessAuthorization: 'fixture-policy',
} };
await assert.rejects(enroll('preview', { ...request, native_mcp_group_ids: ['elsewhere'] }, signal), /登记参数无效/);
const preview = await enroll('preview', request, signal);
assert.deepEqual(preview.native_mcp_group_ids, ['inventory']);
await assert.rejects(enroll('register', { ...request, preview_token: 'a'.repeat(64) }, signal), /重新预览/);
const saved = await enroll('register', { ...request, preview_token: preview.preview_token }, signal);
assert.deepEqual(saved.native_mcp_group_ids, ['inventory']);
`;
  const result = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script,
    fx.data, name, fx.selectedSource], { cwd: fx.root, env: fx.env, encoding: 'utf8', timeout: 20_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readJson(fx.database).business_control.native_mcp_group_ids, ['inventory'])
  assert.equal(existsSync(fx.registration), false)
})

test('SDK 公开入口在无效 Profile、输入、已有取消时先拒绝，未读取 Docker', t => {
  const web = fixture(t, { sdk: false })
  const webResult = web.run()
  assert.equal(webResult.status, 1)
  assert.match(webResult.stderr, /profile: sdk/)
  assert.deepEqual(web.commands(), [])
  const sdk = fixture(t)
  write(sdk.input, '{"input":"neutral fixture","session_id":17}\n')
  const invalid = sdk.run()
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /session_id/u)
  assert.deepEqual(sdk.commands(), [])
  write(sdk.marker, '')
  const cancelled = sdk.run()
  assert.equal(JSON.parse(cancelled.stdout).status, 'stopped')
  assert.deepEqual(sdk.commands(), [])
  assert.equal(existsSync(sdk.target), false)
})

test('SDK 准备取消保留原实例，缺 HOME 和 Docker 同名归属也会拒绝', t => {
  const fx = fixture(t)
  const first = fx.run([], 'old-completed')
  assert.equal(first.status, 0, first.stderr)
  const home = join(fx.target, 'dsh-home')
  const bytes = readFileSync(fx.registration, 'utf8')
  const callsBefore = fx.commands()
  const foreignHome = join(fx.root, 'foreign-home')
  renameSync(home, foreignHome)
  const missingHome = fx.run()
  assert.equal(missingHome.status, 1)
  assert.match(missingHome.stderr, /HOME/)
  assert.deepEqual(fx.commands(), callsBefore)
  symlinkSync(foreignHome, home)
  assert.match(fx.run().stderr, /HOME/)
  assert.deepEqual(fx.commands(), callsBefore)
  unlinkSync(home)
  renameSync(foreignHome, home)
  write(join(fx.root, 'cancel-image'), '')
  const cancelled = fx.run()
  assert.equal(cancelled.status, 1)
  assert.equal(JSON.parse(cancelled.stdout).status, 'stopped')
  assert.equal(readFileSync(fx.registration, 'utf8'), bytes)
  assert.equal(fx.commands().slice(callsBefore.length).some(args => args[0] === 'compose'), false)
  const unowned = fixture(t)
  const unownedFile = join(unowned.target, 'project-workspace', 'local.txt')
  write(unownedFile, '保留无归属文件')
  assert.match(unowned.run().stderr, /保留的业务工作副本缺少来源回执/)
  assert.equal(readFileSync(unownedFile, 'utf8'), '保留无归属文件')
  assert.equal(existsSync(join(unowned.target, 'project-workspace-source.json')), false)
  const foreign = fixture(t)
  write(join(foreign.root, 'foreign-name'), '')
  assert.match(foreign.run().stderr, /Docker 中已存在同名/u)
  assert.equal(existsSync(foreign.registration), false)
})

test('H09 包的管理 Worker 通过默认 SDK Node 入口运行并记录终态', t => {
  const fx = fixture(t, { pg: true })
  const worker = fileURLToPath(new URL('./worker.js', import.meta.resolve('@harness-engineering-platform/hep-sdk/operations')))
  const operation = sdkOperationPath(fx.data, 'fixture-worker-operation')
  const scratch = allocateCommandScratch(fx.root, fx.data)
  write(join(scratch.path, 'worker.json'), JSON.stringify({ root: fx.data, program: fx.program, model_policy: false, secret_env_keys: [] }))
  write(join(scratch.path, 'input.json'), '{"input":"neutral fixture"}')
  write(join(operation, 'operation.json'), JSON.stringify({ id: 'fixture-worker-operation', source, instance_id: name,
    workspace_id: 'workspace-fixture-sdk', status: 'starting', events: [], temporary: basename(scratch.path) }))
  const result = spawnSync(process.execPath, [worker, operation, scratch.path], { cwd: fx.data, env: fx.env, encoding: 'utf8', timeout: 20_000 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  const receipt = readJson(join(operation, 'operation.json'))
  assert.equal(receipt.status, 'completed', JSON.stringify(receipt))
  assert.equal(receipt.final_response, 'fixture-response')
  assert.equal(readJson(fx.database).sdk_operation_id, 'fixture-worker-operation')
  assert.equal(existsSync(join(scratch.path, 'input.json')), false)
  assert.equal(existsSync(join(operation, 'worker.json')), false)
})
