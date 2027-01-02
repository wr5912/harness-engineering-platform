import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { temporaryDirectory } from '../../../../tests/support/testkit.mts'
import { managedPluginDependencies, verifyFixedBusinessRuntimeImage, verifyLegacyMcpClosure } from './evaluation-execution-plugins.mts'
import { apply as applyJudgeGuard } from './evaluation-judge-guard.mjs'
import { managedInstanceEnvironment, managedLaunchComposeEnvironment } from './managed-instance-environment.mts'
import { prepareManagedWebProfile, renderManagedLaunch } from './managed-launch-assembly.mts'
import { validateAnalysisWorkspace } from './managed-launch-workspace.mts'
import { analysisModelPolicy, requiredEnvNames } from './run-record-policy.mts'
import { bindRuntimeBundle } from './runtime-bundle.mts'

const adapter = import.meta.dirname, program = resolve(adapter, '../../../..')
const { load } = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const evaluationPatch = '/opt/dsh-adapter/evaluation-registry.patch.yml'
const runId = 'run-00000000-0000-4000-8000-000000000000'
const image = 'sha256:' + 'c'.repeat(64)
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const put = (path, value, options) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value, options) }

function dependencyFixture(t) {
  const root = temporaryDirectory(t, 'hep-evaluation-contract-'), bin = join(root, 'bin'), managed = join(root, 'managed')
  const calls = join(root, 'calls.jsonl'), response = join(root, 'response.json'), failure = join(root, 'failed')
  const container = 'b'.repeat(64)
  put(join(bin, 'docker'), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, input: readFileSync(0, 'utf8'),
  dockerHost: process.env.DOCKER_HOST, dockerContext: process.env.DOCKER_CONTEXT }) + '\\n')
