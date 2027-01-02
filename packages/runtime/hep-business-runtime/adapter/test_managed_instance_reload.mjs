import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { assertManagedReplacementIdentity, scopedManagedProject } from './managed-instance-target.mts'
import { switchedSource } from './managed-instance-switch-input.mts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { readModelPolicy } from './run-record-policy.mts'
import { resolveSource } from './source-contract.mts'
import { initInstanceWorkspace } from '../../../host/hep-context/contracts/directory-layout.ts'
import { writeNativeHarnessFixture } from '../../../../tests/support/business-workspace.mjs'
import { initializeTestWorkspace, prepareResilienceProgram } from '../../../../tests/support/resilience-program.mts'

const program = resolve(import.meta.dirname, '../../../..')
const digest = char => 'sha256:' + char.repeat(64)
const declaredAsset = 'FIXTURE_RELOAD_ASSET_URL', deployedAsset = 'http://runtime.example.invalid/assets'
const bundle = 'dsh-home/profiles/web/harness-bundle'

function fixtureGit(business, ...args) {
  const result = spawnSync('git', ['-C', business, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function writeReloadDocker(bin, dockerState, inputTrace, source) {
  const image = digest('c'), arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const lock = JSON.parse(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), 'utf8'))
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2), state = ${JSON.stringify(dockerState)}, targets = JSON.parse(readFileSync(state, 'utf8'))
const image = ${JSON.stringify(image)}, format = args[args.indexOf('--format') + 1]
const row = (target, name) => ({ ID: target.id, ConfigFiles: target.directory + '/compose.yaml', WorkingDir: target.directory,
  State: target.running ? 'running' : 'exited', Status: target.running ? 'running' : 'Exited (0)', Service: 'dsh', Name: name, name })
if (args[0] === 'ps') {
  const project = args.find(value => value.startsWith('label=com.docker.compose.project='))
  const [name, target] = Object.entries(targets).find(([, value]) => project === 'label=com.docker.compose.project=' + value.project) ?? []
  if (target?.removed && target.failStopReadback) {
    if (target.failStopReadback === 'once') {
      delete target.failStopReadback
      writeFileSync(state, JSON.stringify(targets))
    }
    process.exit(1)
  }
  if (!target || target.removed || !target.running && !args.includes('-a')) process.exit(0)
  console.log(format === '{{.ID}}' ? target.id : JSON.stringify(row(target, name)))
} else if (args[0] === 'inspect') {
  const target = Object.values(targets).find(item => item.id === args.at(-1))
  if (!target) process.exit(1)
  console.log(format === '{{.Image}}' ? image : JSON.stringify([{ Id: target.id, Image: image,
    State: { Running: target.running, StartedAt: target.generation },
    Mounts: [{ Destination: '/var/lib/dsh', Source: join(target.directory, 'dsh-home') }] }]))
} else if (args[0] === 'image' && args[1] === 'inspect') {
  console.log(JSON.stringify({ Id: image, Os: 'linux', Architecture: ${JSON.stringify(arch)}, Config: { Labels: { 'io.hep.runtime-role': 'managed' } } }))
} else if (args[0] === 'image' && args[1] === 'tag' && args[2] === image) {
  process.exit(0)
} else if (args[0] === 'run' && args.includes('--version')) console.log(${JSON.stringify(lock.cli_version)})
else if (args[0] === 'volume' && args[1] === 'ls') process.exit(0)
else if (args[0] === 'compose') {
  const project = args[args.indexOf('-p') + 1]
  const [name, target] = Object.entries(targets).find(([, value]) => value.project === project) ?? []
  const operation = ['config', 'up', 'down'].find(command => args.includes(command))
  if (operation === 'config' && target?.failure === 'preflight') {
    console.error('fixture refused compose config')
    process.exit(1)
  }
  if (operation === 'config') process.exit(0)
  if (!target || !operation) throw new Error('unexpected Docker Compose target')
  appendFileSync(${JSON.stringify(inputTrace)}, JSON.stringify({ name, operation }) + '\\n')
  if (operation === 'up' && target.failure === 'unknown') process.exit(1)
  if (operation === 'down' && target.failure === 'source-drift') {
    writeFileSync(${JSON.stringify(join(source, 'dsh-home/AGENTS.md'))}, '启动后发生的源码变化')
  }
  target.running = operation === 'up'
  target.removed = !target.running
  if (target.running) {
    if (target.newContainerOnStart) target.id = createHash('sha256').update(target.id).digest('hex')
    target.generation = '2026-12-08T09:40:00Z'
  }
  writeFileSync(state, JSON.stringify(targets))
} else if (args[0] === 'exec' && args[2] === 'node') process.exit(0)
else if (args[0] === 'exec' && args[2] === 'cat') {
  const target = Object.values(targets).find(item => item.id === args[1])
  const { nonce, source_id, digest, preset_id, files } = JSON.parse(readFileSync(target.expectedLoad, 'utf8'))
  console.log(JSON.stringify({ ok: true, nonce, source_id, digest, preset_id, pid: 42, loaded_at: target.generation,
    files_digest: 'sha256:' + createHash('sha256').update(JSON.stringify(files)).digest('hex') }))
} else if (args[0] === 'image' && args[1] === 'ls') process.exit(0)
else {
  throw new Error('unexpected Docker call ' + args.join(' '))
}
`, { mode: 0o755 })
}

function fixture(t, names = ['reload-a'], { deployEnvironment = false } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'hep-managed-reload-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const { program: isolatedProgram, data: root, business } = initializeTestWorkspace(workspace, { split: true })
  prepareResilienceProgram(isolatedProgram, program, { workspaceDependencies: true })
  const hep = join(isolatedProgram, 'packages/tooling/hep-deploy/platform-support/hep')
  const bin = join(root, 'bin'), source = join(business, 'agents/reload-fixture')
  const dockerState = join(root, 'docker.json'), inputTrace = join(root, 'mutations.jsonl')
  const modelFile = join(root, 'config/fixture-model.json')
  mkdirSync(bin)
  mkdirSync(join(root, 'config'))
  const workspaceId = 'workspace-zz-test-native-reload'
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  writeFileSync(join(root, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: '../manager-workspace/business-agents' }] }))
  writeFileSync(join(root, 'config/sites.json'), JSON.stringify({ assistant: '/assistant/' }))
  writeFileSync(join(root, 'config/business-model-default.json'), JSON.stringify({ schema_version: '1.2',
    default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' } }))
  if (deployEnvironment) writeFileSync(join(root, 'config/deployment.yaml'), JSON.stringify({
    runtimeEnvironment: { [declaredAsset]: deployedAsset, UNDECLARED_RUNTIME: 'configured-private-fixture' },
  }))
  writeNativeHarnessFixture(business, source, 'reload-fixture', { name: 'Reload Fixture' })
  const declaration = join(source, 'harness.yaml')
  writeFileSync(declaration, readFileSync(declaration, 'utf8') + 'project_workspace: {path: project}\n'
    + (deployEnvironment ? `credential_environment_keys: [${declaredAsset}]\n` : ''))
  mkdirSync(join(source, 'project'))
  writeFileSync(join(source, 'project/README.md'), '固定项目种子\n')
  mkdirSync(join(source, bundle, 'plugins'))
  writeFileSync(join(source, 'dsh-home/AGENTS.md'), '隔离的原生重载夹具\n')
  fixtureGit(business, 'add', '.')
  fixtureGit(business, 'commit', '--quiet', '-m', '启动来源')
  const contract = resolveSource('business:reload-fixture', { repo: root })
  const { agent_id, allowed, default: selected, patch, credential_refs, manifest_sha256, business_model_revision, harness_runtime } =
    readModelPolicy(root, 'reload-fixture', undefined, { contract })
  writeFileSync(modelFile, JSON.stringify({ agent_id, allowed, default: selected, patch, credential_refs, manifest_sha256, business_model_revision, harness_runtime }))
  const targets = {}
  for (const [index, name] of names.entries()) {
    const { instanceRoot: directory } = initInstanceWorkspace(workspace, name, { seed: join(source, 'project') })
    mkdirSync(join(directory, 'dsh-home/profiles/web'), { recursive: true })
    writeFileSync(join(directory, 'project-workspace-source.json'), JSON.stringify({
      agent_id, candidate_source_root: contract.candidate_source_root, project_path: 'project',
    }))
    const project = scopedManagedProject(name, workspaceId)
    const expectedLoad = join(managedRuntimeFileRoot(directory, '3.0'), 'asset-load/expected.json')
    targets[name] = { directory, project, expectedLoad, id: String(index + 1).repeat(64), generation: '2026-12-08T09:30:00Z', running: true }
    writeFileSync(join(directory, 'instance.json'), JSON.stringify({
      name, asset_root: root, source_id: 'business:reload-fixture', agent_id, profile: 'web', mode: 'verification', port: 24178 + index,
      schema_version: '2.8', harness_schema_version: '3.0', project, workspace_path: '/work/project', workspace_mode: 'read-only', status: 'running',
      image_id: digest('c'), image_tag: 'fixture-runtime', image_platform: 'linux/' + (process.arch === 'arm64' ? 'arm64' : 'amd64'),
      model_policy: { source: 'business-config', default: selected },
      trusted_host: 'example.test', lan_access: false, unsafe_no_auth: false, skip_testing_notice: true,
      home_directory: join(directory, 'dsh-home'), session_preset: 'reload-fixture',
      ...(deployEnvironment ? { runtime_environment_secret: 'runtime-environment.secret.json' } : {}),
      mounts: { workspace: join(source, 'project'), managed: join(source, bundle, 'plugins'), presets: join(source, bundle, 'presets') },
      asset_load: { digest: digest('d') },
    }))
    if (deployEnvironment) writeFileSync(join(directory, 'runtime-environment.secret.json'),
      JSON.stringify({ [declaredAsset]: 'http://old-saved.example.invalid/assets' }), { mode: 0o600 })
    writeFileSync(join(directory, 'compose.yaml'), 'services: {}\n')
  }
  writeFileSync(dockerState, JSON.stringify(targets))
  writeReloadDocker(bin, dockerState, inputTrace, source)
  const python = join(bin, 'absent-python')
  const environment = { ...process.env, PATH: bin + ':' + process.env.PATH, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HEP_ROOT: isolatedProgram, HARNESS_PROGRAM_ROOT: isolatedProgram, HARNESS_PLATFORM_SERVICE_ROOT: isolatedProgram, HEP_DATA_ROOT: root,
    HARNESS_ASSET_ROOT: root, HEP_PYTHON: python, HARNESS_PYTHON: python,
    ...(deployEnvironment ? { [declaredAsset]: 'http://old-shell.example.invalid/assets', UNDECLARED_RUNTIME: 'ambient-private-fixture' } : {}),
    DOCKER_HOST: 'unix://' + join(root, 'blocked-docker.sock') }
  delete environment.HEP_INSTANCE_PREVIEW_KEY
  delete environment.HARNESS_INSTANCE_STATE_ROOT
  function call(args, env = {}) {
    const result = spawnSync(hep, ['instance', '--repo=' + root, 'reload', ...args], { env: { ...environment, ...env }, encoding: 'utf8', timeout: 80_000 })
    if (result.error) throw result.error
    return { ...result, receipt: result.stdout.trim() ? JSON.parse(result.stdout) : undefined }
  }
  return { root, source, business, program: isolatedProgram, targets, call, environment, modelFile, update: () => writeFileSync(dockerState, JSON.stringify(targets)),
    refresh: () => Object.assign(targets, JSON.parse(readFileSync(dockerState, 'utf8'))),
    received: () => existsSync(inputTrace) ? readFileSync(inputTrace, 'utf8').trim().split('\n').map(JSON.parse) : [] }
}

function expected(...plans) {
  return plans.flatMap(plan => ['--expected-asset-digest', plan.current_asset_digest, '--expected-generation-digest', plan.generation_digest])
}

function assertPreview(result) {
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.receipt.current_asset_digest, /^sha256:[0-9a-f]{64}$/)
  assert.match(result.receipt.generation_digest, /^sha256:[0-9a-f]{64}$/)
  return result.receipt
}

test('实例重载拒绝退役的已装载目录参数并保留实例登记', t => {
  const f = fixture(t)
  const record = join(f.targets['reload-a'].directory, 'instance.json')
  const before = readFileSync(record)
  const result = f.call(['reload-a', '--retain-loaded-managed', 'sample@' + 'a'.repeat(40)])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Unknown option.*retain-loaded-managed/)
  assert.deepEqual(readFileSync(record), before)
  assert.deepEqual(f.received(), [])
})

test('公开普通预览只观察已登记代次，不需要 Python、不写状态和资产缓存', t => {
  const f = fixture(t)
  const directory = f.targets['reload-a'].directory, record = join(directory, 'instance.json')
  const before = readFileSync(record, 'utf8')
  const preview = assertPreview(f.call(['reload-a', '--dry-run'], {
    HEP_PYTHON: join(f.root, 'absent-python'), HARNESS_PYTHON: join(f.root, 'absent-python'),
  }))
  assert.equal(preview.name, 'reload-a')
  assert.equal(preview.asset_status.status, 'unknown')
  assert.equal(preview.workspace_mode, 'read-only')
  const { asset_load, ...manifest } = JSON.parse(before)
  const registration = { manifest, generation: { id: f.targets['reload-a'].id, started_at: f.targets['reload-a'].generation, running: true } }
  assert.equal(preview.generation_digest, 'sha256:' + createHash('sha256').update(JSON.stringify(registration)).digest('hex'))
  assert.equal(readFileSync(record, 'utf8'), before)
  assert.ok(!existsSync(join(managedRuntimeFileRoot(directory, '3.0'), 'asset-file-cache.json')))
  assert.deepEqual(f.received(), [])
  f.targets['reload-a'].running = false
  f.update()
  rmSync(join(f.source, 'harness.yaml'))
  const stopped = f.call(['reload-a', '--dry-run'])
  assert.equal(stopped.status, 1)
  assert.match(stopped.stderr, /已停止的实例不能重载/)
})

test('指定同步来源 MCP 的预览只读原生设置并保留独立 HOME', t => {
  const f = fixture(t)
  const directory = f.targets['reload-a'].directory, registration = join(directory, 'instance.json')
  const manifest = JSON.parse(readFileSync(registration, 'utf8'))
  writeFileSync(registration, JSON.stringify({ ...manifest, business_control: { access_mode: 'anonymous' } }))
  const settings = join(manifest.home_directory, 'profiles/web/cordis.patch.yml')
  const seed = join(f.source, 'dsh-home/profiles/web/cordis.patch.yml')
  const patch = id => JSON.stringify([{ id: 'mcp-session-manager', config: { servers: [{ id }], unrelated: 'preserved' } }])
  writeFileSync(settings, patch('previous'))
  writeFileSync(seed, patch('next'))
  const plan = assertPreview(f.call(['reload-a', '--dry-run', '--apply-source-mcp']))
  assert.equal(plan.mcp_connection_sync.applied, false)
  assert.deepEqual(plan.mcp_connection_sync.previous_server_ids, ['previous'])
  assert.deepEqual(plan.mcp_connection_sync.server_ids, ['next'])
  assert.equal(readFileSync(settings, 'utf8'), patch('previous'))
  assert.deepEqual(f.received(), [])
  writeFileSync(settings, patch('concurrent'))
  const stale = f.call(['reload-a', '--apply-source-mcp', ...expected(plan)])
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /运行代次已变化/)
  assert.equal(readFileSync(settings, 'utf8'), patch('concurrent'))
  assert.deepEqual(f.received(), [])
  const invalid = 'apiKey: "zz-test-profile-value" trailing\n'
  writeFileSync(settings, invalid)
  const refused = f.call(['reload-a', '--dry-run', '--apply-source-mcp'])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /原生 Web Profile 的 MCP 配置无法解析/)
  assert.doesNotMatch(refused.stdout + refused.stderr, /zz-test-profile-value/)
  assert.equal(readFileSync(settings, 'utf8'), invalid)
  writeFileSync(settings, patch('concurrent'))
  writeFileSync(seed, invalid)
  const invalidSource = f.call(['reload-a', '--dry-run', '--apply-source-mcp'])
  assert.equal(invalidSource.status, 1)
  assert.match(invalidSource.stderr, /原生装配 YAML 无法解析/)
  assert.doesNotMatch(invalidSource.stdout + invalidSource.stderr, /zz-test-profile-value/)
  assert.deepEqual(f.received(), [])
})

test('重载预览保留 SDK 实例缺少 Web 装载闭包的原生拒绝理由', t => {
  const f = fixture(t)
  const file = join(f.targets['reload-a'].directory, 'instance.json')
  const manifest = { ...JSON.parse(readFileSync(file, 'utf8')), profile: 'sdk' }
  writeFileSync(file, JSON.stringify(manifest))
  const reply = f.call(['reload-a', '--dry-run'])
  assert.equal(reply.status, 1)
  assert.match(reply.stderr, /无法核对实例装载闭包[\s\S]+此实例没有可重载的 Web Harness 装载闭包/)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), manifest)
  assert.deepEqual(f.received(), [])
})

test('重载停止实例后，MCP 回退恢复原投影并保留并发设置', async t => {
  for (const [title, edit] of [['撤销本次写入', 'none'], ['写入前的并发编辑', 'before'], ['写入后的并发编辑', 'after']]) await t.test(title, t => {
    const f = fixture(t)
    const target = f.targets['reload-a']
    const { directory } = target
    const record = join(directory, 'instance.json')
    const settings = join(directory, 'dsh-home/profiles/web/cordis.patch.yml')
    const seed = join(f.source, 'dsh-home/profiles/web/cordis.patch.yml')
    const session = join(directory, 'dsh-home/session-fixture.jsonl')
    const patch = id => JSON.stringify([{ id: 'mcp-session-manager', config: { servers: [{ id }] } }])
    const previous = patch('previous'), edited = patch('concurrent')
    writeFileSync(settings, previous)
    writeFileSync(seed, patch('candidate'))
    writeFileSync(session, '保留原会话')
    const plan = assertPreview(f.call(['reload-a', '--dry-run']))
    const bootstrap = f.call(['reload-a', ...expected(plan)])
    assert.equal(bootstrap.status, 0, bootstrap.stderr)
    assert.equal(bootstrap.receipt.asset_status.status, 'current')
    f.refresh()
    f.targets['reload-a'].newContainerOnStart = true
    f.update()
    const before = JSON.parse(readFileSync(record, 'utf8'))
    const code = `
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { syncSourceMcp } from ${JSON.stringify(new URL('./business.ts', import.meta.url).href)}
import { retainManagedPluginLaunch, recoverManagedPluginLaunch, ManagedPluginRecoveryError } from ${JSON.stringify(new URL('./managed-plugin-recovery.mts', import.meta.url).href)}
import { unloadRegisteredManagedInstance, managedUnloadTiming } from ${JSON.stringify(new URL('./managed-instance-unload.mts', import.meta.url).href)}
import { switchedSource } from ${JSON.stringify(new URL('./managed-instance-switch-input.mts', import.meta.url).href)}
const { program, data, record, settings, edit, edited } = JSON.parse(readFileSync(0, 'utf8'))
const signal = AbortSignal.timeout(35_000)
const manifest = JSON.parse(readFileSync(record, 'utf8'))
const source = switchedSource(data, manifest)
const mcp = syncSourceMcp(source, settings)
const backup = await retainManagedPluginLaunch(program, data, manifest.name, '3.0', mcp, signal)
assert.ok(backup, '必须从真实装载回执建立回退副本')
try {
  await unloadRegisteredManagedInstance(program, backup.target, managedUnloadTiming, signal)
  if (edit === 'before') {
    writeFileSync(settings, edited)
    assert.throws(() => syncSourceMcp(source, settings, mcp), /MCP 运行设置已变化/)
  } else {
    assert.equal(syncSourceMcp(source, settings, mcp).changed, true)
    assert.match(readFileSync(settings, 'utf8'), /candidate/)
    if (edit === 'after') writeFileSync(settings, edited)
  }
  await assert.rejects(recoverManagedPluginLaunch(program, backup, source, new Error('fixture-reload-failure'), edit !== 'before'),
    error => error instanceof ManagedPluginRecoveryError && error.restored === true)
} finally { backup.close() }
`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: f.environment, encoding: 'utf8',
      timeout: 45_000, input: JSON.stringify({ program: f.program, data: f.root, record, settings, edit, edited }) })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    const after = JSON.parse(readFileSync(record, 'utf8'))
    assert.equal(after.asset_load.files_digest, before.asset_load.files_digest)
    assert.notEqual(after.asset_load.container_id, before.asset_load.container_id)
    assert.equal(after.asset_reload_attempt.recovery, 'verified')
    assert.equal(readFileSync(settings, 'utf8'), edit === 'none' ? previous : edited)
    assert.equal(readFileSync(session, 'utf8'), '保留原会话')
  })
})

test('停止后的 Docker 回读失败时独立核对，确认已停止则恢复，仍未知则保留回退副本', async t => {
  for (const failStopReadback of ['once', 'always']) await t.test(failStopReadback, t => {
    const f = fixture(t)
    const name = 'reload-a'
    const baseline = assertPreview(f.call([name, '--dry-run']))
    const initial = f.call([name, ...expected(baseline)])
    assert.equal(initial.status, 0, initial.stderr)
    const key = { HEP_INSTANCE_PREVIEW_KEY: '9'.repeat(64) }
    const change = ['--plugin-release', 'none']
    const plan = assertPreview(f.call([name, '--dry-run', ...change], key))
    f.refresh()
    Object.assign(f.targets[name], { failStopReadback, newContainerOnStart: true })
    f.update()
    const call = f.call([name, ...change, ...expected(plan), '--expected-launch-digest', plan.launch_digest,
      '--expected-plugin-profile', plan.plugin_profile.expected], key)
    assert.equal(call.status, 1, call.stderr)
    const record = JSON.parse(readFileSync(join(f.targets[name].directory, 'instance.json'), 'utf8'))
    f.refresh()
    assert.equal(f.targets[name].running, failStopReadback === 'once')
    if (failStopReadback === 'once') {
      assert.match(call.stderr, /上一发布批次已恢复并核对/)
      assert.equal(record.asset_reload_attempt.recovery, 'verified')
      assert.notEqual(record.asset_load.container_id, initial.receipt.asset_status.loaded.container_id)
    } else {
      assert.match(call.stderr, /原实例停止状态未核实，已保留启动备份/)
      assert.equal(record.asset_load.container_id, initial.receipt.asset_status.loaded.container_id)
      assert.equal(record.asset_reload_attempt.status, 'unknown')
    }
  })
})

test('管理预览只接回受管投影字段，执行前因同一代次存续验证拒绝过期确认', t => {
  const f = fixture(t, undefined, { deployEnvironment: true })
  const key = { HEP_INSTANCE_PREVIEW_KEY: '9'.repeat(64) }
  const target = f.targets['reload-a']
  const session = join(target.directory, 'dsh-home/session.v4.jsonl')
  writeFileSync(session, '保留原会话')
  const plan = assertPreview(f.call(['reload-a', '--dry-run', '--model-policy', f.modelFile], key))
  assert.match(plan.launch_digest, /^sha256:[0-9a-f]{64}$/)
  assert.equal(plan.image_id, digest('c'))
  assert.equal(plan.candidate, undefined)
  assert.deepEqual(plan.runtime_environment_sources, { [declaredAsset]: 'deployment' })
  assert.deepEqual(plan.runtime_environment_changes, [declaredAsset])
  assert.doesNotMatch(JSON.stringify(plan), /runtime\.example\.invalid|UNDECLARED_RUNTIME/)
  assert.deepEqual(f.received(), [])
  const action = f.call(['reload-a', ...expected(plan), '--expected-launch-digest', plan.launch_digest, '--model-policy', f.modelFile], key)
  assert.equal(action.status, 0, action.stderr)
  assert.equal(action.receipt.asset_status.status, 'current')
  assert.equal(action.receipt.trusted_host, 'example.test')
  assert.equal(action.receipt.lan_access, false)
  assert.equal(action.receipt.unsafe_no_auth, false)
  assert.equal(action.receipt.skip_testing_notice, true)
  assert.deepEqual(JSON.parse(readFileSync(join(target.directory, 'runtime-environment.secret.json'), 'utf8')), { [declaredAsset]: deployedAsset })
  assert.doesNotMatch(action.stdout + action.stderr, /runtime\.example\.invalid|(?:configured|ambient)-private-fixture/)
  assert.deepEqual(f.received(), [{ name: 'reload-a', operation: 'down' }, { name: 'reload-a', operation: 'up' }])
  assert.equal(readFileSync(session, 'utf8'), '保留原会话')
  f.refresh()
  f.targets['reload-a'].generation = '2026-12-08T09:31:00Z'
  f.update()
  const stale = f.call(['reload-a', ...expected(plan)])
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /来源或运行代次已变化/)
  assert.equal(f.received().length, 2)
})

test('真实共享 up 事务在启动锁内经 Node 快照再次拒绝过期代次', t => {
  const f = fixture(t)
  const plan = assertPreview(f.call(['reload-a', '--dry-run']))
  const target = f.targets['reload-a'], record = join(target.directory, 'instance.json')
  target.generation = '2026-12-08T09:35:00Z'
  f.update()
  const before = readFileSync(record, 'utf8')
  const fixtureStart = `
import { readFileSync } from 'node:fs'
import { runManagedInstanceUp } from ${JSON.stringify(new URL('./managed-instance-up.mts', import.meta.url).href)}
try { await runManagedInstanceUp(process.argv[1], process.argv[2], JSON.parse(readFileSync(0, 'utf8')), new AbortController().signal) }
catch (error) { console.error(error.message); process.exitCode = 1 }
`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', fixtureStart, f.program, f.root], {
    encoding: 'utf8', env: f.environment, timeout: 60_000,
    input: JSON.stringify({ source: 'business:reload-fixture', mode: 'verification', name: 'reload-a', port: 24178,
      replace: true, startup_progress: true, reload_manifest: JSON.parse(before),
      expected_asset_digest: plan.current_asset_digest, expected_generation_digest: plan.generation_digest }),
  })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /来源或运行代次已变化/)
  assert.equal(readFileSync(record, 'utf8'), before)
  assert.match(result.stderr, /host-startup-lock[\s\S]+prepare[\s\S]+来源或运行代次已变化/)
  assert.deepEqual(f.received(), [])
})

test('批量保留成功及失败回执，确认失败可继续，未知装载暂停剩余目标', t => {
  const names = ['reload-a', 'reload-b', 'reload-c']
  const f = fixture(t, names)
  const preview = f.call([...names, '--dry-run'])
  assert.equal(preview.status, 0, preview.stderr)
  const confirmation = expected(...preview.receipt.items.map(row => row.value))
  const duplicate = f.call(['reload-a', 'reload-a', '--dry-run'])
  assert.equal(duplicate.status, 1)
  assert.match(duplicate.stderr, /重复目标/)
  f.targets['reload-b'].failure = 'preflight'
  f.update()
  const partial = f.call([...names, ...confirmation])
  assert.equal(partial.status, 1)
  assert.equal(partial.receipt.partial_success, true)
  assert.deepEqual(partial.receipt.items.map(row => row.ok), [true, false, true])
  const refreshed = f.call([...names, '--dry-run'])
  assert.equal(refreshed.status, 0, refreshed.stderr)
  f.refresh()
  f.targets['reload-b'].failure = 'unknown'
  f.update()
  const pending = f.call([...names, ...expected(...refreshed.receipt.items.map(row => row.value))])
  assert.equal(pending.status, 1)
  assert.deepEqual(pending.receipt.items.map(row => row.name), names)
  assert.equal(pending.receipt.items[2].status, 'not_executed')
  assert.deepEqual(f.received().filter(item => item.operation === 'up').map(item => item.name), ['reload-a', 'reload-c', 'reload-a', 'reload-b'])
  const stored = JSON.parse(readFileSync(join(f.targets['reload-b'].directory, 'instance.json'), 'utf8'))
  assert.deepEqual(stored.asset_load, { digest: digest('d') })
  assert.equal(stored.asset_reload_attempt.status, 'unknown')
})

test('来源在停止旧容器后变化时保留最后装载回执并标记未知', t => {
  const f = fixture(t)
  const plan = assertPreview(f.call(['reload-a', '--dry-run']))
  f.targets['reload-a'].failure = 'source-drift'
  f.update()
  const action = f.call(['reload-a', ...expected(plan)])
  assert.equal(action.status, 1)
  assert.match(action.stderr, /重载期间来源已变化/)
  assert.deepEqual(f.received(), [{ name: 'reload-a', operation: 'down' }])
  const saved = JSON.parse(readFileSync(join(f.targets['reload-a'].directory, 'instance.json'), 'utf8'))
  assert.deepEqual(saved.asset_load, { digest: digest('d') })
  assert.equal(saved.asset_reload_attempt.status, 'unknown')
})

test('重载固定 Git 提交不随来源标签移动，拒绝旧 Experiment 来源', t => {
  const f = fixture(t)
  const git = (...args) => fixtureGit(f.business, ...args)
  const commit = git('rev-parse', 'HEAD')
  git('tag', 'baseline')
  writeFileSync(join(f.source, 'dsh-home/AGENTS.md'), '标签移动后的内容')
  git('commit', '-am', '移动标签')
  git('tag', '-f', 'baseline')
  for (const source_id of ['business:reload-fixture', 'business:reload-fixture@baseline']) {
    const selected = switchedSource(f.root, { source_id, source_ref: 'git:' + commit })
    assert.equal(selected.source_id, source_id)
    assert.equal(readFileSync(join(selected.candidate_root, 'AGENTS.md'), 'utf8'), '隔离的原生重载夹具\n')
  }
  const record = join(f.targets['reload-a'].directory, 'instance.json')
  const source_id = 'business:reload-fixture@baseline', source_ref = 'git:' + commit
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), source_id, source_ref }))
  const preview = assertPreview(f.call(['reload-a', '--dry-run']))
  const applied = f.call(['reload-a', ...expected(preview)])
  assert.equal(applied.status, 0, applied.stderr)
  const saved = JSON.parse(readFileSync(record, 'utf8'))
  assert.equal(saved.source_id, source_id)
  assert.equal(saved.source_ref, source_ref)
  assert.throws(() => switchedSource(f.root, { source_id: 'experiment:EXP-fixture-027-r0123456789ab' }), /incompatible legacy source/)
})

test('替换允许同一业务版本，变体切换须核对原固定来源并保留执行模式', t => {
  const f = fixture(t)
  const saved = JSON.parse(readFileSync(join(f.targets['reload-a'].directory, 'instance.json'), 'utf8'))
  const fixed = 'business:reload-fixture@' + 'a'.repeat(40)
  const next = { source_id: fixed, agent_id: 'reload-fixture' }
  assert.doesNotThrow(() => assertManagedReplacementIdentity(f.root, saved.name, saved, next, saved.mode))
  const variant = 'business:reload-fixture/variants/VAR-one@' + 'b'.repeat(40)
  const original = { ...saved, source_id: variant, source_ref: 'git:' + 'b'.repeat(40) }
  assert.throws(() => assertManagedReplacementIdentity(f.root, saved.name, original, next, saved.mode), /来源\/模式不同/)
  assert.throws(() => assertManagedReplacementIdentity(f.root, saved.name, original, { ...next, source_switch_from: fixed }, saved.mode), /来源\/模式不同/)
  const confirmed = { ...next, source_switch_from: variant }
  assert.doesNotThrow(() => assertManagedReplacementIdentity(f.root, saved.name, original, confirmed, saved.mode))
  assert.throws(() => assertManagedReplacementIdentity(f.root, saved.name, original, confirmed, 'different'), /来源\/模式不同/)
  assert.throws(() => assertManagedReplacementIdentity(f.root, saved.name, original, { ...confirmed, agent_id: 'other-agent' }, saved.mode),
    /来源\/模式不同/)
})
