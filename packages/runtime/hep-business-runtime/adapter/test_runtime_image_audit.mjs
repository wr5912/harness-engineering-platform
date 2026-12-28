import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

const repo = resolve(import.meta.dirname, '../../../..')
const auditFilename = 'packages/runtime/hep-business-runtime/adapter/managed-instance-runtime-image-audit.mts'
const fingerprintLabel = 'org.harness-engineering-platform.dsh.image-build-fingerprint'
const legacyLabel = 'org.ai-agent-harness.dsh.image-build-fingerprint'
const imageId = number => 'sha256:' + number.toString(16).padStart(64, '0')

function fixture(t, postgres = false) {
  const root = mkdtempSync(join(tmpdir(), 'hep-image-audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data'), program = join(root, 'program'), instances = join(data, '.hep/state/instances')
  const log = join(root, 'docker-calls.jsonl'), state = join(root, 'docker-fixture.json'), bin = join(root, 'bin')
  const write = (path, bytes, mode = 0o600) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { mode })
  }
  const json = (path, value) => write(path, JSON.stringify(value))
  json(join(data, 'workspace.json'), { schemaVersion: 1, id: 'workspace-audit', legacyRoots: [join(root, 'prior-data')] })
  const config = join(program, 'config')
  write(join(config, 'hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=' + postgres + '\nHEP_DATABASE_URL_FILE=' + join(config, 'database-url') + '\n')
  write(join(config, 'database-url'), 'postgresql://fixture@127.0.0.1:1/not-used\n')
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support'))
  symlinkSync(join(repo, 'packages/tooling/hep-deploy/platform-support/plugin'), join(program, 'packages/tooling/hep-deploy/platform-support/plugin'), 'dir')
  mkdirSync(dirname(join(program, auditFilename)), { recursive: true })
  symlinkSync(join(repo, auditFilename), join(program, auditFilename))
  const docker = { projects: {}, containers: {}, images: {} }
  const commands = [
    '#!' + process.execPath,
    "import { spawnSync } from 'node:child_process'",
    "import { appendFileSync, openSync, readFileSync } from 'node:fs'",
    "const argv = process.argv.slice(2)",
    "appendFileSync(process.env.FIXTURE_AUDIT_CALLS, JSON.stringify(argv) + '\\n')",
    "const lock = openSync('/run/lock/harness-engineering-platform-dsh-dev-startup.lock', 'r')",
    "const tookLock = spawnSync('/usr/bin/flock', ['--nonblock', '3'], {stdio: ['ignore', 'ignore', 'ignore', lock]})",
    "if (tookLock.status !== 1) { console.error('fixture expected the real instance lock'); process.exit(91) }",
    "const state = JSON.parse(readFileSync(process.env.FIXTURE_AUDIT_DOCKER, 'utf8'))",
    "if (argv[0] === 'ps' && argv.includes('-a') && argv.includes('label=com.docker.compose.service=dsh')) {",
    "  const prefix = 'label=com.docker.compose.project='",
    "  const key = argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length)",
    "  const target = state.projects[key]",
    "  if (target?.missing) { console.error('fixture ps unavailable'); process.exit(1) }",
    "  if (target) console.log(JSON.stringify(target)); process.exit(0)",
    "}",
    "if (argv[0] === 'inspect' && argv[1] === '--format' && argv[2] === '{{.Image}}') {",
    "  const image = state.containers[argv[3]]",
    "  if (!image) process.exit(1); console.log(image); process.exit(0)",
    "}",
    "if (argv[0] === 'image' && argv[1] === 'inspect' && argv.includes('--format')) {",
    "  const image = state.images[argv[2]]",
    "  if (image?.error) { console.error(image.error); process.exit(1) }",
    "  if (!image) { console.error('No such image'); process.exit(1) }",
    "  console.log(JSON.stringify(image)); process.exit(0)",
    "}",
    "console.error('unexpected Docker operation'); process.exit(92)",
  ]
  write(join(bin, 'docker'), commands.join('\n') + '\n', 0o755)
  const missingPython = join(root, 'missing-python')
  const env = { ...process.env, FIXTURE_AUDIT_CALLS: log, FIXTURE_AUDIT_DOCKER: state, HOME: root,
    PATH: bin + ':' + process.env.PATH, HEP_ROOT: repo, HARNESS_PROGRAM_ROOT: repo, HARNESS_PLATFORM_SERVICE_ROOT: program,
    HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data, HARNESS_INSTANCE_STATE_ROOT: instances,
    HEP_NODE: process.execPath, HEP_PYTHON: missingPython, HARNESS_PYTHON: missingPython,
  }
  function run(binary, args) {
    json(state, docker)
    return spawnSync(binary, args, { cwd: repo, encoding: 'utf8', env, timeout: 25000 })
  }
  function add(name, number, { kind, running = true, file = true } = {}) {
    const id = imageId(number)
    const reportedImage = kind === 'different' ? imageId(number + 100) : id
    const manifest = { name, source_id: 'business:fixture', asset_root: data, workspace_id: 'workspace-audit',
      image_id: id, image_tag: 'hep-fixture:' + name, image_build_fingerprint: imageId(999), image_platform: 'linux/amd64' }
    if (kind === 'absent-id') delete manifest.image_id
    if (kind === 'no-platform') delete manifest.image_platform
    if (kind === 'foreign') manifest.asset_root = join(root, 'foreign-data')
    const manifestPath = join(instances, name, 'instance.json'), sessionPath = join(instances, name, 'dsh-home/sessions/retained.json')
    if (file) json(manifestPath, manifest)
    json(sessionPath, { state: 'untouched', name })
    const directory = kind === 'foreign-container' ? join(root, 'foreign-compose') : join(instances, name)
    const container = number.toString(16).padStart(12, '0')
    const target = { ID: container, ConfigFiles: join(directory, 'compose.yaml'), WorkingDir: directory, State: running ? 'running' : 'exited' }
    if (kind === 'query-failure') target.missing = true
    if (kind !== 'absent-container') docker.projects['dsh-dev-' + name] = target
    docker.containers[container] = reportedImage
    docker.images[id] = { Id: id, Architecture: 'amd64', Os: 'linux', Config: {
      Labels: { [kind === 'legacy' ? legacyLabel : fingerprintLabel]: imageId(999) } } }
    return { manifest, manifestPath, sessionPath, reportedImage }
  }
  return { root, data, program, instances, run, write, add, docker,
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [],
    audit: args => run(join(repo, 'packages/tooling/hep-deploy/platform-support/hep'), ['instance', ...args, 'runtime-image-audit']) }
}

