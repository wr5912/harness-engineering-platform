import { resilienceFixture } from '../../../../../tests/support/resilience-trace.mts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { standardImage } from '../../../../runtime/hep-business-runtime/adapter/image-identity.mts'
import { nativeStandalonePaths } from '../../../../runtime/hep-business-runtime/adapter/standalone/source.mts'
import { inspectLayout } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { assetContractPath, currentHarnessContractPath } from '../../../../host/hep-assets/contracts/business-asset-contract.ts'
import { linkNativeManagementPackagePeers } from '../../profile/native-package-links.mts'
import { corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { activateFreshDatabase } from '../../fresh-database.mts'
import { readInstanceRegistration } from '../../../../host/hep-persistence-postgres/contracts/instance-registration.ts'
import { optionalPluginCleanupTimeoutMs, optionalPluginScenarioTimeoutMs, prepareResilienceWorkspace, resilienceControlCommandTimeoutMs, resilienceWorkspacePaths } from '../../../../../tests/support/resilience-program.mts'
import { allocatePublicationScratch } from '../../../../host/hep-context/contracts/migration-file.ts'
import { pluginArchiveName } from '../../../../host/hep-context/contracts/plugin-release-media.ts'
import { retainPluginReleaseMedia } from '../../plugin-release-media.mts'

const programRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
const sourceProgram = resolve(process.env.HARNESS_PROGRAM_ROOT || programRoot)
const sourceWorkspace = dirname(sourceProgram)
const adapter = join(sourceProgram, 'packages/runtime/hep-business-runtime/adapter')
const yaml = createRequire(new URL('../plugin/package.json', import.meta.url))('js-yaml')
// 需等待启动预检、真实 Compose 启动和监听核验。Compose 启动单阶段已有 360 秒预算。
const instanceStartupTimeoutMs = 600_000

function retainFixturePlugin(data: string, agent: string, version: string, { entryId = 'fixture-released', failsApply = false } = {}) {
  const scratch = allocatePublicationScratch(data)
  const work = scratch.path, packageRoot = join(work, 'package'), offline = join(work, 'install/offline')
  const name = '@hep-business/fixture-released'
  try {
    mkdirSync(packageRoot)
    mkdirSync(offline, { recursive: true })
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name, version, type: 'module', exports: './index.mjs',
      dsh: { bundle: { patch: './cordis.patch.yml' } } }))
    writeFileSync(join(packageRoot, 'cordis.patch.yml'), yaml.dump([{ insert: [{ id: entryId, name }] }]))
    const apply = failsApply ? "throw new Error('fixture published plugin apply failed')" :
      `ctx.connection.fetch.register({ path: '/api/hep-release-fixture/status', methods: ['GET'],
        requestBody: 'buffered', fetch: async () => Response.json({version: ${JSON.stringify(version)}}) });`
    writeFileSync(join(packageRoot, 'index.mjs'), `export const name = 'fixture-released'; export const inject = ['connection'];
      export function apply(ctx) { ${apply} }\n`)
    const staged = join(work, 'fixture.tgz')
    execFileSync('tar', ['--create', '--gzip', '--file', staged, '--directory', work, 'package'])
    const archive = readFileSync(staged), hash = createHash('sha256').update(archive).digest('hex')
    writeFileSync(join(offline, pluginArchiveName(hash)), archive)
    const none = { roots: [], packages: [] }
    const receipt = retainPluginReleaseMedia(work, data, { schemaVersion: 1, indexSha256: hash,
      consumers: { platform: none, management: none, [`business:${agent}`]: { roots: [name], packages: [name] } },
      packages: [{ name, version, sha256: hash, bytes: archive.length, domain: 'business', commit: 'a'.repeat(40) }] })!
    return `sha256:${createHash('sha256').update(readFileSync(join(data, receipt))).digest('hex')}`
  } finally { scratch.close() }
}

