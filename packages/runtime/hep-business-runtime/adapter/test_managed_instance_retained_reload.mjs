import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createBusinessRepository, isolateBusinessEnvironment, workspaceSnapshot } from '../../../../tests/support/business-workspace.mjs'
import { inspectAssets } from './instance-assets.mts'
import { digest } from './instance-assets.ts'
import { switchedSource } from './managed-instance-switch-input.mts'

isolateBusinessEnvironment(test)

const beforeId = 'a'.repeat(64), afterId = 'b'.repeat(64), image = 'sha256:' + 'c'.repeat(64)
const beforeStart = '2026-11-01T00:00:00.000000000Z', afterStart = '2026-11-01T00:00:01.000000000Z'
const name = 'retained-fixture', workspaceId = 'workspace-retained-fixture', old = 'export default "原有内容"\n'
const sourcePath = '/opt/dsh-managed/voice/模块-🌐.mjs'
const yaml = new URL('../../../tooling/hep-deploy/platform-support/plugin/node_modules/js-yaml/index.js', import.meta.url).pathname
const read = path => readFileSync(path, 'utf8')
const json = path => JSON.parse(read(path))
const hash = text => createHash('sha256').update(text).digest('hex')

function write(path, content, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode })
}

const lockRoot = mkdtempSync(join(tmpdir(), 'hep-retained-lock-')), lockShim = join(lockRoot, 'lock.mts')
test.after(() => rmSync(lockRoot, { recursive: true, force: true }))
write(lockShim, `import { acquireManagedInstanceLock as acquire } from ${JSON.stringify(new URL('./managed-instance-host-lock.mts', import.meta.url).href)}
export const acquireManagedInstanceLock = (wait, signal) => acquire(wait, signal, ${JSON.stringify(join(lockRoot, 'instance.lock'))})
`)
const hook = registerHooks({ resolve(specifier, context, next) {
  const scoped = specifier === './managed-instance-host-lock.mts' && context.parentURL?.endsWith('/managed-instance-retained-reload.mts')
  return next(scoped ? pathToFileURL(lockShim).href : specifier, context)
} })
const { runRetainedReload } = await import('./managed-instance-retained-reload.mts')
hook.deregister()

function fakeDocker(fixture) {
  const { root, target, contract, home, commandLog, port, caseFlag } = fixture
  const paths = { target, managed: contract.managed, home, commandLog, port, caseFlag, yaml, afterId, beforeId, image,
    beforeStart, afterStart, after: join(root, 'after-container'), expected: join(target, 'asset-load/expected.json') }
  write(join(root, 'bin/docker'), '#!' + process.execPath + '\n' + `
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const fixture = ${JSON.stringify(paths)}
const args = process.argv.slice(2), ready = fs.existsSync(fixture.after)
const configured = () => require(fixture.yaml).load(fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8'))
const fixtureCase = fs.existsSync(fixture.caseFlag) ? fs.readFileSync(fixture.caseFlag, 'utf8') : ''
const active = ready ? fixture.afterId : fixture.beforeId
const mount = (destination, source, rw) => ({ Destination: destination, Source: source, Type: 'bind', RW: rw })
fs.appendFileSync(fixture.commandLog, JSON.stringify(args) + '\\n')
if (args[0] === 'ps') console.log(JSON.stringify({ ID: active, ConfigFiles: fixture.target + '/compose.yaml', WorkingDir: fixture.target }))
else if (args[0] === 'inspect') {
  const mounts = [mount('/opt/dsh-managed', fixture.managed, false), mount('/var/lib/dsh', fixture.home, true)]
  if (ready) {
    const child = require(fixture.yaml).load(fs.readFileSync(fixture.target + '/compose.yaml', 'utf8')).services.dsh.volumes[1]
    mounts.push(mount(child.target, child.source, !child.read_only))
  }
  console.log(JSON.stringify([{ Id: active, Image: fixture.image,
    State: { Running: true, StartedAt: ready ? fixture.afterStart : fixture.beforeStart }, Mounts: mounts }]))
} else if (args[0] === 'compose') {
  if (args.includes('config')) {
    const value = configured()
    if (fixtureCase === 'compose-drift' && args[args.indexOf('-f') + 1].endsWith('/retained-reload.compose.yaml')) value.services.dsh.image = 'unrelated-image'
    console.log(JSON.stringify(value))
  } else if (args.includes('up') && args.includes('--no-deps') && args.includes('--no-build') && args.includes('--force-recreate')) {
    if (fixtureCase === 'dispatch-fail') process.exit(65)
    fs.writeFileSync(fixture.after, '')
  } else process.exit(93)
} else if (args[0] === 'exec' && args[1] === fixture.afterId) {
  if (args[2] === 'node' && args.at(-1) === String(fixture.port)) process.exit(0)
  if (args[2] !== 'cat') process.exit(94)
  const expected = JSON.parse(fs.readFileSync(fixture.expected, 'utf8'))
  const files_digest = 'sha256:' + createHash('sha256').update(JSON.stringify(expected.files)).digest('hex')
  console.log(JSON.stringify({ ...expected, ok: true, files_digest, loaded_at: fixture.afterStart, pid: 42 }))
} else process.exit(92)
`, 0o700)
}