test('镜像审计核对运行中和停止的实例，只读取实际镜像与登记差异', t => {
  const f = fixture(t), records = []
  for (const running of [false, true]) {
    for (const kind of ['valid', 'legacy', 'no-platform', 'different']) {
      const name = kind + (running ? '-running' : '-stopped')
      const entry = f.add(name, records.length + 1, { kind, running })
      records.push({ ...entry, name, kind, originalManifest: readFileSync(entry.manifestPath), originalSession: readFileSync(entry.sessionPath) })
    }
  }
  const result = f.audit(['--repo', f.data])
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.instances.length, records.length)
  for (const entry of records) {
    const observed = report.instances.find(item => item.name === entry.name)
    assert.equal(observed.image_id, entry.reportedImage, entry.name)
    assert.equal(observed.status, ['legacy', 'different'].includes(entry.kind) ? 'warning' : 'available', entry.name)
    if (entry.kind === 'legacy') assert.match(observed.warning, /旧版标签/)
    if (entry.kind === 'different') assert.match(observed.warning, /实际镜像 .* 与登记 .* 不同/)
    assert.deepEqual(readFileSync(entry.manifestPath), entry.originalManifest)
    assert.deepEqual(readFileSync(entry.sessionPath), entry.originalSession)
  }
  assert.equal(f.calls().length, records.length * 3)
  assert.ok(f.calls().filter(([action]) => action === 'ps').every(args => args.includes('-a')))
  assert.ok(f.calls().every(([action, subcommand]) => action === 'ps' || action === 'inspect' || action === 'image' && subcommand === 'inspect'))
})