if (args[0] === 'container') {
  if (args[1] === 'ls') console.log(${JSON.stringify(container)})
  process.exit(0)
}
if (existsSync(${JSON.stringify(failure)})) {
  console.error('模拟探针退出失败')
  process.exit(1)
}
process.stdout.write(readFileSync(${JSON.stringify(response)}, 'utf8'))
`, { mode: 0o700 })
  t.mock.property(process, 'env', { PATH: bin + ':' + process.env.PATH, HOME: root,
    DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock'), DOCKER_CONTEXT: 'ambient-test-context' })
  const contract = { managed, asset_root: root }, recorded = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : []
  return { root, managed, contract, container, recorded, probe: options => managedPluginDependencies(contract, image, options),
    fail: () => put(failure, ''),
    reply: value => put(response, JSON.stringify(value)),
    plugin: (name, value) => put(join(managed, name, 'package.json'), JSON.stringify(value)) }
}

function checkImageProbe({ args, input }, module = true) {
  for (const [name, value] of [['--network', 'none'], ['--pull', 'never'], ['--entrypoint', 'node'], ['--cap-drop', 'ALL']]) {
    assert.equal(args[args.indexOf(name) + 1], value)
  }
  for (const flag of ['--interactive', '--read-only', 'no-new-privileges', image]) assert.ok(args.includes(flag))
  for (const flag of ['--mount', '-v', '--volume']) assert.ok(!args.includes(flag))
  assert.equal(args[args.indexOf('--input-type=module') + 1], '-')
  const source = /data:text\/javascript;base64,([A-Za-z0-9+/=]+)"/.exec(input)?.[1]
  if (module) assert.deepEqual(Buffer.from(source, 'base64'), readFileSync(join(adapter, 'runtime-packages.mjs')))
  else assert.equal(source, undefined)
}

test('标准 Runtime 依赖探针在镜像内读取依赖并保留失败归属', t => {
  const f = dependencyFixture(t)
  f.plugin('dsh-voice-hub', { dependencies: { 'pinyin-pro': '^3.29.4', 'sherpa-onnx-node': '^1.13.6' } })
  f.reply({ 'dsh-voice-hub': [] })
  assert.deepEqual(f.probe(), [])
  const [call] = f.recorded()
  checkImageProbe(call)
  assert.match(call.input, /runtimeInstallationClosure\(\)/)
  assert.deepEqual(JSON.parse(call.args.at(-1)), { 'dsh-voice-hub': { 'pinyin-pro': '^3.29.4', 'sherpa-onnx-node': '^1.13.6' } })
  assert.equal(existsSync(join(f.managed, 'dsh-voice-hub/node_modules')), false)
  f.reply({})
  assert.throws(() => f.probe(), /标准 Runtime 插件依赖回执无效/)
  f.reply({ 'dsh-voice-hub': ['pinyin-pro（要求 ^3.29.4，实际 3.0.0）'] })
  assert.throws(() => f.probe(), error => ['dsh-voice-hub/package.json', 'pinyin-pro（要求 ^3.29.4，实际 3.0.0）', image].every(value => error.message.includes(value)))
})

test('Runtime 探针失败时按工作区和探针名称核对只属于本次的容器', t => {
  const f = dependencyFixture(t)
  f.plugin('voice', { dependencies: { 'pinyin-pro': '^3.29.4' } })
  f.fail()
  assert.throws(() => f.probe(), /模拟探针退出失败/)
  const calls = f.recorded()
  for (const call of calls) {
    assert.equal(call.dockerHost, 'unix://' + join(f.root, 'no-docker.sock'))
    assert.equal(call.dockerContext, undefined)
  }
  const [start, inspect, cleanup] = calls.map(call => call.args)
  const name = start[start.indexOf('--name') + 1]
  const workspace = start.filter(arg => arg.startsWith('io.hep.workspace='))
  assert.equal(workspace.length, 1)
  assert.match(name, /^hep-probe-[a-f0-9-]+$/)
  assert.deepEqual(inspect, ['container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', 'name=^/' + name + '$',
    '--filter', 'label=' + workspace[0], '--filter', 'label=io.hep.component=probe', '--filter', 'label=io.hep.retention=ephemeral'])
  assert.deepEqual(cleanup, ['container', 'rm', '--force', '--volumes', f.container])
})

test('固定业务宿主制品由目标镜像的原生 DSH 判定兼容性', t => {
  const f = dependencyFixture(t), program = join(f.root, 'plugin-output')
  const host = 'business/packages/hep-business-runtime'
  const manifest = { name: '@harness-engineering-platform/hep-business-runtime', version: '0.1.0',
    peerDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' } }
  put(join(program, 'business/runtime-layout.json'), '{"schemaVersion":1,"layout":"independent-packages"}')
  put(join(program, host, 'package.json'), JSON.stringify(manifest))
  put(join(program, host, 'lib/index.js'), 'export {}\n')
  const fixed = bindRuntimeBundle(f.root, program, { control: false, feedback: false, mcp: false }, undefined, true)
  verifyFixedBusinessRuntimeImage(f.root, 'current', image)
  assert.equal(f.recorded().length, 0)
  f.reply({ runtimeVersion: '0.4.0-rc.1', requirements: manifest.peerDependencies })
  assert.throws(() => verifyFixedBusinessRuntimeImage(f.root, fixed.sha256, image), /DSH 0\.4\.0-rc\.1 不兼容.*--business-runtime-bundle current/)
  const [call] = f.recorded()
  checkImageProbe(call, false)
  assert.match(call.input, /evaluatePluginCompatibility/)
  assert.deepEqual(JSON.parse(call.args.at(-1)), manifest)
  f.reply(null)
  assert.doesNotThrow(() => verifyFixedBusinessRuntimeImage(f.root, fixed.sha256, image))
})

test('固定来源的 MCP 依赖预检复用镜像内安装闭包', t => {
  const f = dependencyFixture(t)
  put(join(f.managed, 'mcp-manager/index.mjs'), "runtimeRequire('@modelcontextprotocol/node')\n", { mode: 0o600 })
  const contract = { ...f.contract, source_ref: 'git:' + 'a'.repeat(40) }
  f.reply([])
  assert.doesNotThrow(() => verifyLegacyMcpClosure(contract, image))
  const [call] = f.recorded()
  checkImageProbe(call)
  assert.match(call.input, /runtimePackages\.installationClosure/)
  assert.equal(call.args.at(-1), '@modelcontextprotocol/node')
  f.reply(['@modelcontextprotocol/node:toNodeHandler'])
  assert.throws(() => verifyLegacyMcpClosure(contract, image), /无法加载固定来源.*toNodeHandler/)
})

test('缺失必需依赖拒绝启动，宿主目录和参数均不能替代标准镜像', t => {
  const f = dependencyFixture(t), modules = join(f.managed, 'voice/node_modules')
  f.plugin('voice', { dependencies: { '@deepseek-ai/schemastery': '^3', ws: '^8' } })
  f.reply({ voice: ['ws（要求 ^8，实际 缺失）'] })
  assert.throws(() => f.probe(), /运行依赖不满足.*ws/)
  mkdirSync(join(modules, 'ws'), { recursive: true })
  assert.throws(() => f.probe(), /宿主 node_modules/)
  rmSync(modules, { recursive: true })
  assert.throws(() => f.probe({ externalModules: join(f.root, 'external') }), /标准 Runtime/)
  assert.equal(f.recorded().length, 1)
  f.reply({ voice: [] })
  assert.deepEqual(f.probe(), [])
  assert.throws(() => f.probe({ externalModules: join(f.root, 'external') }), /标准 Runtime/)
  assert.equal(f.recorded().length, 2)
})

test('可选插件缺少依赖仅投影禁用声明，升级为必需时拒绝', t => {
  const f = dependencyFixture(t), patch = join(f.managed, 'main.patch.yml')
  const original = '- insert:\n    - {id: extra-display, name: ./extra-display/index.js}\n    - {id: required-display, name: /opt/dsh-managed/required.js}\n'
  put(patch, original)
  f.plugin('extra-display', { hep: { required: false }, dependencies: { 'hep-fixture-missing': '^1' } })
  f.reply({ 'extra-display': ['hep-fixture-missing（要求 ^1，实际 缺失）'] })
  const optional = f.probe()
  assert.deepEqual(optional.map(item => item.id), ['extra-display'])
  assert.match(optional[0].reason, /hep-fixture-missing/)
  const profile = join(f.managed, 'web-profile.package.json')
  put(profile, '{"dsh":{"profile":{"bundles":[]}}}\n')
  const projection = prepareManagedWebProfile({ repository: f.root, directory: join(f.root, 'instance'),
    contract: { ...f.contract, patch: '/opt/dsh-managed/main.patch.yml', profile_manifest: profile, optional_managed_plugins: optional } })
  assert.deepEqual(load(readFileSync(projection.paths.runtime_managed_patch, 'utf8'))[0].insert, [
    { id: 'extra-display', name: '/opt/dsh-managed/extra-display/index.js', disabled: true },
    { id: 'required-display', name: '/opt/dsh-managed/required.js' },
  ])
  assert.equal(readFileSync(patch, 'utf8'), original)
  f.plugin('extra-display', { dependencies: { 'hep-fixture-missing': '^1' } })
  assert.throws(() => f.probe(), /运行依赖不满足.*hep-fixture-missing/)
})

function inputs(repository, analysis) {
  const name = 'zz-test-eval-probe', directory = join(repository, 'state'), project = 'dsh-dev-' + name
  return { repository, directory, name, project, mode: 'verification', port: 3081, basePath: '/assistant/', analysis,
    runtimeEnvNames: [], profile: { scheduleCompatible: false }, contract: { preset_id: 'selected-fixture', image: { local_image_tag: 'fixture' },
      workspace: join(repository, 'source'), managed: join(repository, 'managed'), presets: join(repository, 'presets'),
      patch: '/opt/dsh-managed/main.patch.yml', evaluation_patch: evaluationPatch } }
}

test('被测启动模板与镜像只读挂载适配器，源码获得零判分材料', t => {
  const repository = temporaryDirectory(t, 'hep-evaluation-contract-')
  const template = readFileSync(join(adapter, 'verification.compose.yaml'), 'utf8')
  const dockerfile = readFileSync(join(adapter, 'Dockerfile'), 'utf8')
  const render = renderManagedLaunch(inputs(repository)), compose = load(render)
  assert.doesNotMatch(template, /security-operations-expert|EXP-security-operations-expert-001/)
  assert.doesNotMatch(render, /\/work\/(?:reference|eval-input)(?:\s|$)|DSH_REFERENCE_HOST|DSH_MANAGED_PATCH_OVERLAY/)
  for (const name of ['verify-load.mjs', 'tree-digest.mjs', 'prepare-verification-home.mjs', 'runtime-packages.mjs']) {
    assert.doesNotMatch(dockerfile, new RegExp('/opt/dsh-adapter/' + name.replaceAll('.', '\\.')))
  }
  assert.match(dockerfile, /RUN mkdir -p \/opt\/dsh-adapter/)
  assert.doesNotMatch(render, /COPY --chown=node:node verify-load\.mjs/)
  for (const service of Object.values(compose.services)) {
    assert.ok(service.volumes.some(mount => mount.target === '/opt/dsh-adapter' && mount.read_only))
  }
  const request = inputs(repository)
  const launch = managedLaunchComposeEnvironment({ ...request, program, resolvedEnvironment: true })
  assert.equal(launch.DSH_ADAPTER_HOST, adapter)
  assert.equal(launch.DSH_WORKSPACE_HOST, request.contract.workspace)
  assert.equal(launch.DSH_WORKSPACE_PATH, '/work/harness/workspace')
  assert.throws(() => managedLaunchComposeEnvironment({ ...request, program, resolvedEnvironment: true,
    contract: { ...request.contract, preset_id: null } }), /所选来源未声明可解析的 preset ID/)
  for (const key of ['DSH_DEV_TARGET_HOST', 'DSH_MANAGED_PATCH_OVERLAY', 'DSH_REFERENCE_HOST']) assert.equal(launch[key], undefined)
  const historical = { directory: request.directory, project: request.project, file: join(request.directory, 'compose.yaml'),
    manifest: { name: request.name, mounts: { workspace: request.contract.workspace } } }
  assert.equal(managedInstanceEnvironment(program, historical).DSH_WORKSPACE_PATH, '/work/harness/workspace')
})

test('评审跳过运行时插入的上下文并保留输入和原生拒绝', async () => {
  const hooks = new Map()
  const on = (event, handler) => hooks.set(event, handler)
  applyJudgeGuard({ on })
  hooks.get('agent/created')({ agent: { ctx: { on, tools: { restrict() {}, guard() {} } } } })

  const user = { source: { kind: 'user' }, content: '评测输入' }
  const decision = { kind: 'enter', messages: [
    user, { source: { kind: 'skill-catalog' } }, { source: { kind: 'runtime-context' } },
  ] }
  const preStep = hooks.get('agent/pre-step')
  assert.deepEqual(await preStep({}, async () => decision), { ...decision, messages: [user] })
  const denied = { kind: 'reject', reason: '原生拒绝' }
  assert.equal(await preStep({}, async () => denied), denied)

  const persona = load(readFileSync(join(adapter, 'evaluation-presets/evaluation-judge/agent.cordis.yml'), 'utf8'))[0].config
  assert.equal(persona.complete, true)
  assert.equal(persona.includeRuntimeContext, false)
})

test('归因只挂载实际当前 Run 和评测 Patch，来源工作区、Preset 和管理资产均缺席', t => {
  const repository = temporaryDirectory(t, 'hep-evaluation-contract-')
  const run = join(repository, 'evolution/runs', runId)
  mkdirSync(run, { recursive: true })
  const selected = validateAnalysisWorkspace(run, repository), request = inputs(repository, selected)
  assert.equal(selected, run)
  const rendered = renderManagedLaunch(request), runtime = load(rendered).services.dsh
  assert.equal(runtime.working_dir, '/work/evaluation-run')
  assert.ok(runtime.volumes.some(mount => mount.target === '/work/evaluation-run' && mount.read_only))
  assert.match(rendered, /\$\{DSH_EVALUATION_PATCH/)
  assert.doesNotMatch(rendered, /\$\{DSH_(?:WORKSPACE_HOST|PRESETS_HOST|MANAGED_HOST|MANAGED_PATCH)|\/work\/harness\/workspace|\/opt\/dsh-(?:presets|managed)/)
  const patch = readFileSync(join(adapter, 'evaluation-registry.patch.yml'), 'utf8')
  for (const tool of ['tool-fs', 'tool-fs-search']) assert.match(patch, new RegExp('- id: ' + tool + '\\n  disabled: false'))
  for (const preset of ['preset-evaluation-judge', 'preset-scenario-analysis']) assert.ok(patch.includes('- id: ' + preset))
  const persona = load(readFileSync(join(adapter, 'evaluation-presets/scenario-analysis/agent.cordis.yml'), 'utf8'))[0].config
  assert.equal(persona.complete, true)
  assert.equal(persona.includeRuntimeContext, false)
  const launch = managedLaunchComposeEnvironment({ ...request, program, resolvedEnvironment: true })
  assert.equal(launch.DSH_ANALYSIS_WORKSPACE_HOST, run)
  assert.equal(launch.DSH_EVAL_TARGET_PRESET, 'scenario-analysis')
  assert.equal(launch.DSH_EVALUATION_PATCH, evaluationPatch)
  for (const key of ['DSH_WORKSPACE_HOST', 'DSH_PRESETS_HOST', 'DSH_MANAGED_HOST', 'DSH_MANAGED_PATCH']) assert.equal(launch[key], undefined)
  assert.deepEqual(requiredEnvNames(request.contract, run), ['DEEPSEEK_API_KEY'])
  assert.deepEqual(requiredEnvNames({ ...request.contract, model_policy: analysisModelPolicy('fixture') }, run), ['DEEPSEEK_API_KEY'])
  const review = analysisModelPolicy('fixture', { credential_refs: ['FIXTURE_REVIEW_KEY'] })
  assert.deepEqual(requiredEnvNames({ ...request.contract, model_policy: review }, run), ['FIXTURE_REVIEW_KEY'])
  symlinkSync(repository, join(run, 'symlink'))
  assert.throws(() => validateAnalysisWorkspace(run, repository), /不得包含符号链接/)
})

test('归因目录拒绝退役 Experiment、额外层级、无效身份与无登记的别名', t => {
  const root = temporaryDirectory(t, 'hep-evaluation-contract-'), repository = join(root, 'data')
  const relative = join('evolution/runs', runId), run = join(repository, relative)
  const staging = join(repository, '.hep/state/evaluation-staging', runId)
  const previous = join(root, 'previous-data'), alias = join(root, 'alias'), moved = join(root, 'migrated-data')
  const descriptor = legacyRoots => put(join(repository, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-run-test', legacyRoots }))
  const denied = [join(repository, 'evolution/experiments/EXP-fixture/runs', runId), join(previous, relative), join(run, 'nested', runId),
    join(repository, 'evolution/runs/run-invalid')]
  for (const path of [run, staging, ...denied]) mkdirSync(path, { recursive: true })
  symlinkSync(repository, alias)
  symlinkSync(repository, moved)
  descriptor([previous])
  assert.equal(validateAnalysisWorkspace(run, repository), run)
  assert.equal(validateAnalysisWorkspace(staging, alias), staging)
  for (const path of [...denied, join(alias, relative)]) assert.throws(() => validateAnalysisWorkspace(path, repository), /直属的 run-UUID/)
  descriptor([previous, moved])
  assert.equal(validateAnalysisWorkspace(join(moved, relative), repository), join(moved, relative))
})

test('镜像中 dsh 包装器保留原生 Node 参数、包含空格的入参和退出状态', t => {
  const bin = temporaryDirectory(t, 'hep-evaluation-contract-')
  const dockerfile = readFileSync(join(adapter, 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /COPY --chmod=0755 dsh-cli\.sh \/usr\/local\/bin\/dsh/)
  put(join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 7\n', { mode: 0o700 })
  const args = ['web', '--profile', '固定 测试配置']
  const result = spawnSync('/bin/sh', [join(adapter, 'dsh-cli.sh'), ...args], { env: { PATH: bin }, encoding: 'utf8', timeout: 8000 })
  assert.equal(result.status, 7, result.stderr)
  assert.deepEqual(result.stdout.trimEnd().split('\n'), ['--expose-internals', '/opt/dsh/apps/cli/lib/bin.js', ...args])
})