function pgFixture(program, dataRoot, database, calls) {
  write(join(program, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=true\n')
  write(join(program, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const [action, program, dataRoot, name] = process.argv.slice(2)
assert.equal(dataRoot, ${JSON.stringify(dataRoot)})
assert.equal(program, ${JSON.stringify(program)})
const store = ${JSON.stringify(database)}
appendFileSync(${JSON.stringify(calls)}, action + '\\n')
if (action === 'authority') console.log('{"enabled":true}')
else if (name !== ${JSON.stringify(name)}) process.exit(81)
else if (action === 'read') console.log(readFileSync(store, 'utf8'))
else if (action === 'write') {
  writeFileSync(store, readFileSync(0))
  console.log('{}')
} else process.exit(82)
`)
}

async function fixture(t, { pg = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-retained-instance-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ result: { ok: true, value: { items: [] } } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const port = server.address().port, dataRoot = join(root, 'data'), program = join(root, 'program')
  const project = 'hep-' + workspaceId + '-' + name, commandLog = join(root, 'commands.jsonl'), caseFlag = join(root, 'case')
  const { agent, source, git } = createBusinessRepository(dataRoot, { id: name })
  write(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  write(join(dataRoot, 'config/business-access.json'), JSON.stringify({ gateway: { port } }))
  const target = join(dataRoot, '.hep/state/instances', name), home = join(target, 'dsh-home')
  const file = join(agent, 'dsh/managed/voice', '模块-🌐.mjs')
  write(file, old)
  git(['add', '.']); git(['commit', '-m', '原始装载']); const commit = git(['rev-parse', 'HEAD'])
  write(join(home, 'session.jsonl'), '既有 Session\n')
  const manifest = { name, instance_id: 'instance-retained', source_kind: 'business', source_id: source, workspace_id: workspaceId,
    agent_id: name, asset_root: dataRoot, project, container_name: project + '-dsh', image_id: image, image_tag: 'fixture-image',
    mode: 'eval', profile: 'web', home_directory: home, port, web_base_path: '/', target_preset: name, session_preset: name,
    business_control: { access_mode: 'anonymous', identity_mode: 'native', runtime_generation: 'generation-retained-fixture' } }
  const contract = switchedSource(dataRoot, manifest)
  manifest.mounts = { workspace: contract.workspace, presets: contract.presets, managed: contract.managed }
  manifest.mount_modes = { workspace: 'ro', presets: 'ro', managed: 'ro' }
  const inspection = { directory: target, manifest, contract: { ...contract } }
  const oldSource = inspectAssets(inspection, 'source'), oldFiles = inspectAssets(inspection, 'applied')
  const expected = { nonce: 'past-observation', source_id: source, preset_id: name, digest: oldSource.digest, files: oldFiles,
    source_files: oldSource.files, configuration_digest: oldSource.configuration_digest }
  manifest.asset_load = { ...expected, files_digest: digest(oldFiles), ok: true, verification: 'runtime-observer',
    loaded_at: beforeStart, pid: 23, container_id: beforeId, started_at: beforeStart }
  const registration = join(target, 'instance.json'), database = join(root, 'database.json'), pgCalls = join(root, 'pg-calls')
  if (pg) pgFixture(program, dataRoot, database, pgCalls)
  write(pg ? database : registration, JSON.stringify(manifest))
  write(join(target, 'asset-load/expected.json'), JSON.stringify(expected))
  write(join(target, 'compose.yaml'), JSON.stringify({ name: project, services: { dsh: { container_name: project + '-dsh', image,
    environment: [], volumes: [{ type: 'bind', source: contract.managed, target: '/opt/dsh-managed', read_only: true },
      { type: 'bind', source: home, target: '/var/lib/dsh', read_only: false }] } } }))
  write(file, 'export default "本次未应用的内容"\n')
  fakeDocker({ root, target, contract, home, port, commandLog, caseFlag })
  process.env.PATH = join(root, 'bin') + ':' + process.env.PATH
  const options = { names: [name], retainedSource: 'voice@' + commit, assetDigests: [], generationDigests: [] }
  const run = overrides => runRetainedReload(program, dataRoot, { ...options, ...overrides }, new AbortController().signal)
  return { root, dataRoot, target, file, home, run, registration, database, pgCalls, caseFlag, retainedSource: options.retainedSource,
    commands: () => existsSync(commandLog) ? read(commandLog).trim().split('\n').map(JSON.parse) : [] }
}

function approval(plan) {
  return { assetDigests: [plan.current_asset_digest], generationDigests: [plan.generation_digest], retainedPlanDigest: plan.plan_digest }
}

function legacyAsciiDigest(preview) {
  const { plan_digest: _declared, ...plan } = preview
  const quotes = value => JSON.stringify(value).replace(/[^\x00-\x7e]/gu, character => Array.from(
    { length: character.length }, (_, i) => '\\u' + character.charCodeAt(i).toString(16).padStart(4, '0')).join(''))
  const render = value => Array.isArray(value) ? '[' + value.map(render).join(',') + ']'
    : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => quotes(key) + ':' + render(value[key])).join(',') + '}'
      : quotes(value)
  return 'sha256:' + hash(render(plan))
}

test('文件与纯 PG 登记的保留复启校验计划，保持历史摘要、有界 Compose 和原 HOME', async t => {
  for (const pg of [false, true]) await t.test(pg ? '纯 PG 权威' : '文件权威', async t => {
    const f = await fixture(t, { pg })
    const before = workspaceSnapshot(f.target), preview = await f.run({ dryRun: true })
    assert.deepEqual(preview.deferred_paths, [sourcePath])
    assert.equal(preview.plan_digest, legacyAsciiDigest(preview))
    assert.deepEqual(workspaceSnapshot(f.target), before)
    const approved = approval(preview)
    await assert.rejects(f.run({ ...approved, retainedPlanDigest: 'sha256:' + '0'.repeat(64) }), /三个摘要/)
    assert.ok(!f.commands().some(args => args.includes('up')))
    const result = await f.run(approved)
    assert.equal(result.retention_verified, true)
    assert.equal(result.asset_status.status, 'pending_reload')
    assert.equal(result.asset_status.loaded.container_id, afterId)
    const copy = join(result.retained_managed.host, '模块-🌐.mjs')
    assert.equal(read(copy), old)
    assert.equal(lstatSync(copy).mode & 0o777, 0o444)
    assert.equal(read(join(f.home, 'session.jsonl')), '既有 Session\n')
    assert.equal(read(f.file), 'export default "本次未应用的内容"\n')
    assert.equal(json(pg ? f.database : f.registration).asset_reload_attempt.status, 'verified')
    assert.equal(f.commands().filter(args => args.includes('up')).length, 1)
    if (pg) {
      assert.equal(existsSync(f.registration), false)
      assert.equal(read(f.pgCalls).trim().split('\n').filter(action => action === 'write').length, 2)
    }
  })
})

test('Compose 额外变化时不派发，复启未知时保留原回执且无法再次派发', async t => {
  const f = await fixture(t)
  const preview = await f.run({ dryRun: true }), approved = approval(preview)
  const previous = json(f.registration)
  write(f.caseFlag, 'compose-drift')
  await assert.rejects(f.run(approved), /其他变化/)
  assert.deepEqual(json(f.registration), previous)
  assert.ok(!f.commands().some(args => args.includes('up')))
  write(f.caseFlag, 'dispatch-fail')
  await assert.rejects(f.run(approved), /复启未返回成功/)
  const unknown = json(f.registration)
  assert.equal(unknown.asset_reload_attempt.status, 'unknown')
  assert.deepEqual(unknown.asset_load, previous.asset_load)
  assert.equal(read(join(f.home, 'session.jsonl')), '既有 Session\n')
  await assert.rejects(f.run(approved), /只支持未做过此投影|没有可用的实际装载回执/)
  assert.equal(f.commands().filter(args => args.includes('up')).length, 1)
})

test('正式 hep 外壳在 Python 不可用时只读返回相同的保留计划', async t => {
  const f = await fixture(t)
  const previous = workspaceSnapshot(f.target), expected = await f.run({ dryRun: true })
  const unavailable = join(f.root, 'not-installed-python')
  const cli = new URL('../../../tooling/hep-deploy/platform-support/hep', import.meta.url)
  const result = spawnSync(cli.pathname, ['instance', '--repo', f.dataRoot, 'reload', name, '--retain-loaded-managed', f.retainedSource, '--dry-run'],
    { cwd: f.root, timeout: 20_000, encoding: 'utf8', env: { ...process.env, HEP_NODE: process.execPath,
      HARNESS_PROGRAM_ROOT: new URL('../../../../', import.meta.url).pathname,
      HEP_TEST_INSTANCE_REGISTRY: 'file', HEP_PYTHON: unavailable, HARNESS_PYTHON: unavailable } })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), expected)
  assert.deepEqual(workspaceSnapshot(f.target), previous)
  assert.ok(f.commands().every(args => ['ps', 'inspect'].includes(args[0])))
})