test('镜像审计保留现有登记，区分查询失败、未知所有权与缺少镜像记录', t => {
  const f = fixture(t)
  f.add('foreign', 1, { kind: 'foreign' })
  f.add('funny-compose', 2, { kind: 'foreign-container' })
  f.add('unavailable', 3, { kind: 'query-failure' })
  f.add('no-id', 4, { kind: 'absent-id' })
  f.add('absent', 5, { kind: 'absent-container' })
  const broken = join(f.instances, 'broken', 'instance.json')
  f.write(broken, '{"api_key":"fixture-private-malformed"')
  f.add('private-error', 6)
  f.docker.images[imageId(6)] = { error: 'Docker unavailable: Bearer fixture-private-bearer; api_key=fixture-private-key' }
  const result = f.audit(['--repo=' + f.data])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-private/)
  const byName = Object.fromEntries(JSON.parse(result.stdout).instances.map(entry => [entry.name, entry]))
  assert.deepEqual(Object.keys(byName), ['broken', 'funny-compose', 'no-id', 'private-error', 'unavailable'])
  assert.match(byName.broken.error, /登记无法读取/)
  assert.match(byName['funny-compose'].error, /无法确认容器归属/)
  assert.match(byName['no-id'].warning, /未登记镜像 ID/)
  assert.match(byName['private-error'].error, /REDACTED/)
  assert.match(byName.unavailable.error, /未能查询当前容器镜像/)
  assert.equal(readFileSync(broken, 'utf8'), '{"api_key":"fixture-private-malformed"')
  assert.ok(!f.calls().some(args => args.includes('label=com.docker.compose.project=dsh-dev-foreign')))
})

test('PostgreSQL 镜像审计沿现行登记权威，读取失败不回退，平台报告不阻断', t => {
  const f = fixture(t, true)
  f.add('file-only', 1)
  const { manifest } = f.add('registered', 2, { file: false, kind: 'different' })
  const registry = join(f.program, 'packages/tooling/hep-deploy/platform-support/store/instances.mts')
  f.write(registry, 'export async function listInstances() { return ' + JSON.stringify([{ payload: manifest }]) + ' }\n')
  const result = f.audit([])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).instances.map(entry => [entry.name, entry.status]), [['registered', 'warning']])
  assert.ok(!f.calls().some(args => args.includes('label=com.docker.compose.project=dsh-dev-file-only')))
  const caller = "const {reportBusinessRuntimeImages} = await import('./packages/tooling/hep-deploy/business-readiness.mts'); await reportBusinessRuntimeImages(process.argv[1], process.argv[2])"
  const warning = f.run(process.execPath, ['--input-type=module', '-e', caller, f.program, f.data])
  assert.equal(warning.status, 0, warning.stderr)
  assert.match(warning.stderr, /提醒：实例 registered Runtime：.*实际镜像/)
  f.write(registry, 'export async function listInstances() { throw new Error("fixture query failed: postgresql://user:fixture-private-password@127.0.0.1/database") }\n')
  const before = f.calls().length
  const failed = f.audit([])
  assert.equal(failed.status, 1, failed.stdout)
  assert.match(failed.stderr, /fixture query failed/)
  assert.doesNotMatch(failed.stderr, /fixture-private-password/)
  const diagnostics = f.run(process.execPath, ['--input-type=module', '-e', caller, f.program, f.data])
  assert.equal(diagnostics.status, 0, diagnostics.stderr)
  assert.match(diagnostics.stderr, /Runtime 镜像诊断未完成，平台继续启动/)
  assert.doesNotMatch(diagnostics.stderr, /fixture-private-password/)
  assert.equal(f.calls().length, before)
})
