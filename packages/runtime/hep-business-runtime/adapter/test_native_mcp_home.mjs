import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { initInstanceWorkspace } from '../../../host/hep-context/contracts/directory-layout.ts'
import { createBusinessRepository } from '../../../../tests/support/business-workspace.mjs'
import { initializeTestWorkspace, prepareResilienceProgram } from '../../../../tests/support/resilience-program.mts'
import { profileManager } from './evaluation-execution-plugins.mts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { legacyMcpEntry, nativeMcpEntry, planNativeMcpPatch } from './native-mcp-home-patch.mts'

const tool = fileURLToPath(new URL('./native-mcp-home.mts', import.meta.url))
const program = resolve(import.meta.dirname, '../../../..')
const name = 'zz-test-mcp-home', workspace = 'workspace-native-mcp-home', project = 'hep-' + workspace + '-' + name
const currentSource = 'business:neutral-fixture', fixedRef = 'git:' + 'c'.repeat(40)
const profileText = (module, servers = '') => "# 本地配置不改 🚀\n- insert:\n  - id: mcp-session-manager\n" +
  "    name: '" + module + "'\n    config:\n" + (servers || "      marker: '" + legacyMcpEntry + "'\n")
const oldConnections = '      servers:\n        - id: first\n          specUrl: http://fixture.invalid/old\n' +
  '          loginPassword: fixture-old-only\n          tools: {mode: selected, names: [lookup]}\n' +
  '        # 保留下一连接的注释\n        - {id: second, enabled: false, specUrl: \'http://fixture.invalid/second\'}\n' +
  "        - {id: local, url: 'http://fixture.invalid/local'}\n      groups: [{id: local-group}]\n"
const newConnections = "      servers:\n        - id: first\n          url: http://fixture.invalid/replacement\n" +
  "          headers: [{name: Authorization, value: 'Bearer fixture-private'}]\n          tools: {mode: all}\n" +
  "        - {id: second, specUrl: 'https://fixture.invalid/frozen', headers: []}\n" +
  "        - {id: unselected, url: 'http://fixture.invalid/unselected'}\n"
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex')

