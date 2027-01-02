import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { dockerCommands, installInstanceIoFixture } from './fixtures/managed-instance.mts'

const program = resolve(import.meta.dirname, '../../../..')
const cli = join(program, 'apps/cli/hep')
const name = 'delete-test'
const workspace = 'workspace-delete-test'
const image = 'sha256:' + 'a'.repeat(64)
const id = '1'.repeat(32)
const networkId = 'c'.repeat(64)
const project = `hep-${workspace}-${name}`
const volume = project + '-fallback-' + image.slice(7)
const data = path => JSON.parse(readFileSync(path, 'utf8'))

function writeDockerFixture({ binary, state, dir, form, log }) {
  writeFileSync(join(binary, 'docker'), `#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
const state = ${JSON.stringify(state)}, dir = ${JSON.stringify(dir)}, gateway = ${JSON.stringify(form)}
const args = process.argv.slice(2), db = JSON.parse(readFileSync(state,'utf8'));
const project = ${JSON.stringify(project)}, workspace = ${JSON.stringify(workspace)}, name = ${JSON.stringify(name)}, vol = ${JSON.stringify(volume)}, net = ${JSON.stringify(networkId)};
const labels = {'com.docker.compose.project':project,'io.hep.workspace':workspace,'io.hep.instance':name}
const out = value => console.log(JSON.stringify(value))
const save = () => writeFileSync(state, JSON.stringify(db));
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n')
if (args[0] === 'ps') {
  if (db.queryLost) process.exit(39);
  if (args.some(value=>value.startsWith('volume='))) { if (db.fallback === 'busy') console.log('held'); }
  else if (db.container) out({ID:'b'.repeat(64),Name:'fixture-container',State:db.container,Status:db.container==='exited'?'Exited (9)':'Up',Service:'dsh',
    ConfigFiles:db.foreign ? '/invalid/other/compose.yaml':dir+'/compose.yaml',WorkingDir:dir})
} else if (args[0] === 'compose') {
  if (args.includes('down')) {
    if (db.failDown) { console.error('fixture down failure'); process.exit(17) }
    if (db.gatewayFailure) { renameSync(gateway,gateway+'.saved'); mkdirSync(gateway); }
    db.container = db.partialDown ? 'exited' : null
    if (db.queryLostAfterDown) db.queryLost = true;
    if (db.namelessAfterDown) db.namedHome = false;
  } else if (args.includes('rm')) db.container=null;
  else process.exit(92)
  save()
} else if (args[0] === 'network') {
  if (args[1] === 'ls') { if (db.network) console.log(net); }
  else if (args[1] === 'inspect') {
    if (db.network === 'slow') await new Promise(resolve => setTimeout(resolve, 20_000));
    out({Id:net,Labels:db.network==='foreign'?{...labels,'io.hep.workspace':'other'}:labels, Containers:db.network==='attached'?{other:{}}:{}});
  }
  else if (args[1] === 'rm' && args[2] === net) { db.network=null; save() }
  else process.exit(93)
} else if (args[0] === 'volume') {
  if (args[1] === 'ls') {
    if (args.some(value=>value.startsWith('name='))) { if (db.fallback) console.log(vol); }
    else if (db.namedHome) console.log('dsh-home-owned-by-compose')
  } else if (args[1] === 'inspect') out({Name:vol,Driver:'local',Scope:'local',Options:db.fallback==='bind'?{device:'/not-a-local-cache'}:{},
    Labels:{...labels,'com.docker.compose.volume':db.fallback==='wrong-key'?'other-fallback':project+'-fallback', ...(db.fallback==='foreign'?{'io.hep.workspace':'other'}:{})}})
  else if (args[1] === 'rm' && args[2] === vol) { db.fallback=null; save() }
  else process.exit(94)
} else process.exit(95);
`, { mode: 0o755 })
}

