import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { workspaceConfigPath, workspaceIdentity } from '../../../../../host/hep-context/contracts/workspace.ts'
import { defaultAssetRoot, instanceStateRoot } from '../../../../../host/hep-context/contracts/paths.ts'
import { workspaceOwnsInstance } from '../../../../../host/hep-instances/contracts/registration-identity.ts'
import { platformServiceRoot, sourceCatalogPath } from '../../../../../host/hep-context/contracts/paths.ts'
import { InstancePortConflict, InstanceRegistry, assetRoot, businessSourceIdentity, instanceBelongsToWorkspace,
  instancesRoot, sitesConfig, workspaceId } from '../../../../../runtime/hep-business-runtime/adapter/evaluation-workspace.mts'

const pathsCli = fileURLToPath(new URL('../../../../../../apps/cli/paths.mts', import.meta.url))
const hep = fileURLToPath(new URL('../../hep', import.meta.url))

function readCliPaths(env, cwd) {
  return JSON.parse(execFileSync(process.execPath, [pathsCli, '--json'], { cwd, env, encoding: 'utf8' }))
}

test('平台与 CLI 共用数据根内的实例目录并以同一方式解析显式覆盖', t => {
  const temporary = mkdtempSync(join(tmpdir(), 'workspace path contract '))
  const root = join(temporary, 'user data'), home = join(temporary, 'home'), cwd = join(temporary, 'program cwd')
  for (const directory of [root, home, cwd]) mkdirSync(directory)
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const environment = { HOME: home, HEP_DATA_ROOT: root }
  const cases = [
    [{}, join(root, '.hep/state/instances')],
    [{ HARNESS_INSTANCE_STATE_ROOT: '~' }, home],
    [{ HARNESS_INSTANCE_STATE_ROOT: '~/private instances' }, join(home, 'private instances')],
    [{ HARNESS_INSTANCE_STATE_ROOT: 'state/instances' }, join(root, 'state/instances')],
    [{ HARNESS_INSTANCE_STATE_ROOT: join(temporary, 'absolute') }, join(temporary, 'absolute')],
    [{ XDG_STATE_HOME: '~/state' }, join(root, '.hep/state/instances')],
    [{ XDG_STATE_HOME: 'local-state' }, join(root, '.hep/state/instances')],
    [{ HARNESS_INSTANCE_STATE_ROOT: 'specific', XDG_STATE_HOME: '~/unused' }, join(root, 'specific')],
  ]
  for (const [override, expected] of cases) {
    const env = { ...environment, ...override }
    assert.equal(instanceStateRoot(root, undefined, env), expected)
    assert.equal(instancesRoot(root, undefined, env), expected)
    assert.equal(readCliPaths(env, cwd).instances, expected)
  }
  const invalid = { ...environment, HARNESS_INSTANCE_STATE_ROOT: '~another-user/state' }
  assert.throws(() => instanceStateRoot(root, undefined, invalid), /仅支持当前用户/)
  assert.throws(() => instancesRoot(root, undefined, invalid), /仅支持当前用户/)
  assert.throws(() => readCliPaths(invalid, cwd), /仅支持当前用户/)
})