function fixture(t, content = profileText(legacyMcpEntry), { splitWorkspace = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-native-mcp-home-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const layout = splitWorkspace ? initializeTestWorkspace(root, { split: true }) : undefined
  const repository = layout?.data ?? join(root, 'data'), directory = join(repository, '.hep/state/instances', name)
  const home = join(directory, 'dsh-home'), patch = join(home, 'profiles/web/cordis.patch.yml')
  const registration = join(directory, 'instance.json'), compose = join(directory, 'compose.yaml'), seed = join(root, 'frozen/web-profile.seed.patch.yml')
  const log = join(root, 'docker.log'), bin = join(root, 'bin')
  mkdirSync(repository, { recursive: true })
  writeFileSync(join(repository, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  if (layout) initInstanceWorkspace(root, name, { projectOrigin: { agent_id: 'neutral-fixture', project_path: null } })
  for (const path of [dirname(patch), dirname(seed), bin]) mkdirSync(path, { recursive: true })
  const manifest = { name, project, instance_id: 'a'.repeat(32), workspace_id: workspace, asset_root: repository,
    home_directory: home, agent_id: 'neutral-fixture', source_id: currentSource, image_id: 'sha256:' + '1'.repeat(64), profile: 'web' }
  writeFileSync(registration, JSON.stringify(manifest))
  writeFileSync(compose, 'original-compose')
  writeFileSync(patch, content, { mode: 0o640 })
  writeFileSync(join(home, 'session.jsonl'), '保留原生会话\n')
  writeFileSync(join(bin, 'docker'), '#!' + process.execPath + '\n' +
    "import { appendFileSync } from 'node:fs'\n" +
    'const args=process.argv.slice(2);appendFileSync(' + JSON.stringify(log) + ',JSON.stringify(args)+"\\n")\n' +
    "if (args[0] === 'ps' || (args[0] === 'compose' && args.includes('down') && !args.includes('--volumes'))) process.exit(0)\n" +
    'process.exit(93)\n', { mode: 0o755 })
  const environment = { PATH: bin + ':' + process.env.PATH, HOME: root,
    HARNESS_PLATFORM_SERVICE_ROOT: root, DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock') }
  const input = { repository, name, sourceId: currentSource, sourceRef: fixedRef, sourceProfile: join(dirname(seed), 'web-profile.package.json') }
  const preview = (overrides = {}) => {
    const result = spawnSync(process.execPath, [tool, 'preview'], { input: JSON.stringify({ ...input, ...overrides }),
      env: environment, encoding: 'utf8', timeout: 15_000 })
    if (result.error) throw result.error
    return JSON.parse(result.stdout)
  }
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []
  return { root, layout, input, directory, home, patch, registration, compose, seed, manifest, environment, preview, calls }
}

async function worker(t, f, expectedDigest) {
  const lockPath = '/run/lock/harness-engineering-platform-dsh-dev-startup.lock'
  const lock = openSync(lockPath, constants.O_RDONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o644)
  try {
    const deadline = performance.now() + 30_000
    while (!tryConfigLock(lock)) {
      if (performance.now() >= deadline) throw new Error('等待测试宿主锁超时')
      await delay(80)
    }
    const child = spawn(process.execPath, [tool, 'transaction'], { env: f.environment, stdio: ['pipe', 'pipe', 'pipe', lock] })
    const finished = once(child, 'close'), lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
    t.after(async () => { child.stdin.end(); await finished })
    const exchange = async line => {
      child.stdin.write(line + '\n')
      const result = await lines.next()
      assert.ok(!result.done, '缺失事务回执')
      return JSON.parse(result.value)
    }
    const prepared = await exchange(JSON.stringify({ ...f.input, descriptor: 3, expectedDigest }))
    return { child, finished, exchange, prepared }
  } finally { closeSync(lock) }
}

test('新版原生 Profile 装配和旧 HOME 迁移读取同一固定 cordis.patch.yml', t => {
  const original = profileText(legacyMcpEntry, oldConnections), f = fixture(t, original)
  const sourceProfileSeed = join(dirname(f.seed), 'cordis.patch.yml')
  const approved = profileText(nativeMcpEntry, newConnections)
  writeFileSync(sourceProfileSeed, approved)
  assert.equal(profileManager(f.input.sourceProfile, sourceProfileSeed), 'native')
  const { ok, value } = f.preview({ sourceProfileSeed })
  assert.equal(ok, true)
  assert.equal(value.seed_digest, digest(approved))
  assert.deepEqual(value.source_ids, ['first', 'second'])
  assert.equal(readFileSync(f.patch, 'utf8'), original)
  assert.equal(existsSync(f.seed), false)
})

test('固定来源迁移保留非目标字节、原工具范围与同类 OpenAPI 秘密', t => {
  const original = profileText(legacyMcpEntry, oldConnections), f = fixture(t, original)
  const approved = profileText(nativeMcpEntry, newConnections)
  writeFileSync(f.seed, approved)
  const projected = planNativeMcpPatch(original, () => approved)
  const expected = original.replace(legacyMcpEntry, nativeMcpEntry).replace(
    "id: first\n          specUrl: http://fixture.invalid/old\n          loginPassword: fixture-old-only\n          tools: {mode: selected, names: [lookup]}",
    "{id: first, tools: {mode: selected, names: [lookup]}, url: 'http://fixture.invalid/replacement', headers: [{name: Authorization, value: 'Bearer fixture-private'}]}")
  assert.equal(projected.text, expected)
  const { value: receipt, ok } = f.preview()
  assert.equal(ok, true)
  assert.deepEqual(receipt.source_ids, ['first', 'second'])
  assert.deepEqual(receipt.retained_source_ids, ['second'])
  assert.equal(receipt.before_digest, digest(original))
  assert.equal(receipt.after_digest, digest(expected))
  assert.equal(receipt.seed_digest, digest(approved))
  assert.doesNotMatch(JSON.stringify(receipt), /fixture-private|fixture-old-only|fixture\.invalid/)
  assert.equal(f.preview({ sourceRef: null }).ok, false)
  assert.equal(readFileSync(f.patch, 'utf8'), original)
  assert.deepEqual(f.calls(), [])
})

test('错位或重复 ID、未确认来源、混用 URL、重复 Header 和共享连接不能更新文件', t => {
  const f = fixture(t, profileText(legacyMcpEntry, oldConnections))
  const approved = profileText(nativeMcpEntry, newConnections)
  for (const converted of [approved.replace('id: first', 'id: incorrect'),
    approved.replace('http://fixture.invalid/replacement', 'http://fixture.invalid/replacement?unapproved=true'),
    approved.replace("value: 'Bearer fixture-private'}]", "value: 'Bearer fixture-private'}, {name: authorization, value: bad}]"),
    approved.replace("headers: []", "url: http://fixture.invalid/mixed"),
    approved.replace('id: second', 'id: first')]) {
    writeFileSync(f.seed, converted)
    const rejected = f.preview()
    assert.equal(rejected.ok, false)
    assert.doesNotMatch(rejected.error, /fixture\.invalid|fixture-private/)
  }
  const shared = profileText(legacyMcpEntry, oldConnections)
    .replace("      servers:", "      shared: &scope {mode: selected, names: [lookup]}\n      servers:")
    .replace('tools: {mode: selected, names: [lookup]}', 'tools: *scope')
  writeFileSync(f.seed, approved)
  writeFileSync(f.patch, shared)
  assert.match(f.preview().error, /涉及共享 YAML 配置/)
  writeFileSync(f.patch, profileText(legacyMcpEntry, oldConnections))
  const linked = join(f.root, 'linked.yaml')
  linkSync(f.patch, linked)
  const link = f.preview()
  assert.equal(link.ok, false)
  assert.match(link.error, /单链接/)
  assert.equal(readFileSync(f.patch, 'utf8'), profileText(legacyMcpEntry, oldConnections))
  assert.deepEqual(f.calls(), [])
})

test('实际工作进程用继承锁提交和回退，保留 HOME、登记与文件权限', async t => {
  const f = fixture(t), original = readFileSync(f.patch)
  const plan = f.preview()
  const run = await worker(t, f, plan.value.digest)
  assert.deepEqual(run.prepared, plan)
  assert.deepEqual(await run.exchange('apply'), { ok: true, value: null })
  assert.equal(digest(readFileSync(f.patch)), plan.value.after_digest)
  assert.equal(statSync(f.patch).mode & 0o777, 0o640)
  writeFileSync(f.compose, 'new-compose')
  writeFileSync(join(f.directory, 'model.patch.yml'), 'new-model')
  writeFileSync(f.registration, JSON.stringify({ ...f.manifest, native_mcp: true }))
  assert.deepEqual(await run.exchange('rollback'), { ok: true, value: true })
  assert.equal((await run.finished)[0], 0)
  assert.deepEqual(readFileSync(f.patch), original)
  assert.equal(readFileSync(f.compose, 'utf8'), 'original-compose')
  assert.equal(readFileSync(join(f.home, 'session.jsonl'), 'utf8'), '保留原生会话\n')
  assert.deepEqual(JSON.parse(readFileSync(f.registration, 'utf8')), f.manifest)
  assert.equal(existsSync(join(f.directory, 'model.patch.yml')), false)
  assert.equal(f.calls().filter(args => args.includes('down')).length, 1)
})

test('种子在预览后变化时拒绝应用，HOME 并行写入不自动回退或停容器', async t => {
  const f = fixture(t, profileText(legacyMcpEntry, oldConnections))
  const approved = profileText(nativeMcpEntry, newConnections)
  writeFileSync(f.seed, approved)
  const plan = f.preview()
  const stale = await worker(t, f, plan.value.digest)
  writeFileSync(f.seed, approved + '# 修改来源\n')
  const refused = await stale.exchange('apply')
  assert.equal(refused.ok, false)
  assert.match(refused.error, /seed 已变化/)
  await stale.finished
  assert.equal(readFileSync(f.patch, 'utf8'), profileText(legacyMcpEntry, oldConnections))
  const next = f.preview()
  const applied = await worker(t, f, next.value.digest)
  assert.equal((await applied.exchange('apply')).ok, true)
  const newer = readFileSync(f.patch, 'utf8') + '# 新的本地写入\n'
  writeFileSync(f.patch, newer)
  writeFileSync(f.registration, JSON.stringify({ ...f.manifest, native_mcp: true }))
  const rollback = await applied.exchange('rollback')
  assert.equal(rollback.ok, false)
  assert.match(rollback.error, /HOME 已有新写入/)
  await applied.finished
  assert.equal(readFileSync(f.patch, 'utf8'), newer)
  assert.deepEqual(f.calls(), [])
})

test('未提交的工作进程在调用方断开后恢复 HOME，正常提交保留装配', async t => {
  const f = fixture(t), initial = readFileSync(f.patch)
  const plan = f.preview()
  const interrupted = await worker(t, f, plan.value.digest)
  await interrupted.exchange('apply')
  interrupted.child.stdin.end()
  assert.equal((await interrupted.finished)[0], 0)
  assert.deepEqual(readFileSync(f.patch), initial)
  const committed = await worker(t, f, plan.value.digest)
  await committed.exchange('apply')
  await committed.exchange('commit')
  assert.equal((await committed.finished)[0], 0)
  assert.equal(digest(readFileSync(f.patch)), plan.value.after_digest)
})

test('未继承真实宿主锁的工作进程在读取或写入 HOME 前被拒绝', t => {
  const f = fixture(t), plan = f.preview()
  assert.equal(plan.value.digest, 'sha256:adc5ec77c6e07bae108d1cf0a3b15b948f9568dac3789afaaa6fa0da827a322b')
  const result = spawnSync(process.execPath, [tool, 'transaction'], { env: f.environment, encoding: 'utf8', timeout: 15_000,
    input: JSON.stringify({ ...f.input, descriptor: 2, expectedDigest: plan.value.digest }) + '\napply\n' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(JSON.parse(result.stdout).error, /未继承实例启动锁/)
  assert.equal(readFileSync(f.patch, 'utf8'), profileText(legacyMcpEntry))
  assert.deepEqual(f.calls(), [])
})

function publicFixture(t, { startFails = false } = {}) {
  const f = fixture(t, undefined, { splitWorkspace: true })
  const { program: launchProgram, business: businessRoot, home: managerHome, managerWorkspace } = f.layout
  prepareResilienceProgram(launchProgram, program, { workspaceDependencies: true })
  const environmentKeys = ['HARNESS_ASSET_ROOT', 'HARNESS_BUSINESS_AGENTS_ROOT', 'HARNESS_MANAGER_DSH_HOME']
  const prior = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]))
  const { business, agent, git } = createBusinessRepository(f.input.repository, {
    id: 'neutral-fixture', business: businessRoot, managerHome,
  })
  for (const key of environmentKeys) {
    if (prior[key] === undefined) delete process.env[key]
    else process.env[key] = prior[key]
  }
  const json = (file, object) => writeFileSync(file, JSON.stringify(object) + '\n')
  writeFileSync(join(agent, 'evaluation.md'), '# 固定验收\n')
  writeFileSync(join(agent, 'dsh-home/profiles/web/cordis.patch.yml'), profileText(nativeMcpEntry))
  git(['add', '.'])
  git(['commit', '-qm', '固定原生 MCP 来源'])
  const defaultModel = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
  json(join(f.input.repository, 'config/sites.json'), { assistant: '/assistant/' })
  json(join(f.input.repository, 'config/business-model-default.json'), { schema_version: '1.2', default: defaultModel })
  json(f.registration, { ...f.manifest, mode: 'verification', port: 31917, target_preset: 'neutral-fixture',
    image_tag: 'fixture:standalone', model_policy: { default: defaultModel }, schema_version: '2.8' })
  writeFileSync(f.compose, JSON.stringify({ name: project }))
  const bin = join(f.root, 'bin'), node = join(bin, 'node')
  symlinkSync(process.execPath, node)
  const attempted = join(f.root, 'docker-up-attempted'), launched = join(f.root, 'docker-started')
  const active = 'f'.repeat(64), image = f.manifest.image_id
  const startedAt = '2026-12-09T00:00:01.000Z'
  const runtime = JSON.parse(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), 'utf8'))
  const script = [
    '#!' + process.execPath,
    "import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'",
    "import { createHash } from 'node:crypto'",
    'const args=process.argv.slice(2), marker=' + JSON.stringify(launched) + ', image=' + JSON.stringify(image) + ', startedAt=' + JSON.stringify(startedAt),
    'const id=' + JSON.stringify(active) + ', fields=' + JSON.stringify({ ID: active, State: 'running', Status: 'running',
      Name: 'isolated', Service: 'dsh', ConfigFiles: f.compose, WorkingDir: f.directory }),
    "if (args[0] === 'ps') { if (existsSync(marker) && args.some(item => item.includes('com.docker.compose.project='))) console.log(JSON.stringify(fields)); process.exit(0) }",
    "if (args[0] === 'volume' && args[1] === 'ls') process.exit(0)",
    "if (args[0] === 'image' && ['ls', 'tag'].includes(args[1])) process.exit(0)",
    "if (args[0] === 'image' && args[1] === 'inspect') console.log(JSON.stringify({Id:image,Os:'linux',Architecture:" +
      JSON.stringify(process.arch === 'arm64' ? 'arm64' : 'amd64') + ",Config:{Labels:{'io.hep.runtime-role':'standalone'}}}))",
    "else if (args[0] === 'run' && args.includes('--version') && args.includes(image)) console.log(" + JSON.stringify(runtime.cli_version) + ')',
    "else if (args[0] === 'compose' && args.includes('config')) process.exit(0)",
    "else if (args[0] === 'compose' && args.includes('down')) rmSync(marker,{force:true})",
    "else if (args[0] === 'compose' && args.includes('up')) {",
    '  writeFileSync(' + JSON.stringify(attempted) + ", 'attempted')",
    startFails ? '  process.exit(1)' : "  writeFileSync(marker, 'started')",
    '}',
    "else if (args[0] === 'inspect') console.log(JSON.stringify([{Id:id,Image:image,State:{Running:true,StartedAt:startedAt}}]))",
    "else if (args[0] === 'exec' && args[2] === 'node') process.exit(0)",
    "else if (args[0] === 'exec' && args[2] === 'cat') {",
    '  const { nonce, source_id, digest, preset_id, files } = JSON.parse(readFileSync(' +
      JSON.stringify(join(managedRuntimeFileRoot(f.directory, '3.0'), 'asset-load/expected.json')) + ",'utf8'))",
    "  console.log(JSON.stringify({ok:true,nonce,source_id,digest,preset_id,pid:42,loaded_at:startedAt,",
    "    files_digest:'sha256:'+createHash('sha256').update(JSON.stringify(files)).digest('hex')}))",
    '} else process.exit(99)',
  ].join('\n')
  writeFileSync(join(bin, 'docker'), script, { mode: 0o755 })
  const python = join(bin, 'absent-python')
  const env = { ...f.environment, HEP_LAB_ROOT: f.root, HEP_ROOT: launchProgram, HARNESS_PROGRAM_ROOT: launchProgram,
    HARNESS_PLATFORM_SERVICE_ROOT: launchProgram, HARNESS_ASSET_ROOT: f.input.repository, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HARNESS_MANAGER_DSH_HOME: managerHome, HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace,
    HEP_NODE: node, HARNESS_NODE: node, HEP_PYTHON: python, HARNESS_PYTHON: python }
  const call = (...flags) => {
    const entry = join(launchProgram, 'packages/tooling/hep-deploy/platform-support/hep')
    const result = spawnSync(entry, ['instance', '--repo', f.input.repository, 'up', '--source', currentSource, '--name', name, '--mode',
      'eval', '--port', '31917', '--image-id', image, '--replace', ...flags], { env, cwd: f.root, encoding: 'utf8', timeout: 90_000 })
    if (result.error) throw result.error
    return result
  }
  return { ...f, call, attempted }
}

test('公开同名 up 预览、拒绝过期摘要并提交受控 HOME 切换', t => {
  const f = publicFixture(t), original = readFileSync(f.patch, 'utf8')
  const dry = f.call('--dry-run')
  assert.equal(dry.status, 0, dry.stderr)
  const receipt = JSON.parse(dry.stdout).native_mcp_home
  assert.equal(receipt.before_digest, digest(original))
  const stale = f.call('--expected-native-mcp-home-digest', 'sha256:' + '0'.repeat(64))
  assert.equal(stale.status, 1, stale.stderr)
  assert.match(stale.stderr, /事务摘要已变化/)
  assert.equal(readFileSync(f.patch, 'utf8'), original)
  const deployed = f.call('--expected-native-mcp-home-digest', receipt.digest)
  assert.equal(deployed.status, 0, deployed.stderr)
  assert.equal(existsSync(f.attempted), true)
  assert.deepEqual(JSON.parse(deployed.stdout).native_mcp_home, receipt)
  assert.equal(digest(readFileSync(f.patch)), receipt.after_digest)
  assert.equal(readFileSync(join(f.home, 'session.jsonl'), 'utf8'), '保留原生会话\n')
  assert.equal(JSON.parse(readFileSync(f.registration)).native_mcp, true)
})

test('公开同名 up 启动失败后恢复原生 HOME、Compose 和登记字节', t => {
  const f = publicFixture(t, { startFails: true })
  const previous = [f.patch, f.compose, f.registration].map(path => readFileSync(path))
  const dry = f.call('--dry-run')
  assert.equal(dry.status, 0, dry.stderr)
  const applied = f.call('--expected-native-mcp-home-digest', JSON.parse(dry.stdout).native_mcp_home.digest)
  assert.equal(applied.status, 1, applied.stderr)
  assert.equal(existsSync(f.attempted), true, applied.stderr)
  assert.equal(applied.stdout, '')
  assert.match(applied.stderr, /已恢复原有 HOME 配置与启动登记/)
  assert.deepEqual([f.patch, f.compose, f.registration].map(path => readFileSync(path)), previous)
  assert.equal(readFileSync(join(f.home, 'session.jsonl'), 'utf8'), '保留原生会话\n')
})
