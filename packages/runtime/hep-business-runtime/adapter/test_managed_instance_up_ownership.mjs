import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { publicFixture } from './fixtures/managed-public-up.mjs'
import { nativeStandalonePaths } from './standalone/source.mts'

const workspace = 'workspace-confirmation-fixture'
const selected = { provider: 'deepseek-official', model: 'deepseek-flash' }
const hash = value => createHash('sha256').update(value).digest('hex')
const parsed = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout) }
const composeOperations = f => f.dockerCalls().filter(([command]) => command === 'compose').map(args => args.at(-1) === '--quiet' ? 'config'
  : ['up', 'down'].find(operation => args.includes(operation)))

function save(f, changes = {}, name = f.id) {
  const file = join(dirname(dirname(f.instance)), name, 'instance.json')
  f.json(file, { name, workspace_id: workspace, asset_root: f.data, profile: 'web', schema_version: '1.2',
    project: `hep-${workspace}-${name}`, source_id: `business:${f.id}`, mode: 'verification', status: 'stopped',
    port: 31890, model_policy: { source: 'business-config', default: selected }, ...changes })
  return file
}

function defaults(f, selection = selected) {
  const path = join(f.data, 'config/business-model-default.json')
  f.json(path, { schema_version: '1.2', default: selection })
  return path
}

function modelProjection(f, selection = selected) {
  const current = defaults(f), path = join(f.root, 'model-policy.json')
  f.json(path, { agent_id: f.id, manifest_sha256: hash(readFileSync(join(f.agent, 'harness.yaml'))),
    business_model_revision: hash(readFileSync(current)), allowed: selection ? [selection] : [], default: selection,
    patch: selection ? [{ id: 'agent-default-model', config: selection }] : [] })
  return path
}

function refuse(result, reason) {
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, reason)
}

