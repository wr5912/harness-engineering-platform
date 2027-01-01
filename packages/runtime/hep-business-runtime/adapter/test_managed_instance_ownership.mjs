import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { assertManagedReplacementIdentity, managedInstanceDirectory } from './managed-instance-target.mts'

const entry = fileURLToPath(new URL('./managed-instance-ownership.mts', import.meta.url))
const name = 'zz-test-ownership', workspace = 'workspace-ownership-fixture', project = 'hep-' + workspace + '-' + name
const id = 'a'.repeat(12)
const labels = directory => ({ ConfigFiles: join(directory, 'compose.yaml'), WorkingDir: directory })

function fixture(t, { externalState = false, legacy = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-launch-ownership-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataRoot = join(root, 'data'), oldRoot = join(root, 'old workspace'), foreign = join(root, 'foreign')
  const state = externalState ? join(root, 'shared state') : join(dataRoot, '.hep/state/instances')
  const target = join(state, name), log = join(root, 'docker.jsonl'), behavior = join(root, 'behavior.json')
  const bin = join(root, 'bin'), registration = join(target, 'instance.json')
  for (const path of [dataRoot, target, bin, oldRoot, foreign]) mkdirSync(path, { recursive: true })
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace, legacyRoots: legacy ? [oldRoot] : [] }))
  const manifest = { name, workspace_id: workspace, project, asset_root: dataRoot, source_id: 'business:neutral-fixture' }
  writeFileSync(registration, JSON.stringify(manifest))
  const script = [
    '#!' + process.execPath,
    "import { appendFileSync, readFileSync } from 'node:fs'",
    'const args = process.argv.slice(2), outputs = JSON.parse(readFileSync(' + JSON.stringify(behavior) + ',"utf8"))',
    'appendFileSync(' + JSON.stringify(log) + ', JSON.stringify(args) + "\\n")',
    "if (args[0] !== 'ps' || args[1] !== '-a') process.exit(93)",
    "const query = args.at(-1).includes('ConfigFiles') ? 'identity' : args[3].startsWith('name=') ? 'exact' : 'project'",
    'const scenario = outputs[query] || {}',
    "if (scenario.code) { console.error('fixture-sensitive-detail'); process.exit(scenario.code) }",
    "if (scenario.output) process.stdout.write(scenario.output)",
  ].join('\n')
  writeFileSync(join(bin, 'docker'), script, { mode: 0o755 })
  const env = { PATH: bin + ':' + process.env.PATH, HOME: root, DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock'),
    HARNESS_PLATFORM_SERVICE_ROOT: root, HARNESS_INSTANCE_STATE_ROOT: state }
  const call = (action, outputs = {}, selected = manifest) => {
    writeFileSync(behavior, JSON.stringify(outputs))
    writeFileSync(log, '')
    const result = spawnSync(process.execPath, [entry], { input: JSON.stringify({ action, dataRoot, name, manifest: selected }),
      encoding: 'utf8', env, timeout: 10_000 })
    if (result.error) throw result.error
    return { ...result, calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) }
  }
  return { dataRoot, target, registration, oldTarget: join(oldRoot, '.hep/state/instances', name), foreign, manifest, call }
}

test('新实例同项目或精确同名容器存在时拒绝启动，未授权 Docker 写操作', t => {
  const f = fixture(t)
  for (const source of ['project', 'exact']) {
    const result = f.call('unused', { [source]: { output: id + '\n' } })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /Docker 中已存在同名项目或容器/)
    assert.equal(result.calls.length, 2)
    assert.ok(result.calls.every(args => args[0] === 'ps' && args[1] === '-a'))
    assert.ok(result.calls.some(args => args.includes('name=^/' + project + '-dsh$')))
    assert.ok(result.calls.some(args => args.includes('label=com.docker.compose.project=' + project)))
  }
  for (const output of [{ code: 29 }, { output: 'invalid-output' }]) {
    const unknown = f.call('unused', { project: output })
    assert.equal(unknown.status, 1, unknown.stderr)
    assert.match(unknown.stderr, /无法确认同名 Docker 项目或容器是否存在/)
    assert.doesNotMatch(unknown.stderr, /fixture-sensitive-detail/)
  }
  assert.equal(f.call('unused').status, 0)
})

test('非法实例名和跨业务来源替换在运行操作前被拒绝', t => {
  const f = fixture(t)
  assert.throws(() => managedInstanceDirectory(f.dataRoot, 'Bad_Name'), /小写 kebab-case/)
  const registered = { ...f.manifest, agent_id: 'neutral-fixture', mode: 'verification' }
  assert.throws(() => assertManagedReplacementIdentity(f.dataRoot, name, registered,
    { agent_id: 'other-fixture', source_id: 'business:other-fixture' }, 'verification'), /来源\/模式不同/)
  assert.deepEqual(JSON.parse(readFileSync(f.registration, 'utf8')), f.manifest)
})

test('依照已登记 Compose 封闭旧路径、外来路径和无效 Docker 结果', t => {
  const f = fixture(t, { legacy: true })
  const request = output => f.call('verify', { identity: { output } })
  for (const valid of ['', JSON.stringify(labels(f.target)), JSON.stringify(labels(f.oldTarget))]) {
    const result = request(valid)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.calls.length, 1)
  }
  for (const invalid of ['not-json', '{}', JSON.stringify(labels(f.foreign)), JSON.stringify(labels(join(dirname(f.oldTarget), 'another'))),
    JSON.stringify({ ...labels(f.target), WorkingDir: f.foreign }), JSON.stringify(labels(f.target)) + '\n{}']) {
    const result = request(invalid)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /不属于当前实例登记或无法确认归属/)
    assert.equal(result.calls.length, 1)
  }
  const foreign = f.call('verify', {}, { ...f.manifest, workspace_id: 'workspace-foreign' })
  assert.equal(foreign.status, 1, foreign.stderr)
  assert.deepEqual(foreign.calls, [])
  assert.deepEqual(JSON.parse(readFileSync(f.registration, 'utf8')), f.manifest)
})

test('单独状态盘的端口竞态只确认当前登记项目内的运行服务', t => {
  const f = fixture(t, { externalState: true, legacy: true })
  const row = { ID: id, State: 'running', Status: 'running', Name: 'fixture', Service: 'dsh' }
  const service = directory => f.call('running', { identity: { output: JSON.stringify({ ...row, ...labels(directory) }) } })
  assert.equal(JSON.parse(service(f.target).stdout), 'dsh')
  assert.equal(JSON.parse(service(f.oldTarget).stdout), null)
  assert.equal(JSON.parse(service(f.foreign).stdout), null)
  const oldRoot = f.call('verify', { identity: { output: JSON.stringify(labels(f.oldTarget)) } })
  assert.equal(oldRoot.status, 1, oldRoot.stderr)
  const stopped = f.call('running', { identity: { output: JSON.stringify({ ...row, ...labels(f.target), State: 'exited' }) } })
  assert.equal(JSON.parse(stopped.stdout), null)
})