test('通用平台与CLI共读唯一部署定位文件，显式环境变量优先', t => {
  const home = mkdtempSync(join(tmpdir(), 'workspace locator '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const environment = { HOME: home }
  const cwd = join(home, 'unrelated cwd')
  mkdirSync(cwd)
  const fallback = join(home, 'harness-engineering-platform-data')
  assert.equal(defaultAssetRoot(environment), fallback)
  assert.equal(assetRoot(environment), fallback)
  assert.equal(readCliPaths(environment, cwd).dataRoot, fallback)
  const directory = join(home, '.config/harness-engineering-platform')
  mkdirSync(directory, { recursive: true })
  const selected = join(home, 'selected data')
  const locator = join(directory, 'workspace.json')
  writeFileSync(locator, JSON.stringify({ assetRoot: selected }))
  const explicit = join(home, 'explicit data')
  const override = join(home, 'HEP data override')
  for (const [env, value] of [[environment, selected], [{ ...environment, HARNESS_ASSET_ROOT: explicit }, explicit],
    [{ ...environment, HARNESS_ASSET_ROOT: explicit, HEP_DATA_ROOT: override }, override]]) {
    assert.equal(defaultAssetRoot(env), value)
    assert.equal(assetRoot(env), value)
    assert.equal(readCliPaths(env, cwd).dataRoot, value)
  }
  for (const [text, error] of [
    ['{', /无法读取部署定位文件/u],
    ['{}', /必须包含绝对 assetRoot/u],
    ['{"assetRoot":"relative-data"}', /必须包含绝对 assetRoot/u],
  ]) {
    writeFileSync(locator, text)
    assert.throws(() => defaultAssetRoot(environment), error)
    assert.throws(() => assetRoot(environment), error)
    assert.throws(() => readCliPaths(environment, cwd), error)
    assert.equal(readCliPaths({ ...environment, HARNESS_ASSET_ROOT: explicit }, cwd).dataRoot, explicit)
  }
})

test('平台与 CLI 在共享实例状态中只接纳当前业务来源与明确数据根，不从旧挂载认领', t => {
  const root = mkdtempSync(join(tmpdir(), 'instance ownership '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const oldRoot = join(root, 'old program'), other = join(root, 'other workspace')
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-current', legacyRoots: [oldRoot] }))
  mkdirSync(other)
  writeFileSync(join(other, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-other' }))
  const source = 'business:example'
  const variant = `${source}/variants/VAR-example`, commit = 'a'.repeat(40)
  const mount = base => ({ source_id: source, mounts: { workspace: join(base, 'evolution/experiments', source.slice(11), 'candidate/dsh/workspace') } })
  const cases = [
    [{ source_id: source, workspace_id: 'workspace-current', asset_root: root }, true],
    [{ source_id: source, workspace_id: 'workspace-current', asset_root: oldRoot }, true],
    [{ source_id: source, workspace_id: 'workspace-other', asset_root: root }, false],
    [{ source_id: source, workspace_id: 'workspace-current', asset_root: other }, false],
    [{ source_id: source, asset_root: root }, true], [{ asset_root: other }, false],
    [{ workspace_id: 'workspace-current' }, false],
    [{ ...mount(root), workspace_id: 'workspace-current' }, false],
    [{ ...mount(other), workspace_id: 'workspace-current' }, false],
    [mount(root), false], [mount(oldRoot), false], [mount(other), false],
    [{ ...mount(oldRoot), source_id: 'experiment:EXP-other-001' }, false],
    [{ ...mount(oldRoot), mounts: { ...mount(oldRoot).mounts, managed: join(other, 'managed') } }, false],
    [{ source_id: source }, false],
    ...['release-v1', 'release%2Fv1', 'a'.repeat(40)].map(tag => [{ source_id: `${source}@${tag}`, asset_root: root }, true]),
    ...['', 'release v1', 'release/v1', 'release\\v1'].map(tag => [{ source_id: `${source}@${tag}`, asset_root: root }, false]),
    [{ source_id: source, asset_root: root, source_ref: 'git:main' }, false],
    [{ source_id: source, asset_root: root, source_ref: 'git:' + 'a'.repeat(40) }, true],
    [{ source_id: `${variant}@${commit}`, agent_id: 'example', asset_root: root, source_ref: `git:${commit}` }, true],
    [{ source_id: variant, asset_root: root }, false],
    [{ source_id: `${variant}@${commit}`, agent_id: 'other-agent', asset_root: root }, false],
    [{ source_id: `${variant}@${commit}`, asset_root: root, source_ref: `git:${'b'.repeat(40)}` }, false],
  ]
  for (const agent of ['example-agent', 'other-agent']) {
    const source_id = 'business:' + agent
    const mounts = { workspace: join(root, 'business-agents', 'agents', agent, 'dsh', 'workspace') }
    const current = { source_id, asset_root: root, mounts }
    cases.push(
      [current, true],
      [{ ...current, asset_root: other }, false],
      [{ source_id, mounts }, false],
      [{ ...current, source_id: source_id + '@release-v1' }, true],
      [{ ...current, source_id: source_id + '@release-v1 invalid' }, false],
      [{ ...current, source_id: 'experiment:VAR-example-001-r0123456789ab' }, false],
    )
  }
  for (const [value, expected] of cases) {
    assert.equal(instanceBelongsToWorkspace(root, value), expected)
    assert.equal(workspaceOwnsInstance(root, value), expected)
  }
  const foreign = { source_id: source, asset_root: other, workspace_id: 'workspace-other' }
  assert.equal(instanceBelongsToWorkspace(root, foreign), false)
  assert.equal(workspaceOwnsInstance(root, foreign), false)
  assert.equal(instanceBelongsToWorkspace(other, foreign), true)
  assert.equal(workspaceOwnsInstance(other, foreign), true)
})

test('外部空数据工作区的公开 init 拒绝使用旧资产布局', t => {
  const root = mkdtempSync(join(tmpdir(), 'workspace init refusal '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = join(root, 'config'), descriptor = '{"schemaVersion":1,"id":"workspace-fixture"}'
  const emptySources = '{"schema_version":"1.1","sources":{}}'
  mkdirSync(config)
  writeFileSync(join(root, 'workspace.json'), descriptor)
  writeFileSync(join(config, 'sources.json'), emptySources)
  const nonexistentPython = join(root, 'missing-python')
  const result = spawnSync(hep, ['instance', '--repo', root, 'init', 'workspace-fixture'], {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, HEP_NODE: process.execPath,
      HEP_DATA_ROOT: root, HEP_PYTHON: nonexistentPython, HARNESS_PYTHON: nonexistentPython, HEP_OFFLINE: '1' },
  })
  assert.equal(result.status, 1, result.error?.message ?? result.stderr)
  assert.match(result.stderr, /business-agents/u)
  assert.equal(result.stdout, '')
  assert.deepEqual(readdirSync(root).sort(), ['config', 'workspace.json'])
  assert.deepEqual(readdirSync(config), ['sources.json'])
  assert.equal(readFileSync(join(root, 'workspace.json'), 'utf8'), descriptor)
  assert.equal(readFileSync(join(config, 'sources.json'), 'utf8'), emptySources)
})

test('运行入口和平台均拒绝无效工作区身份和相对迁移目录', t => {
  const root = mkdtempSync(join(tmpdir(), 'invalid workspace '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const value of [{ schemaVersion: 1, id: 'arbitrary-id' }, { schemaVersion: 1, id: 'workspace-fixture', legacyRoots: ['relative/path'] }]) {
    writeFileSync(join(root, 'workspace.json'), JSON.stringify(value))
    assert.throws(() => workspaceIdentity(root), /工作区描述无效/)
    assert.throws(() => workspaceId(root), /workspace\.json/)
  }
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 2, id: 'workspace-fixture' }))
  assert.equal(workspaceIdentity(root).id, 'workspace-fixture')
  assert.equal(workspaceId(root), 'workspace-fixture')
})

test('来源目录与站点配置只在未初始化工作区使用旧布局', t => {
  const root = mkdtempSync(join(tmpdir(), 'legacy workspace locations '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sources = join(root, 'packages/runtime/hep-business-runtime/adapter/sources.json')
  const currentSources = join(root, 'config/sources.json')
  const sites = join(root, 'apps/web/dsh-adapter/sites.json')
  const currentSites = join(root, 'config/sites.json')
  mkdirSync(join(root, 'packages/runtime/hep-business-runtime/adapter'), { recursive: true })
  writeFileSync(sources, '{}')
  assert.equal(sourceCatalogPath(root), sources)
  assert.equal(workspaceConfigPath(root, 'sources.json'), sources)
  assert.equal(sitesConfig(root), currentSites)
  mkdirSync(sites, { recursive: true })
  assert.equal(sitesConfig(root), currentSites)
  rmSync(sites, { recursive: true })
  writeFileSync(sites, '{}')
  assert.equal(sitesConfig(root), sites)
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-current' }))
  assert.equal(sourceCatalogPath(root), currentSources)
  assert.equal(workspaceConfigPath(root, 'sources.json'), currentSources)
  assert.equal(sitesConfig(root), currentSites)
  assert.equal(workspaceId(root), 'workspace-current')
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-current', legacyRoots: null }))
  assert.throws(() => workspaceId(root), /legacyRoots/)
})

test('工作区和协调程序能识别实体路径别名，来源身份保留合法 Git 标签', t => {
  const root = mkdtempSync(join(tmpdir(), 'workspace alias '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, 'service'), alias = join(root, 'alias')
  mkdirSync(program)
  symlinkSync(program, alias, 'dir')
  assert.equal(platformServiceRoot(root, { HARNESS_PLATFORM_SERVICE_ROOT: alias }), program)
  assert.equal(platformServiceRoot(root, {}), root)
  const oldLocation = join(alias, 'old-workspace')
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-current', legacyRoots: [oldLocation] }))
  const manifest = { source_id: 'business:example@release%2Fv1', workspace_id: 'workspace-current', asset_root: join(program, 'old-workspace') }
  assert.deepEqual(businessSourceIdentity(manifest.source_id), ['example', null, 'release/v1'])
  assert.equal(instanceBelongsToWorkspace(root, manifest), true)
  assert.equal(instanceBelongsToWorkspace(root, { ...manifest, asset_root: join(alias, 'another-workspace') }), false)
  assert.equal(instanceBelongsToWorkspace(root, { ...manifest, asset_root: join(alias, 'old-workspace-sibling') }), false)
  const dataAlias = join(program, 'selected data symlink')
  symlinkSync(root, dataAlias, 'dir')
  assert.equal(instanceBelongsToWorkspace(root, { ...manifest, asset_root: dataAlias }), true)
  assert.equal(instanceBelongsToWorkspace(root, { ...manifest, workspace_id: 'workspace-other', asset_root: dataAlias }), false)
  assert.throws(() => businessSourceIdentity('business:example@release\u0085v1'), /业务来源身份无效/)
})

test('文件实例登记保留确定的写入格式和原始字节，环境目录无需启动登记进程', t => {
  const root = mkdtempSync(join(tmpdir(), 'instance record file '))
  const previous = process.env.HARNESS_PLATFORM_SERVICE_ROOT
  delete process.env.HARNESS_PLATFORM_SERVICE_ROOT
  t.after(() => {
    if (previous !== undefined) process.env.HARNESS_PLATFORM_SERVICE_ROOT = previous
    rmSync(root, { recursive: true, force: true })
  })
  const instance = join(root, 'sample'), manifest = { port: 43210, name: 'sample', fields: { '2': '乙', '10': '甲', z: true } }
  mkdirSync(instance)
  mkdirSync(join(root, '.hep/state/config/hep-platform.env'), { recursive: true })
  const registry = new InstanceRegistry(root, root)
  assert.equal(registry.postgres, false)
  registry.write(instance, manifest)
  const stored = '{\n  "fields": {\n    "10": "甲",\n    "2": "乙",\n    "z": true\n  },\n  "name": "sample",\n  "port": 43210\n}\n'
  assert.equal(registry.readPayload(instance).toString(), stored)
  assert.deepEqual(registry.read(instance), manifest)
  registry.confirm(instance, 'running', 'generation-1')
  assert.equal(registry.readPayload(instance).toString(), stored)
  registry.delete(instance)
  assert.equal(existsSync(join(instance, 'instance.json')), false)
})

for (const current of [false, true]) test(`受管登记复用${current ? '当前' : '历史'}协调程序入口并保留登记代次、空结果和端口冲突`, t => {
  const root = mkdtempSync(join(tmpdir(), 'managed instance registry '))
  const program = join(root, 'authority'), alias = join(root, 'authority-alias'), selected = join(root, 'sample')
  mkdirSync(join(program, '.hep/state/config'), { recursive: true })
  symlinkSync(program, alias, 'dir')
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), '')
  const legacy = join(program, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts')
  const entry = current ? join(program, 'apps/cli/instance-io.mts') : legacy
  const appManifest = join(program, 'apps/cli/package.json')
  const declare = target => writeFileSync(appManifest, JSON.stringify({ exports: { './instance-io': target } }))
  const legacyLog = join(root, 'legacy-requests')
  mkdirSync(dirname(entry), { recursive: true })
  if (current) {
    declare('./instance-io.mts')
    mkdirSync(dirname(legacy), { recursive: true })
    writeFileSync(legacy, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(legacyLog)}, 'legacy')
console.log('{"enabled":false}')
`)
  } else {
    mkdirSync(dirname(appManifest), { recursive: true })
    writeFileSync(appManifest, JSON.stringify({ name: '@harness-engineering-platform/cli', exports: {} }))
  }
  writeFileSync(entry, `
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const [operation, program, data, name, generation] = process.argv.slice(2)
const input = ['write', 'confirm'].includes(operation) ? JSON.parse(readFileSync(0, 'utf8')) : undefined
appendFileSync(join(data, 'calls.jsonl'), JSON.stringify({ operation, program, name, generation, input,
  root: process.env.HEP_ROOT, selected: process.env.HARNESS_PROGRAM_ROOT }) + '\\n')
if (operation === 'write' && input.port === 43211) {
  process.stderr.write('固定夹具端口已占用')
  process.exitCode = 73
} else {
  const row = { name: 'sample', port: 43210 }
  const result = operation === 'authority' ? { enabled: true }
    : operation === 'read' ? name === 'sample' ? row : null : operation === 'list' ? [row] : { ok: true }
  process.stdout.write(JSON.stringify(result) + '\\n')
}
`)
  const previous = Object.fromEntries(['HARNESS_PLATFORM_SERVICE_ROOT', 'HEP_TEST_INSTANCE_REGISTRY'].map(key => [key, process.env[key]]))
  process.env.HARNESS_PLATFORM_SERVICE_ROOT = alias
  delete process.env.HEP_TEST_INSTANCE_REGISTRY
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })
  const executorProgram = join(root, 'executor-program')
  const registry = new InstanceRegistry(executorProgram, root)
  const manifest = { name: 'sample', port: 43210 }
  assert.equal(registry.postgres, true)
  assert.equal(registry.readPayload(selected).toString(), JSON.stringify(manifest))
  assert.throws(() => registry.read(join(root, 'missing')), { code: 'ENOENT' })
  assert.throws(() => registry.write(selected, { name: 'different', port: 43210 }), /登记名/)
  registry.write(selected, manifest, 'generation-1')
  registry.confirm(selected, 'running', 'generation-1')
  assert.throws(() => registry.write(selected, { ...manifest, port: 43211 }, 'generation-2'), InstancePortConflict)
  assert.deepEqual(registry.list(), { sample: manifest })
  registry.delete(selected)
  const calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls.map(call => call.operation), ['authority', 'read', 'read', 'write', 'confirm', 'write', 'list', 'delete'])
  assert.ok(calls.every(call => call.program === program && call.root === program && call.selected === program))
  assert.deepEqual(calls.slice(3, 6).map(call => [call.name, call.generation, call.input]), [
    ['sample', 'generation-1', manifest], ['sample', 'generation-1', { status: 'running' }],
    ['sample', 'generation-2', { ...manifest, port: 43211 }],
  ])
  if (current) {
    const observe = () => new InstanceRegistry(executorProgram, root).postgres
    declare(undefined)
    assert.throws(observe, /实例登记 CLI 入口未声明/u)
    declare('./instance-io.mts')
    rmSync(entry)
    assert.throws(observe, /实例登记 CLI 入口缺失/u)
    symlinkSync(legacy, entry)
    assert.throws(observe, /实例登记 CLI 入口越界/u)
    rmSync(entry)
    declare('./other-entry.mts')
    assert.throws(observe, /实例登记 CLI 入口声明无效/u)
    rmSync(appManifest)
    symlinkSync(join(root, 'missing-manifest'), appManifest)
    assert.throws(observe, /实例登记 CLI 入口越界/u)
    rmSync(appManifest)
    declare(undefined)
    const contract = join(program, 'packages/host/hep-context/contracts/program-io.ts')
    mkdirSync(dirname(contract), { recursive: true })
    writeFileSync(contract, 'export {}\n')
    assert.throws(observe, /实例登记 CLI 入口未声明/u)
    assert.equal(existsSync(legacyLog), false)
  }
})