function writeRegistryFixture(authority, packageName, key, source) {
  const root = join(authority, 'packages/host', packageName)
  const target = './contracts/' + key + '.ts'
  mkdirSync(join(root, 'contracts'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', exports: { ['./' + key]: target } }))
  writeFileSync(join(root, target), source)
}

function installDeleteDatabaseFixture({ authority, pgPath, pgOperations, manifest, projectionFailure }) {
  const credentials = join(authority, '.hep/state/config/database-url')
  writeFileSync(credentials, 'postgres://fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  writeFileSync(join(authority, '.hep/state/config/hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${credentials}\n`)
  writeFileSync(pgPath, JSON.stringify(manifest))
  writeRegistryFixture(authority, 'hep-persistence-postgres', 'instance-database', `
import { existsSync, readFileSync } from 'node:fs'
const row = ${JSON.stringify(pgPath)}
export async function listInstances() { return existsSync(row) ? [{ payload: JSON.parse(readFileSync(row, 'utf8')) }] : [] }
`)
  writeRegistryFixture(authority, 'hep-instances', 'postgres-registry', `
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
const row = ${JSON.stringify(pgPath)}
const events = ${JSON.stringify(pgOperations)}
export function createPostgresRegistry(programRoot) {
  assert.equal(resolve(programRoot), ${JSON.stringify(authority)})
  return {
    async confirmInstanceLifecycle() {},
    async deleteInstanceRegistration(dataRoot, urlFile, name, { alreadyCommitted } = {}) {
      if (alreadyCommitted) {
        if (existsSync(row)) throw new Error('同名实例已重新登记，保留待删除回执')
        appendFileSync(events, 'projected\\n')
        return { deleted: false }
      }
      rmSync(row)
      appendFileSync(events, 'committed\\n')
      if (${projectionFailure}) throw new Error('实例登记事务已提交，网关路由投影仍不可用，请核对实例登记后重新生成投影')
      return { deleted: true }
    },
  }
}
`)
}

function fixture(t, { home = 'bind', business = false, pg = false, projectionFailure = false, docker = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-delete-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataRoot = join(root, 'data'), authority = join(root, 'program'), binary = join(root, 'bin')
  const dir = join(dataRoot, '.hep/state/instances', name), config = join(dataRoot, 'config')
  const manifestPath = join(dir, 'instance.json'), state = join(root, 'docker.json'), form = join(config, 'business-access.json')
  const log = join(root, 'commands.jsonl'), pending = join(dataRoot, '.hep/state/instances/.deleting-' + name + '.json')
  mkdirSync(dir, { recursive: true })
  mkdirSync(config)
  writeFileSync(join(config, 'deployment.yaml'), 'runtimeEnvironment: []\n')
  mkdirSync(binary)
  installInstanceIoFixture(authority, pg)
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace, legacyRoots: [] }))
  const manifest = { name, instance_id: id, source_id: 'business:delete-fixture', agent_id: 'delete-fixture', mode: 'verification',
    port: 31884, asset_root: dataRoot, workspace_id: workspace, project, image_id: image, profile: 'web',
    ...(home === 'bind' ? { home_directory: join(dir, 'dsh-home'), project_workspace_host: join(dir, 'project-workspace') } : {}),
    ...(business ? { web_base_path: `/agents/delete-fixture/instances/${name}/`, business_control: {
      access_mode: 'anonymous', identity_mode: 'development', source_digest: 'sha256:' + 'd'.repeat(64),
      runtime_generation: 'delete-fixture-generation', origin: 'http://127.0.0.1:31884',
    } } : {}),
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(join(dir, 'compose.yaml'), '{}\n')
  if (home === 'bind') {
    for (const path of ['dsh-home/sessions', 'project-workspace', 'sdk-runtime']) mkdirSync(join(dir, path), { recursive: true })
    writeFileSync(join(dir, 'dsh-home/sessions/keep.json'), '原生会话\n')
    writeFileSync(join(dir, 'project-workspace/keep.txt'), '持久任务文件\n')
    writeFileSync(join(dir, 'asset-file-cache.json'), '{}\n')
    writeFileSync(join(dir, 'runtime-environment.secret.json'), '{}', { mode: 0o600 })
    writeFileSync(join(dir, 'sdk-runtime/runtime-environment.secret.json'), '{}', { mode: 0o600 })
  }
  if (business) writeFileSync(form, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: {
    host: '127.0.0.1', port: 31991, publicOrigin: 'http://127.0.0.1:31991', sharedSecretFile: '.hep/state/credentials/business-shared.key',
    instances: [{ instanceId: name, agentId: manifest.agent_id, sourceId: manifest.source_id, sourceDigest: manifest.business_control.source_digest,
      accessMode: 'anonymous', identityMode: 'development' }],
  } }))
  const pgPath = join(root, 'pg-row.json'), pgOperations = join(root, 'pg-operations.log')
  if (pg) installDeleteDatabaseFixture({ authority, pgPath, pgOperations, manifest, projectionFailure })
  writeFileSync(state, JSON.stringify({ container: 'running', network: 'empty', fallback: 'owned', namedHome: true, ...docker }))
  writeDockerFixture({ binary, state, dir, form, log })
  const env = { ...process.env, PATH: binary + ':' + process.env.PATH, HARNESS_PLATFORM_SERVICE_ROOT: authority, HARNESS_ASSET_ROOT: dataRoot,
    HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python') }
  delete env.HARNESS_INSTANCE_STATE_ROOT
  function command(operation, ...options) {
    const result = spawnSync(cli, ['instance', '--repo', dataRoot, operation, name, ...options], { env, encoding: 'utf8', timeout: 35_000 })
    if (result.error) throw result.error
    return { ...result, value: result.stdout.trim() ? JSON.parse(result.stdout) : undefined }
  }
  return { dir, authority, call: (...options) => command('delete', ...options), command, manifestPath, form, pgPath, pgOperations, pending, docker: state,
    commands: () => dockerCommands(log) }
}

test('公开 TypeScript delete 卸载实例资源并保留 HOME、任务目录、缓存与非评测镜像卷', t => {
  const f = fixture(t, { docker: { partialDown: true } })
  const generated = join(f.dir, 'profile-seed')
  mkdirSync(generated)
  writeFileSync(join(generated, 'web-profile.seed.patch.yml'), '[]\n')
  const fixturePatch = join(f.dir, 'mcp.fixture.patch.yml')
  writeFileSync(fixturePatch, '[]\n')
  const result = f.call('--expected-instance-id', id)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.value.removed_networks, [networkId])
  assert.equal(result.value.deleted, true)
  assert.equal(result.value.home_preserved, true)
  assert.equal(result.value.stop.containers[0].state, 'exited')
  assert.equal(result.value.stop.containers[0].exit_code, 9)
  assert.ok(f.commands().some(args => args.includes('down') && args.includes('--remove-orphans')))
  assert.ok(f.commands().some(args => args[0] === 'compose' && args.slice(-3).join(' ') === 'rm -f -s'))
  assert.ok(!f.commands().some(([kind, operation]) => kind === 'volume' && operation === 'rm'))
  assert.equal(data(f.docker).fallback, 'owned')
  assert.equal(readFileSync(join(f.dir, 'dsh-home/sessions/keep.json'), 'utf8'), '原生会话\n')
  assert.equal(readFileSync(join(f.dir, 'project-workspace/keep.txt'), 'utf8'), '持久任务文件\n')
  assert.ok(existsSync(join(f.dir, 'asset-file-cache.json')))
  for (const path of [f.pending, f.manifestPath, join(f.dir, 'compose.yaml'), join(f.dir, 'runtime-environment.secret.json'),
    join(f.dir, 'sdk-runtime/runtime-environment.secret.json'), generated, fixturePatch]) assert.ok(!existsSync(path), path)
})

test('公开 CLI 删除未登记实例时指向现行启动命令且不调用 Docker', t => {
  const f = fixture(t)
  rmSync(f.manifestPath)
  const result = f.call()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /未找到实例 delete-test 的登记.*hep instance up/)
  assert.equal(result.stdout, '')
  assert.deepEqual(f.commands(), [])
})

test('已停止项目清理按初始身份和 Docker 归属拒绝，SDK 锁在执行期间阻断删除', t => {
  const f = fixture(t, { docker: { foreign: true } })
  const stale = f.call('--expected-instance-id', '2'.repeat(32))
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /实例已变化/)
  assert.deepEqual(f.commands(), [])
  const missingEvalIdentity = f.call('--evaluation-cleanup')
  assert.equal(missingEvalIdentity.status, 1)
  assert.match(missingEvalIdentity.stderr, /评测删除缺少匹配的实例身份/)
  assert.deepEqual(f.commands(), [])
  const sdk = join(f.dir, 'sdk.lock')
  writeFileSync(sdk, '', { mode: 0o600 })
  const fd = openSync(sdk, 'r')
  try {
    assert.equal(tryConfigLock(fd), true)
    const busy = f.call('--expected-instance-id', id)
    assert.equal(busy.status, 1)
    assert.match(busy.stderr, /SDK 实例仍有执行/)
    assert.deepEqual(f.commands(), [])
  } finally { closeSync(fd) }
  const foreign = f.call('--expected-instance-id', id)
  assert.equal(foreign.status, 1)
  assert.match(foreign.stderr, /不属于当前实例登记/)
  assert.ok(!existsSync(f.pending))
  assert.ok(existsSync(f.manifestPath))
  assert.ok(f.commands().every(args => args[0] === 'ps'))
})

test('首次登记的受控 SDK 沿同一生命周期停用和删除，无需 Compose 或网关', t => {
  const f = fixture(t, { home: 'named', docker: { container: null, network: null, namedHome: false } })
  const home = join(f.dir, 'dsh-home')
  writeFileSync(f.manifestPath, JSON.stringify({ ...data(f.manifestPath), profile: 'sdk', status: 'stopped',
    home_directory: home, sdk_registration_pending: true, port: null,
    business_control: { access_mode: 'authenticated', identity_mode: 'published', sdk_machine_subject_id: 'fixture-machine' } }))
  rmSync(join(f.dir, 'compose.yaml'))
  const stopped = f.command('stop')
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.equal(stopped.value.stopped, true)
  assert.equal(stopped.value.home_preserved, false)
  const deleted = f.call('--expected-instance-id', id)
  assert.equal(deleted.status, 0, deleted.stderr)
  assert.equal(deleted.value.registration_deleted, true)
  for (const path of [home, f.form, f.pending, f.manifestPath]) assert.equal(existsSync(path), false, path)
  assert.ok(f.commands().every(args => args[0] !== 'compose'))
})

test('Docker 失败保存私有待删除记录，同身份重试成功并保留命名 HOME 卷', t => {
  const f = fixture(t, { home: 'named', docker: { failDown: true } })
  const failure = f.call('--expected-instance-id', id)
  assert.equal(failure.status, 1)
  assert.match(failure.stderr, /docker compose down.*17/)
  assert.ok(existsSync(f.manifestPath))
  assert.equal(statSync(f.pending).mode & 0o777, 0o600)
  const pending = data(f.pending)
  assert.equal(pending.instance_id, id)
  const current = readFileSync(f.manifestPath, 'utf8'), calls = f.commands()
  writeFileSync(f.manifestPath, JSON.stringify({ ...JSON.parse(current), instance_id: '2'.repeat(32) }))
  assert.match(f.call('--expected-instance-id', id).stderr, /实例已变化/)
  assert.deepEqual(f.commands(), calls)
  writeFileSync(f.manifestPath, current)
  const docker = data(f.docker); docker.failDown = false
  writeFileSync(f.docker, JSON.stringify(docker))
  const retry = f.call('--expected-instance-id', id)
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(retry.value.home_volume, 'dsh-home-owned-by-compose')
  assert.equal(retry.value.home_preserved, true)
  assert.equal(existsSync(f.dir), false)
  assert.equal(existsSync(f.pending), false)
})

test('查询超时、重建状态未知及 HOME 丢失均留待删除登记，拒绝报告成功', async t => {
  const cases = [
    { name: '网络查询真的超时', docker: { container: null, network: 'slow' }, error: /等待 10 秒超时/ },
    { name: '停止后容器状态未知', docker: { queryLostAfterDown: true }, error: /"stopped":"unknown"/ },
    { name: '停止后命名 HOME 记录消失', docker: { namelessAfterDown: true }, error: /删除后 HOME 卷未保留/ },
  ]
  for (const { name, docker, error } of cases) await t.test(name, t => {
    const f = fixture(t, { home: 'named', docker })
    const result = f.call('--expected-instance-id', id)
    assert.equal(result.status, 1)
    assert.match(result.stderr, error)
    assert.ok(existsSync(f.manifestPath))
    assert.ok(existsSync(f.pending))
    assert.ok(!f.commands().some(args => args[0] === 'volume' && args[1] === 'rm'))
  })
})

test('评测清理只回收原实例已核验的镜像派生卷和无附着的归属网络', async t => {
  for (const state of ['owned', 'foreign', 'busy', 'bind', 'wrong-key', null]) await t.test(String(state), t => {
    const f = fixture(t, { docker: { container: null, network: null, fallback: state } })
    const result = f.call('--evaluation-cleanup', '--expected-instance-id', id)
    if (state === 'owned' || state === null) {
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.value.removed_fallback_volume, state === 'owned' ? volume : null)
    } else {
      assert.equal(result.status, 1)
      assert.match(result.stderr, /镜像派生卷/)
      assert.ok(existsSync(f.manifestPath))
      assert.ok(existsSync(f.pending))
    }
    const removes = f.commands().filter(([kind, operation]) => kind === 'volume' && operation === 'rm')
    assert.deepEqual(removes, state === 'owned' ? [['volume', 'rm', volume]] : [])
  })
})

test('未核对的遗留网络或挂载路径不会导致擦除登记或 HOME', async t => {
  for (const network of ['foreign', 'attached']) await t.test(network, t => {
    const f = fixture(t, { docker: { container: null, network } })
    const result = f.call()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Docker 网络归属或连接状态/)
    assert.ok(!f.commands().some(([kind, operation]) => kind === 'network' && operation === 'rm'))
    assert.ok(existsSync(f.manifestPath))
  })
  await t.test('链接 HOME', t => {
    const f = fixture(t)
    renameSync(join(f.dir, 'dsh-home'), join(f.dir, 'saved-home'))
    symlinkSync(join(f.dir, 'saved-home'), join(f.dir, 'dsh-home'))
    const result = f.call()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /home_directory 超出实例目录或归属无法确认/)
    assert.deepEqual(f.commands(), [])
  })
})

test('PG 权威删除不查询或改写残留的文件登记', t => {
  const f = fixture(t, { pg: true, docker: { container: null, network: null } })
  writeFileSync(f.manifestPath, '{旧文件不可读')
  const result = f.call('--expected-instance-id', id)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!existsSync(f.pgPath))
  assert.equal(readFileSync(f.manifestPath, 'utf8'), '{旧文件不可读')
  assert.ok(!existsSync(f.pending))
})

test('PG 受控实例提交后路由投影失败可重试，只恢复投影并保留 HOME', t => {
  const f = fixture(t, { pg: true, business: true, projectionFailure: true, docker: { network: null } })
  const oldFile = '{旧文件不可读'
  writeFileSync(f.manifestPath, oldFile)
  const failed = f.call('--expected-instance-id', id)
  assert.equal(failed.status, 1, failed.stderr)
  assert.match(failed.stderr, /实例登记事务已提交，网关路由投影仍不可用/)
  assert.ok(!existsSync(f.pgPath) && existsSync(f.pending))
  assert.equal(readFileSync(f.pgOperations, 'utf8'), 'committed\n')
  const before = f.commands().length
  writeFileSync(f.docker, JSON.stringify({ ...data(f.docker), container: 'running' }))
  const replaced = f.call('--expected-instance-id', id)
  assert.equal(replaced.status, 1)
  assert.match(replaced.stderr, /无法核对已提交删除的容器状态/)
  assert.ok(existsSync(f.pending))
  assert.equal(readFileSync(f.pgOperations, 'utf8'), 'committed\n')
  writeFileSync(f.docker, JSON.stringify({ ...data(f.docker), container: null }))
  const registry = join(f.authority, 'packages/host/hep-instances/package.json')
  const declaredRegistry = readFileSync(registry)
  writeFileSync(registry, '{}')
  writeFileSync(join(f.authority, 'packages/tooling/hep-deploy/platform-support/store/instances.mts'), `throw new Error('旧实例登记不应执行恢复')\n`)
  const unsupported = f.call('--expected-instance-id', id)
  assert.equal(unsupported.status, 1)
  assert.match(unsupported.stderr, /实例登记公开入口未声明.*postgres-registry/)
  assert.ok(existsSync(f.pending))
  assert.equal(readFileSync(f.pgOperations, 'utf8'), 'committed\n')
  writeFileSync(registry, declaredRegistry)
  const retried = f.call('--expected-instance-id', id)
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(retried.value.recovered, true)
  assert.equal(retried.value.deleted, true)
  assert.equal(retried.value.home_preserved, true)
  assert.deepEqual(f.commands().slice(before).map(([kind]) => kind), ['ps', 'ps', 'ps'])
  assert.equal(readFileSync(f.pgOperations, 'utf8'), 'committed\nprojected\n')
  assert.equal(readFileSync(f.manifestPath, 'utf8'), oldFile)
  assert.ok(!existsSync(f.pending))
})

test('网关提交失败仍带原身份重新登记，成功重试后只删除对应路由', t => {
  const f = fixture(t, { business: true, docker: { gatewayFailure: true } })
  const original = readFileSync(f.manifestPath, 'utf8')
  const failed = f.call('--expected-instance-id', id)
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /HOME 与实例登记已保留.*重试删除/)
  assert.equal(readFileSync(f.manifestPath, 'utf8'), original)
  assert.ok(existsSync(f.pending))
  rmSync(f.form, { force: true, recursive: true })
  renameSync(f.form + '.saved', f.form)
  const retry = f.call('--expected-instance-id', id)
  assert.equal(retry.status, 0, retry.stderr)
  assert.deepEqual(data(f.form).gateway.instances, [])
  assert.ok(!existsSync(f.manifestPath) && !existsSync(f.pending))
  assert.ok(existsSync(join(f.dir, 'dsh-home/sessions/keep.json')))
})