test('私有业务实例停用缺依赖的可选插件，保留其余插件及原生会话', async t => {
  const { registerCleanup, mark, signal } = resilienceFixture(t)
  mark('fixture')
  const root = mkdtempSync(join(tmpdir(), 'hep-resilience-plugins-'))
  const { data, business, program, home, managerWorkspace } = resilienceWorkspacePaths(root, sourceWorkspace)
  const agentId = 'zz-test-resilience', entry = join(program, 'apps/cli/hep')
  const agent = join(business, 'agents', agentId)
  const nativePaths = nativeStandalonePaths('web', 'dsh-home')
  const managed = join(agent, nativePaths.plugins)
  const bundlePackage = '@hep-business/' + agentId
  const mountedBundle = '/var/lib/dsh/' + nativePaths.bundle.slice(nativePaths.home.length + 1)
  const workspace = `workspace-resilience-plugins-${randomUUID()}`
  const name = 'resilience-plugins-' + randomUUID().slice(0, 8)
  const shadow = name + '-control'
  const postgres = corePostgresPaths(data, workspace)
  const postgresImage = corePostgresImage(postgres, process.env.HEP_TEST_POSTGRES_IMAGE)
  t.diagnostic(`隔离项目 ${postgres.project}，业务实例 ${name}`)
  let postgresAllocated = false, registryReady = false
  const env: NodeJS.ProcessEnv = { ...process.env, HEP_ROOT: program, HARNESS_ASSET_ROOT: data, HARNESS_PROGRAM_ROOT: program, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HEP_DATA_ROOT: data, HARNESS_MANAGER_DSH_HOME: home, HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace, DSH_TELEMETRY_DISABLED: '1' }
  delete env.HEP_DATABASE_URL_FILE
  let commandDeadline = performance.now() + optionalPluginScenarioTimeoutMs
  let cleanup = false
  function run(executable: string, args: string[], timeout = 20_000) {
    if (!cleanup) signal.throwIfAborted()
    const remaining = Math.ceil(commandDeadline - performance.now())
    assert.ok(remaining > 0, '隔离插件验证操作超时')
    return spawnSync(executable, args, { env, cwd: program, encoding: 'utf8', timeout: Math.min(timeout, remaining) })
  }
  function checked(result: ReturnType<typeof run>, label: string) {
    if (result.error) throw new Error(`${label}：${result.error.message}`, { cause: result.error })
    const output = result.stderr.trim()
    const detail = output.split('\n').findLast(line => line.startsWith('dsh-dev failed:')) ?? output.slice(-1200)
    assert.equal(result.status, 0, `${label}：${detail || result.signal || '子命令没有返回错误详情'}`)
    return result.stdout.trim()
  }
  const instance = (args: string[], timeout = resilienceControlCommandTimeoutMs) => run(entry, ['instance', '--repo', data, ...args], timeout)
  const docker = (...args: string[]) => run('docker', args)
  function scopedContainers(target = name) {
    return checked(docker('ps', '-aq', '--filter', `label=io.hep.workspace=${workspace}`, '--filter', `label=io.hep.instance=${target}`), '查询本次容器')
  }
  registerCleanup(async () => {
    cleanup = true
    commandDeadline = performance.now() + optionalPluginCleanupTimeoutMs
    try {
      for (const target of [name, shadow]) {
        const registration = registryReady ? await readInstanceRegistration(program, data, target) : undefined
        if (registration) {
          assert.equal(registration.workspace_id, workspace)
          assert.match(registration.instance_id, /^[a-f0-9]{32}$/)
          checked(instance(['delete', target, '--evaluation-cleanup', '--expected-instance-id', registration.instance_id], 125_000), '清理隔离实例及派生卷')
        }
        assert.equal(scopedContainers(target), '', '本次容器必须已清理')
      }
      if (registryReady) {
        const references = JSON.parse(checked(run(join(program, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), ['runtime-image-sync',
          '--program-root', program, '--data-root', data], 125_000), '清理隔离实例的镜像引用'))
        assert.deepEqual(references.protected_image_ids, [])
        assert.deepEqual(references.warnings, [])
      }
    } finally {
      if (postgresAllocated) {
        purgeCorePostgres(postgres, postgresImage)
        assert.deepEqual(corePostgresResources(postgres), { containers: [], volumes: [] })
      }
    }
    rmSync(root, { recursive: true, force: true })
  })
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o755 })
    writeFileSync(file, content, { mode: 0o644 })
  }
  const json = (file: string, value: unknown) => write(file, JSON.stringify(value) + '\n')
  function commit(path: string) {
    const git = (...args: string[]) => checked(run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', path, ...args]), '写入私有夹具')
    if (!existsSync(join(path, '.git'))) git('init', '-b', 'main')
    git('add', '.')
    git('-c', 'user.name=Resilience fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '更新私有验收夹具')
    return git('rev-parse', 'HEAD')
  }

  prepareResilienceWorkspace(root, sourceProgram)
  linkNativeManagementPackagePeers(program)
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  const tag = env.HARNESS_TEST_DSH_IMAGE || standardImage({ adapter, platform: `linux/${arch}` }).local_image_tag
  const [image] = JSON.parse(checked(docker('image', 'inspect', tag), '本机标准镜像'))
  const fingerprint = image.Config.Labels['org.harness-engineering-platform.dsh.image-build-fingerprint']
  assert.ok(fingerprint && image.Os === 'linux' && image.Architecture === arch)

  json(join(data, 'workspace.json'), { schemaVersion: 1, id: workspace })
  json(join(data, 'config/repositories.json'), { schemaVersion: 1, repositories: [{ id: 'business-agents', path: business }] })
  const assistantPath = '/resilience/assistant/', sites = join(data, 'config/sites.json')
  json(sites, { platform: '/hep/', assistant: assistantPath })
  chmodSync(sites, 0o640)
  const initialSites = statSync(sites)
  const defaults = yaml.load(readFileSync(join(adapter, 'runtime-model.patch.yml'), 'utf8')).find((row: { id: string }) => row.id === 'agent-default-model').config
  json(join(data, 'config/business-model-default.json'), { schema_version: '1.2', default: defaults })
  const businessSource = resilienceWorkspacePaths(sourceWorkspace).business
  for (const path of [assetContractPath, currentHarnessContractPath]) {
    const assetSchema = checked(run('git', ['-C', businessSource, 'show', 'HEAD:' + path]), '读取业务仓已提交的资产合同')
    write(join(business, path), assetSchema + '\n')
  }
  write(join(business, 'manifest.yaml'), yaml.dump({ schema_version: 1, agents: [
    { agent_id: agentId, path: `agents/${agentId}`, status: 'active', evaluation_path: `agents/${agentId}/evaluation.md` },
  ] }))
  write(join(agent, 'harness.yaml'), yaml.dump({ schema_version: '3.0', agent: { id: agentId, name: '插件隔离验收', retention: 'ephemeral' },
    loadable_assets: { home: nativePaths.home, profile: 'web', preset_id: agentId }, credential_environment_keys: [] }))
  write(join(agent, 'evaluation.md'), '# 私有验收\n\n#### U-FIXTURE-001 状态\n**用户输入**\n> 读取插件状态。\n**预期**\n显示固定状态。\n')
  write(join(agent, nativePaths.home, 'AGENTS.md'), '# 私有验收\n\n只读取本地固定数据。\n')
  json(join(agent, nativePaths.profileManifest), {
    name: 'dsh-profile-web', private: true, dependencies: { [bundlePackage]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', bundlePackage], patchReload: 'startup' } },
  })
  json(join(agent, nativePaths.bundleManifest), {
    name: bundlePackage, private: true, type: 'module', dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  write(join(agent, nativePaths.profilePatch), '[]\n')
  write(join(agent, nativePaths.presets, agentId, 'agent.cordis.yml'), yaml.dump([
    { id: 'persona', name: '/opt/dsh/packages/preset/persona/lib/index.js', config: { prefix: '只读取本地固定数据。' } },
  ]))
  const loaderPath = (plugin: string) => `${mountedBundle}/plugins/${plugin}/index.mjs`
  write(join(agent, nativePaths.bundlePatch), yaml.dump([
    { id: 'agent-preset-registry', config: { default: agentId } },
    { insert: [{ id: 'fixture-preset', name: '@deepseek-ai/dsh-agent-preset', config: { id: agentId, plugins: [
      { id: 'fixture-harness', name: 'cordis:include', config: { path: `${mountedBundle}/presets/${agentId}/agent.cordis.yml` } },
    ] } }, ...['available', 'no-dependency', 'apply-error'].map(id => ({ id, name: loaderPath(id) }))] },
  ]))
  write(join(managed, 'available/index.mjs'), `export const name = 'fixture-available'; export const inject = ['connection'];
export function apply(ctx) { ctx.connection.fetch.register({ path: '/api/hep-fixture/status', methods: ['GET'],
  requestBody: 'buffered', fetch: async () => Response.json({value: 'ready', dotenv: process.env.HEP_FIXTURE_PROJECT_ENV ?? null}) }); }\n`)
  const packageFile = join(managed, 'no-dependency/package.json')
  const dependencies = { 'hep-fixture-missing-package': '^1.0.0' }
  json(packageFile, { hep: { required: false }, dependencies })
  write(join(managed, 'no-dependency/index.mjs'), 'import "hep-fixture-missing-package"; export function apply() {}\n')
  const applyPackage = join(managed, 'apply-error/package.json')
  json(applyPackage, { hep: { required: false } })
  write(join(managed, 'apply-error/index.mjs'), 'export function apply() { throw new Error("私有测试的模拟启动故障") }\n')
  for (const path of [data, business]) write(join(path, '.gitignore'), '.hep/state/\n')
  commit(data)
  const initialSource = commit(business)

  postgresAllocated = true
  mark('database-init')
  const initialized = await initializeCorePostgres(program, data, postgresImage)
  assert.equal(initialized.location, 'local')
  assert.equal(initialized.status.state, 'ready')
  assert.equal((await activateFreshDatabase(program, data, postgresImage)).status, 'activated')
  registryReady = true
  assert.equal(await readInstanceRegistration(program, data, name), null)

  const launch = ['--mode', 'eval',
    '--unsafe-no-auth', '--skip-testing-notice', '--image-tag', tag, '--image-id', image.Id,
    '--image-fingerprint', fingerprint, '--image-platform', `${image.Os}/${image.Architecture}`]
  const launchFor = (target: string, commit: string, ...args: string[]) => ['up', '--source', `business:${agentId}@${commit}`, '--name', target, ...launch, ...args]
  const launchAt = (commit: string, ...args: string[]) => launchFor(name, commit, ...args)
  mark('optional-failure-isolation')
  const initial = JSON.parse(checked(instance(launchAt(initialSource), instanceStartupTimeoutMs), '启动含可选故障的实例'))
  assert.equal(initial.source_ref, `git:${initialSource}`)
  assert.equal(initial.dsh_running, true)
  const instanceRoot = join(data, '.hep/state/instances')
  assert.equal(initial.state_dir, join(instanceRoot, name))
  assert.equal(initial.workspace_path, '/work/project')
  assert.deepEqual(inspectLayout(root).issues, [])
  assert.equal(initial.asset_status.status, 'current')
  const pluginRows = initial.asset_status.loaded.unavailable_plugins
  assert.deepEqual(pluginRows.map((plugin: { id: string }) => plugin.id).sort(), ['apply-error', 'no-dependency'])
  assert.match(pluginRows.find((plugin: { id: string }) => plugin.id === 'no-dependency').reason, /缺少依赖/)
  assert.match(pluginRows.find((plugin: { id: string }) => plugin.id === 'apply-error').reason, /装载失败/)
  const base = new URL(initial.base_url)
  assert.equal(base.pathname, assistantPath)
  const mounts = JSON.parse(checked(docker('inspect', '--format', '{{json .Mounts}}', initial.container_name), '核对站点装载'))
  assert.ok(mounts.every((mount: { Destination: string }) => mount.Destination !== '/opt/harness-config/sites.json'))
  const healthyPlugin = (dotenv: string | null = 'loaded') => {
    // 每次独立连接，避免同步 CLI 阻塞后复用已过期的空闲套接字。
    const response = run('curl', ['--noproxy', '*', '--silent', '--show-error', '--fail', '--max-time', '8',
      '--header', `Origin: ${base.origin}`, new URL('api/hep-fixture/status', base).href], 10_000)
    assert.deepEqual(JSON.parse(checked(response, '读取健康插件状态')), { value: 'ready', dotenv })
  }
  healthyPlugin(null)
  const native = async (method: string, args: object) => {
    const rpcId = randomUUID()
    const response = await fetch(new URL('api/' + method, base), { method: 'POST', headers: {
      origin: base.origin, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.rpcId, rpcId)
    assert.equal(body.result.ok, true)
    return body.result.value
  }
  mark('native-session')
  const selected = await native('workspace/create', { request: { path: initial.workspace_path } })
  const session = await native('session/create', { request: { workspaceId: selected.workspace.workspaceId, agentPreset: agentId } })
  assert.ok(session.sessionId, '原生会话可创建')
  t.diagnostic('两项可选插件故障均有实际装载回执，健康插件返回固定值，原生会话可创建')
  const list = JSON.parse(checked(instance(['ps', '--all']), '读取实例详情'))
  const row = list.instances.find((item: { name: string }) => item.name === name)
  assert.deepEqual(row.asset_status.loaded.unavailable_plugins, pluginRows)
  // 发布预览与应用共用来源解析、资产校验与插件组合准备。
  const previewRelease = (args: string[], label: string) => {
    const started = performance.now()
    mark('plugin-preview')
    const result = checked(instance([...args, '--dry-run'], instanceStartupTimeoutMs), label)
    t.diagnostic(`${label}耗时 ${Math.round(performance.now() - started)} ms`)
    return JSON.parse(result)
  }
  const releaseCommand = (release: string) => {
    const args = ['reload', name, '--plugin-release', release]
    const preview = previewRelease(args, '预览托管发布插件')
    return [...args, '--expected-asset-digest', preview.current_asset_digest,
      '--expected-generation-digest', preview.generation_digest, '--expected-plugin-profile', preview.plugin_profile.expected]
  }
  const switchRelease = (release: string) => {
    mark('plugin-apply-request')
    const receipt = JSON.parse(checked(instance(releaseCommand(release), instanceStartupTimeoutMs), '应用托管发布插件'))
    const { loaded, plugin_profile: profile } = receipt.asset_status
    if (release === 'none') assert.equal(profile, undefined)
    else assert.deepEqual([profile?.status, profile?.release, profile?.generation], ['active', release, loaded.plugin_generation])
    assert.equal(receipt.base_url, base.href)
    t.diagnostic(`目标 ${name} 的原生装载已核对，插件发布批次 ${release}`)
    return loaded.plugin_generation
  }
  const assertPackageVersion = (version?: string, target = base) => {
    // 实例替换后使用独立连接读回当前容器。
    const response = checked(run('curl', ['--noproxy', '*', '--silent', '--show-error', '--max-time', '8', '--write-out', '\n%{response_code}',
      '--header', `Origin: ${target.origin}`, new URL('api/hep-release-fixture/status', target).href], 10_000), '读取实际加载的插件响应')
    const separator = response.lastIndexOf('\n')
    assert.equal(response.slice(separator + 1), version ? '200' : '404', response)
    if (version) assert.deepEqual(JSON.parse(response.slice(0, separator)), { version })
  }
  const first = retainFixturePlugin(data, agentId, '1.0.0')
  const second = retainFixturePlugin(data, agentId, '2.0.0')
  const third = retainFixturePlugin(data, agentId, '3.0.0')
  write(join(initial.state_dir, 'project-workspace/.env'), [
    'HEP_FIXTURE_PROJECT_ENV=loaded', 'HARNESS_WEB_BASE_PATH=/ignored/',
    'HARNESS_BUSINESS_AGENT_ID=ignored-agent', 'HARNESS_BUSINESS_INSTANCE_ID=ignored-instance',
  ].join('\n') + '\n')
  const originalRelease = switchRelease(first)
  assert.match(originalRelease, /^[a-f0-9]{64}$/u)
  healthyPlugin()
  assertPackageVersion('1.0.0')
  const shadowCommand = launchFor(shadow, initialSource, '--plugin-release', second)
  const shadowPreview = previewRelease(shadowCommand, '预览未选实例的初始发布批次')
  mark('second-instance')
  const shadowLaunch = JSON.parse(checked(instance([...shadowCommand, '--expected-plugin-profile', shadowPreview.plugin_profile.expected],
    instanceStartupTimeoutMs), '启动使用同一插件不同版本的第二个实例'))
  const shadowBase = new URL(shadowLaunch.base_url), shadowContainer = scopedContainers(shadow)
  assert.equal(shadowLaunch.asset_status.plugin_profile.release, second)
  assert.notEqual(shadowLaunch.asset_status.loaded.plugin_generation, originalRelease)
  assertPackageVersion('2.0.0', shadowBase)
  const updatedRelease = switchRelease(third)
  assert.notEqual(updatedRelease, originalRelease)
  assertPackageVersion('3.0.0')
  const duplicate = retainFixturePlugin(data, agentId, '4.0.0', { entryId: 'fixture-preset' })
  const running = scopedContainers()
  mark('duplicate-rejection')
  const refused = instance(releaseCommand(duplicate), instanceStartupTimeoutMs)
  assert.ifError(refused.error)
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /重复登记 Cordis 条目/u)
  assert.equal(scopedContainers(), running)
  assertPackageVersion('3.0.0')
  const taskFile = join(initial.state_dir, 'project-workspace/rollback-fixture.txt')
  writeFileSync(taskFile, '已完成的任务输出\n')
  const failing = retainFixturePlugin(data, agentId, '5.0.0', { failsApply: true })
  mark('rollback-request')
  const restored = instance(releaseCommand(failing), instanceStartupTimeoutMs)
  assert.ifError(restored.error)
  assert.notEqual(restored.status, 0)
  assert.match(restored.stderr, /必要发布插件条目未成功启动：fixture-released/u)
  assert.match(restored.stderr, /上一发布批次已恢复并核对/u)
  assert.notEqual(scopedContainers(), running)
  assert.equal(scopedContainers(shadow), shadowContainer)
  assertPackageVersion('3.0.0')
  assertPackageVersion('2.0.0', shadowBase)
  mark('rollback-readback')
  const afterRecovery = await readInstanceRegistration(program, data, name)
  assert.equal(afterRecovery?.asset_reload_attempt?.recovery, 'verified')
  assert.equal(afterRecovery?.published_plugin_profile?.release, third)
  assert.equal(afterRecovery?.asset_load?.plugin_generation, updatedRelease)
  assert.equal(afterRecovery?.home_directory, initial.home_directory ?? join(initial.state_dir, 'dsh-home'))
  assert.equal(readFileSync(taskFile, 'utf8'), '已完成的任务输出\n')
  t.diagnostic('候选插件启动失败后，原发布批次、HOME、选装代次和未选实例均已读回')
  assert.equal(switchRelease(first), originalRelease)
  assertPackageVersion('1.0.0')
  assert.equal(switchRelease('none'), undefined)
  assertPackageVersion()
  assert.equal(scopedContainers(shadow), shadowContainer)
  assertPackageVersion('2.0.0', shadowBase)
  assert.deepEqual(inspectLayout(root).issues, [])
  healthyPlugin()
  t.diagnostic('托管发布插件按目标切换版本、回退与清除，真实 HTTP 响应和装载代次一致')
  const before = scopedContainers()
  assert.ok(before)
  const configuration = checked(docker('inspect', '--format', '{"healthcheck":{{json .Config.Healthcheck}},"log":{{json .HostConfig.LogConfig}}}', initial.container_name), '核对本次容器健康和日志配置')
  t.diagnostic(`业务容器配置 ${configuration}`)

  json(packageFile, { dependencies })
  const missingSource = commit(business)
  mark('required-dependency')
  const missing = instance(launchAt(missingSource, '--replace'), 60_000)
  assert.ifError(missing.error)
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /hep-fixture-missing-package/)
  assert.equal(scopedContainers(), before, '必要依赖预检失败时保留旧容器')
  assert.equal(checked(docker('inspect', '--format', '{{.State.Running}}', initial.container_name), '核对旧容器状态'), 'true')
  healthyPlugin()
  t.diagnostic('必要依赖缺失在替换预检被拒绝，原容器及健康插件仍可用')

  json(packageFile, { hep: { required: false }, dependencies })
  json(applyPackage, { hep: { required: true } })
  const invalidSource = commit(business)
  mark('required-start')
  const failed = instance(launchAt(invalidSource, '--replace'), instanceStartupTimeoutMs)
  assert.ifError(failed.error)
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /必要插件 .*apply-error.*装载失败/)
  mark('instance-readback')
  const final = JSON.parse(checked(instance(['ps', '--all']), '查询失败实例'))
  assert.notEqual(final.instances.find((item: { name: string }) => item.name === name)?.state, 'running')
  const finalSites = statSync(sites)
  assert.deepEqual([finalSites.ino, finalSites.uid, finalSites.gid, finalSites.mode],
    [initialSites.ino, initialSites.uid, initialSites.gid, initialSites.mode])
  t.diagnostic('必要插件装载异常时，启动失败且实例不报告为运行中')
})