function callPreparation(f, options) {
  const prepare = new URL('./managed-launch-prepare.mts', import.meta.url).href
  const authority = new URL('./business.ts', import.meta.url).href
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs'
    import { prepareManagedInstanceLaunch } from ${JSON.stringify(prepare)}
    import { bindBusinessCommandAuthority } from ${JSON.stringify(authority)}
    const [program, data, name] = process.argv.slice(1)
    try {
      const options = JSON.parse(readFileSync(0, 'utf8'))
      bindBusinessCommandAuthority()
      const { contract } = await prepareManagedInstanceLaunch(program, data, { source: 'business:' + name,
        mode: 'verification', name, port: 31890, ...options })
      console.log(JSON.stringify(contract.business_control ?? {}))
    } catch (error) { console.error(error.message); process.exitCode = 1 }
  `, f.program, f.data, f.id], { input: JSON.stringify(options), cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15_000 })
}

async function bind(t, port = 0) {
  const server = createServer()
  server.listen({ host: '127.0.0.1', port, exclusive: true })
  await once(server, 'listening')
  t.after(() => { if (server.listening) server.close() })
  return server
}

async function available(t) {
  const server = await bind(t), { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

function useOnlyPort(f, port) {
  f.env.HARNESS_PLATFORM_SERVICE_ROOT = f.data
  f.file(join(f.data, '.hep/state/config/hep-platform.env'), `HEP_INSTANCE_PORT_RANGE=${port}-${port}\n`)
  defaults(f)
}

test('真实 up 自动命名和选端口，登记已有名称后沿用原端口与统一直连设置', async t => {
  const f = publicFixture(t), port = await available(t)
  useOnlyPort(f, port)
  const before = parsed(f.callBare('--dry-run'))
  const name = `${f.id}-eval`
  assert.equal(before.name, name)
  assert.equal(before.container_name, `hep-${workspace}-${name}-dsh`)
  assert.equal(before.port, port)
  assert.equal(before.listen_host, '0.0.0.0')
  assert.ok(before.lan_access && before.unsafe_no_auth && before.skip_testing_notice)
  assert.equal(existsSync(before.state_dir), false)
  const record = save(f, { port, lan_access: false, unsafe_no_auth: false, skip_testing_notice: false }, name)
  const original = readFileSync(record), reserved = await bind(t, port)
  assert.equal(reserved.listening, true)
  for (const extra of [[], ['--replace']]) {
    const after = parsed(f.callBare('--dry-run', ...extra))
    assert.equal(after.port, before.port)
    assert.ok(after.lan_access && after.unsafe_no_auth && after.skip_testing_notice)
  }
  assert.deepEqual(readFileSync(record), original)
  assert.deepEqual(composeOperations(f), [])
})

test('up 拒绝非法名称及残留的删除、提供方改绑、无登记状态', t => {
  const f = publicFixture(t), directory = dirname(f.instance), marker = join(dirname(directory), `.deleting-${f.id}.json`)
  refuse(f.call('--name', 'Bad_Name', '--dry-run'), /小写 kebab-case/)
  assert.equal(existsSync(directory), false)
  f.file(join(directory, 'profile-compat/placeholder'), '')
  assert.deepEqual(parsed(callPreparation(f, { dry_run: true })), {})
  assert.equal(existsSync(f.instance), false)
  f.json(marker, {})
  refuse(f.call('--dry-run'), /有未完成的删除/)
  rmSync(marker)
  const rebind = join(directory, 'provider-rebind.json')
  f.json(rebind, { status: 'recovery_required' })
  refuse(f.call('--dry-run'), /有未完成的提供方绑定/)
  rmSync(rebind)
  f.file(join(directory, 'unowned'), '保持原样')
  refuse(f.call('--dry-run'), /缺少 instance.json/)
  assert.equal(readFileSync(join(directory, 'unowned'), 'utf8'), '保持原样')
  assert.deepEqual(f.dockerCalls(), [])
})

test('旧的无默认模型或平台授权登记不能直接重启，显式授权通过且不改实例', t => {
  const f = publicFixture(t)
  f.env.HARNESS_PLATFORM_SERVICE_ROOT = f.data
  defaults(f)
  save(f, { model_policy: null })
  refuse(f.call('--replace', '--dry-run'), /未登记默认模型/)
  refuse(f.call('--replace', '--dry-run', '--model-policy', modelProjection(f, null)), /必须包含显式选择/)
  const picked = modelProjection(f)
  assert.deepEqual(parsed(f.call('--replace', '--dry-run', '--model-policy', picked)).model_policy.default, selected)
  save(f, { model_policy: { source: 'platform', default: selected } })
  const original = readFileSync(f.instance)
  refuse(f.call('--replace', '--dry-run'), /请从平台实例管理启动/)
  assert.deepEqual(parsed(f.call('--replace', '--dry-run', '--model-policy', picked)).model_policy.default, selected)
  assert.deepEqual(readFileSync(f.instance), original)
  assert.deepEqual(composeOperations(f), [])
})

test('没有直连接线的统一默认先于自动端口观察被拒绝', t => {
  const f = publicFixture(t)
  f.env.HARNESS_PLATFORM_SERVICE_ROOT = f.data
  defaults(f, { provider: 'fixture-unconnected', model: 'explicit-model' })
  refuse(f.callBare('--dry-run'), /当前来源中没有可用的直连模型连接.*--model-policy/)
  assert.deepEqual(f.dockerCalls(), [])
  assert.equal(existsSync(f.instance), false)
})

test('同名替换不更改原端口、来源或模式，拒绝在 Docker 调用之前', t => {
  const f = publicFixture(t)
  save(f, { port: 3399 })
  refuse(f.call('--replace', '--dry-run'), /不得改端口/)
  save(f, { mode: 'independent-legacy-mode' })
  refuse(f.call('--replace', '--dry-run'), /来源\/模式不同/)
  save(f, { source_id: 'business:some-other-agent' })
  const original = readFileSync(f.instance)
  refuse(f.call('--replace', '--dry-run'), /来源\/模式不同/)
  assert.deepEqual(readFileSync(f.instance), original)
  assert.deepEqual(f.dockerCalls(), [])
})

test('停止的业务实例只接受 PostgreSQL 权威保存的三种提供方绑定，保留 HOME', t => {
  const f = publicFixture(t), { config } = f.businessLaunch()
  const source = join(f.root, 'postgres-instance.json'), trace = join(f.root, 'registry.log')
  const session = join(dirname(f.instance), 'dsh-home/session.v4.jsonl')
  f.file(session, '保留会话\n')
  defaults(f)
  f.env.HARNESS_PLATFORM_SERVICE_ROOT = f.data
  delete f.env.HEP_TEST_INSTANCE_REGISTRY
  save(f, { mode: 'wrong-file-registration' })
  const original = readFileSync(f.instance)
  f.file(join(f.data, '.hep/state/config/hep-platform.env'), '')
  f.file(join(f.data, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `
    import { appendFileSync, readFileSync } from 'node:fs'
    const [operation, program, repo, name] = process.argv.slice(2)
    appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ operation, program, repo, name }) + '\\n')
    if (operation === 'authority') console.log('{"enabled":true}')
    else if (operation === 'read' && name === ${JSON.stringify(f.id)}) process.stdout.write(readFileSync(${JSON.stringify(source)}))
    else throw new Error('fixture registration operation denied')
  `)
  f.json(join(f.data, 'config/business-access.json'), { schemaVersion: 1, enabled: true, gateway: { instances: [],
    providerRegistrations: [{ id: 'fixture-provider', kind: 'riskAssessment', endpoint: 'http://fixture.invalid/risk' }] } })
  const record = { ...JSON.parse(original), mode: 'verification', status: 'stopped', route_ready: false, home_directory: dirname(session) }
  const metadata = { runtime_generation: 'recorded-generation', access_mode: 'anonymous', identity_mode: 'development', source_digest: 'sha256:old' }
  for (const bindings of [undefined, {}, { riskAssessment: 'fixture-provider' }]) {
    f.json(source, { ...record, business_control: { ...metadata, ...(bindings === undefined ? {} : { provider_bindings: bindings }) } })
    const settings = ['--business-control', config, '--dry-run']
    const plan = parsed(f.call(...settings)).business_control
    const prepared = parsed(callPreparation(f, { business_control: config, dry_run: true }))
    assert.equal(plan.runtime_generation, metadata.runtime_generation)
    assert.equal(prepared.access_mode, 'anonymous')
    assert.equal(prepared.identity_mode, 'development')
    assert.equal(Object.hasOwn(plan, 'provider_bindings'), bindings !== undefined)
    assert.deepEqual(plan.provider_bindings, bindings)
    refuse(f.call(...settings, '--business-provider-bindings', '{}'), /不能通过启动参数覆盖/)
  }
  const calls = readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(calls.some(({ operation }) => operation === 'authority'))
  assert.ok(calls.some(({ operation }) => operation === 'read'))
  assert.ok(calls.every(({ operation, program, repo }) => ['authority', 'read'].includes(operation) && program === f.data && repo === f.data))
  assert.deepEqual(readFileSync(f.instance), original)
  assert.equal(readFileSync(session, 'utf8'), '保留会话\n')
  assert.deepEqual(composeOperations(f), [])
})

test('旧业务实例的匿名开发与发布都允许刷新来源，已认证发布锁定原来源与 HOME', t => {
  const f = publicFixture(t), { config } = f.businessLaunch()
  const home = join(dirname(f.instance), 'dsh-home'), session = join(home, 'session.v4.jsonl')
  f.file(session, '既有会话\n')
  save(f, { home_directory: home, business_control: { runtime_generation: 'initial-generation', source_digest: 'sha256:old' } })
  const access = join(f.data, 'config/business-access.json')
  const register = (identityMode, accessMode) => f.json(access, { schemaVersion: 1, enabled: true,
    gateway: { instances: [{ agentId: f.id, instanceId: f.id, identityMode, accessMode }] } })
  const before = readFileSync(f.instance), args = ['--business-control', config, '--dry-run']
  for (const stage of ['development', 'published']) {
    register(stage, 'anonymous')
    const plan = parsed(f.call(...args)).business_control
    const prepared = parsed(callPreparation(f, { business_control: config, dry_run: true }))
    assert.equal(prepared.identity_mode, stage)
    assert.equal(prepared.access_mode, 'anonymous')
    assert.equal(plan.source_digest, prepared.source_digest)
    assert.match(plan.source_digest, /^sha256:[a-f0-9]{64}$/)
    assert.notEqual(plan.source_digest, 'sha256:old')
  }
  register('published', 'authenticated')
  refuse(f.call(...args), /来源资产与实例固定摘要不一致/)
  assert.deepEqual(readFileSync(f.instance), before)
  assert.equal(readFileSync(session, 'utf8'), '既有会话\n')
  assert.deepEqual(composeOperations(f), [])
})

test('未登记旧业务要求显式模式，非目录 HOME 或含正文的旧 HOME 保持不动', t => {
  const f = publicFixture(t), { config } = f.businessLaunch(), home = join(dirname(f.instance), 'dsh-home')
  save(f, { home_directory: home, business_control: { runtime_generation: 'initial-generation' } })
  const before = readFileSync(f.instance), options = { business_control: config, dry_run: true }
  const recovery = { ...options, business_access_mode: 'anonymous', business_identity_mode: 'development' }
  refuse(callPreparation(f, options), /未登记实例缺少原创建模式/)
  f.file(home, '保留的旧文件')
  refuse(callPreparation(f, recovery), /保留 HOME/)
  assert.equal(readFileSync(home, 'utf8'), '保留的旧文件')
  rmSync(home)
  symlinkSync(f.root, home, 'dir')
  refuse(callPreparation(f, recovery), /保留 HOME/)
  rmSync(home)
  mkdirSync(join(home, 'profiles/web'), { recursive: true })
  assert.equal(parsed(callPreparation(f, recovery)).runtime_generation, 'initial-generation')
  const session = join(home, 'profiles/web/session.jsonl')
  f.file(session, '保留的旧会话')
  refuse(callPreparation(f, recovery), /保留 HOME/)
  assert.equal(readFileSync(session, 'utf8'), '保留的旧会话')
  assert.deepEqual(readFileSync(f.instance), before)
  assert.deepEqual(f.dockerCalls(), [])
})

for (const staged of [false, true]) {
  test(`公开归因重启保留${staged ? '暂存' : '正式'} Run 的登记挂载，拒绝公网和符号链接`, t => {
    const f = publicFixture(t), run = 'run-00000000-0000-4000-8000-000000000000'
    const workspacePath = join(f.data, staged ? '.hep/state/evaluation-staging' : 'evolution/runs', run)
    const old = join(f.root, 'old-data-root')
    mkdirSync(workspacePath, { recursive: true })
    symlinkSync(f.data, old, 'dir')
    f.json(join(f.data, 'workspace.json'), { schemaVersion: 1, id: workspace, legacyRoots: [old] })
    for (const address of [workspacePath, join(old, relative(f.data, workspacePath))]) {
      save(f, { mounts: { analysis_workspace: address } })
      const before = readFileSync(f.instance)
      const flags = ['--replace', '--dry-run', '--analysis-workspace', address]
      const ready = parsed(f.call(...flags))
      assert.equal(ready.model_policy.source, 'analysis-runtime')
      assert.equal(ready.listen_host, '127.0.0.1')
      assert.equal(ready.lan_access || ready.unsafe_no_auth || ready.skip_testing_notice, false)
      for (const option of ['--lan-access', '--unsafe-no-auth']) refuse(f.call(...flags, option), /归因实例/)
      assert.deepEqual(readFileSync(f.instance), before)
    }
    symlinkSync('missing', join(workspacePath, 'invalid-link'))
    refuse(f.call('--replace', '--dry-run', '--analysis-workspace', workspacePath), /不得包含符号链接/)
    assert.deepEqual(composeOperations(f), [])
  })
}

test('缺少或损坏业务制品、托管构建产物和 Patch 链接均在停旧实例前拒绝', t => {
  const f = publicFixture(t), native = nativeStandalonePaths('web')
  const managed = join(f.agent, native.plugins), artifacts = join(managed, 'artifacts.json')
  const sha = hash('fixed object'), stored = join(f.data, '.hep/state/artifacts/business-assets', sha)
  save(f)
  const original = readFileSync(f.instance)
  const refuseSource = message => {
    refuse(f.call('--replace', '--dry-run'), message)
    refuse(callPreparation(f, { replace: true, dry_run: false }), message)
  }
  f.file(join(managed, 'assets/SHA256SUMS'), `${sha}  fixture.wasm\n`)
  f.json(artifacts, { schemaVersion: 1, groups: [{ checksums: `${native.plugins}/assets/SHA256SUMS`, files: ['fixture.wasm'] }] })
  refuseSource(/业务制品缺失/)
  f.file(stored, 'damaged object')
  refuseSource(/业务制品摘要不符/)
  rmSync(artifacts)
  const plugin = join(managed, 'fixture-plugin')
  f.json(join(plugin, 'package-lock.json'), {})
  f.json(join(plugin, 'package.json'), { scripts: { build: 'node build.mjs' }, hep: {
    build: { inputs: ['package.json', 'package-lock.json'], outputs: ['lib/client.js'] },
  } })
  refuseSource(/托管业务插件构建产物尚未准备/)
  rmSync(plugin, { recursive: true })
  const patch = join(f.agent, native.bundlePatch)
  rmSync(patch)
  symlinkSync(join(f.agent, 'harness.yaml'), patch)
  refuseSource(/Candidate 路径不能包含符号链接：.*cordis\.patch\.yml/)
  assert.deepEqual(readFileSync(f.instance), original)
  assert.deepEqual(f.dockerCalls(), [])
  assert.equal(existsSync(join(f.data, '.hep/state/artifacts/business-sources/managed-projections')), false)
})

test('apply 拒绝其它已停止实例预留的端口，未预检 Compose、停止或写入登记', t => {
  const f = publicFixture(t), retained = save(f, { port: 31890 }), other = save(f, { port: 31890 }, 'other-stopped')
  const before = [retained, other].map(path => readFileSync(path))
  refuse(f.call('--replace'), /其它 DSH 实例保留/)
  assert.deepEqual([retained, other].map(path => readFileSync(path)), before)
  assert.deepEqual(composeOperations(f), [])
})

test('自动选定端口在预检期间被抢占时拒绝启动，外来监听保留且不会静默改端口', async t => {
  const f = publicFixture(t, { apply: true, requireConfiguration: true }), port = await available(t)
  useOnlyPort(f, port)
  const preview = parsed(f.callBare('--dry-run', '--name', f.id))
  assert.equal(preview.port, port)
  const pending = f.callBareAsync('--name', f.id, '--expected-launch-digest', preview.launch_digest)
  try {
    const deadline = performance.now() + 12_000
    while (!composeOperations(f).includes('config') && performance.now() < deadline) await delay(25)
    assert.deepEqual(composeOperations(f), ['config'])
    const blocker = await bind(t, port)
    f.setConfiguration('allow')
    refuse(await pending, new RegExp(`端口 ${port} 已被占用.*不会静默改用`))
    assert.equal(blocker.listening, true)
  } finally {
    f.setConfiguration('allow')
    await pending
  }
  assert.equal(existsSync(f.instance), false)
  assert.deepEqual(composeOperations(f), ['config'])
})

test('同名实例占用给出公开 reload／replace 提示，替换先预检再卸载并返回旧实例停止回执', async t => {
  const f = publicFixture(t, { apply: true }), port = await available(t)
  const args = ['--port', String(port)]
  const first = parsed(f.call(...args))
  const session = join(dirname(f.instance), 'dsh-home/session.jsonl')
  writeFileSync(session, '保留原会话\n')
  const original = readFileSync(f.instance)
  const blocker = await bind(t, port)
  const occupied = f.call(...args)
  refuse(occupied, /正被本实例 .* 占用.*hep instance reload.*--replace/)
  assert.deepEqual(readFileSync(f.instance), original)
  await new Promise((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()))
  const offset = composeOperations(f).length
  f.setConfiguration('reject')
  refuse(f.call(...args, '--replace'), /fixture Compose config refused/)
  assert.deepEqual(composeOperations(f).slice(offset), ['config'])
  assert.deepEqual(readFileSync(f.instance), original)
  f.setConfiguration('allow')
  const replaced = parsed(f.call(...args, '--replace'))
  assert.deepEqual(composeOperations(f).slice(offset + 1), ['config', 'down', 'config', 'up'])
  assert.equal(replaced.replaced.previous_state_schema, JSON.parse(original).schema_version)
  assert.equal(replaced.replaced.stop.stopped, true)
  assert.equal(replaced.replaced.stop.home_preserved, true)
  assert.equal(readFileSync(session, 'utf8'), '保留原会话\n')
  assert.equal(replaced.port, first.port)
})
