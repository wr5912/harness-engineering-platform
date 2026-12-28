import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { contract, gcDirectory, initInstanceWorkspace, inspectLayout } from '@harness-engineering-platform/hep-context/directory-layout'
import { dockerCommands, installInstanceIoFixture } from './fixtures/managed-instance.mts'

const program = resolve(import.meta.dirname, '../../../..')
const cli = join(program, 'apps/cli/hep'), name = 'adopt-probe', workspace = 'workspace-adopt-fixture'
const old = `dsh-dev-${name}`, project = `hep-${workspace}-${name}`
const homeKey = `${old}-home`, oldHome = `${old}_${homeKey}`, newHome = `${project}_${project}-home`
const image = 'sha256:' + 'a'.repeat(64), container = 'b'.repeat(64)
const read = path => JSON.parse(readFileSync(path, 'utf8'))

function dockerFixture(config) {
  return `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
const fixture = ${JSON.stringify(config)}
const { old, project, oldHome, newHome, image, container, state, log, compose, record } = fixture
const args = process.argv.slice(2), db = JSON.parse(readFileSync(state, 'utf8'))
const out = value => console.log(JSON.stringify(value))
const save = () => writeFileSync(state, JSON.stringify(db))
appendFileSync(log, JSON.stringify(args)+'\\n')
switch (args[0]) {
  case 'ps':
    if (db.unknown) process.exit(32)
    if (args.includes('label=com.docker.compose.project='+project)) { if (db.targetBusy) console.log(container); break }
    if (args.some(value=>value.startsWith('volume='))) { if (db.newHomeBusy) console.log(container); break }
    if (args.includes('label=com.docker.compose.project='+old) && db.container) {
      out({ID:container,Name:'old-container',State:db.container,Status:'Exited (0)',Service:'dsh',
        ConfigFiles:db.foreign ? '/different/compose.yaml' : compose, WorkingDir:dirname(compose)})
    } break
  case 'inspect':
    if (args[1] !== container) process.exit(101)
    out({Id:container, Image:db.wrongImage ? 'sha256:'+'d'.repeat(64):image,
      Mounts:[{Type:'volume',Name:db.wrongHome ? 'untrusted' : oldHome,Destination:'/var/lib/dsh'}]}); break
  case 'volume':
    if (args[1] === 'ls') {
      if (args.includes('name='+newHome) && (db.created || db.preexistingVolume)) console.log(newHome)
      if (args.includes('label=com.docker.compose.project='+old) && db.originalHome) console.log(oldHome)
    } else if (args[1] === 'create' && args.at(-1) === newHome) {
      const labels = Object.fromEntries(args.flatMap((arg,i)=>arg==='--label' ? [args[i+1].split('=')] : []))
      if (db.foreignVolumeAfterCreate) labels['io.hep.adoption']='other';
      db.created=labels; save(); console.log(newHome)
    } else if (args[1] === 'inspect' && args.at(-1) === newHome && db.created) {
      out({Name:newHome,Driver:'local',Scope:'local',Options:null,Labels:db.created})
    } else if (args[1] === 'rm' && args[2] === newHome && db.created) { db.created=null; save() }
    else process.exit(102)
    break
  case 'run':
    if (!args.includes(image) || !args.includes('type=volume,src='+oldHome+',dst=/from,readonly')
      || !args.includes('type=volume,src='+newHome+',dst=/to') || !db.created || !db.originalHome) process.exit(103)
    if (db.copyFails) { console.error('fixture copy failure'); process.exit(20) }
    db.copied=true; save(); break
  case 'rm':
    if (args[1] !== '-f' || !/^dsh-eval-driver-[a-f0-9]{32}$/.test(args[2])) process.exit(108)
    console.error('No such container'); process.exit(1)
  case 'compose':
    if (args.includes('config')) {
      if (db.configFails) { console.error('fixture config failure'); process.exit(21) }
      const config = JSON.parse(readFileSync(args[args.indexOf('-f')+1],'utf8'))
      if (config.name !== project || args[args.indexOf('--project-directory')+1] !== dirname(compose)) process.exit(104)
      if (db.concurrentManifest) writeFileSync(record, readFileSync(record,'utf8')+'\\n')
    } else if (args.includes('down') && args.includes(old)) {
      if (args.includes('--volumes') || args.includes('-v')) process.exit(105)
      if (db.downFails) { console.error('fixture down failure'); process.exit(22) }
      db.container=null; save()
      if (db.concurrentOnDown) writeFileSync(record, readFileSync(record,'utf8')+'\\n')
    } else process.exit(106)
    break
  default: process.exit(107)
}
`
}

function fixture(t, { named = false, pg = false, docker = {}, fullLayout = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-adopt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const control = join(root, 'hep-lab')
  const data = fullLayout ? join(control, contract.repositories.data) : join(root, 'data')
  const dir = join(data, '.hep/state/instances', name), binary = join(root, 'bin')
  const backups = join(data, '.hep/state/backups/instance-adoptions')
  const authority = join(root, 'program')
  const state = join(root, 'docker.json'), log = join(root, 'docker.jsonl'), home = join(dir, 'dsh-home')
  const record = join(dir, 'instance.json'), compose = join(dir, 'compose.yaml')
  if (fullLayout) {
    for (const path of Object.values(contract.repositories)) {
      const repository = join(control, path)
      mkdirSync(repository, { recursive: true })
      execFileSync('git', ['-C', repository, '-c', 'init.templateDir=', 'init', '-q'])
    }
    writeFileSync(join(control, 'manager-workspace/.manager-workspace'), '')
    initInstanceWorkspace(control, name)
  } else mkdirSync(dir, { recursive: true })
  mkdirSync(binary)
  installInstanceIoFixture(authority, pg)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  writeFileSync(record, JSON.stringify({ name, source_id: 'business:neutral-fixture', asset_root: data, project: old,
    container_name: name, port: 31889, image_id: image, ...(named ? {} : { home_directory: home }), mounts: {} }), { mode: 0o600 })
  if (!named) {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'saved-session'), '保留原会话和原路径')
  }
  const fallback = `${old}-fallback-${'a'.repeat(12)}`
  const composeText = `name: ${old}\nservices:\n  dsh:\n    image: fixture\n    ports: ["127.0.0.1:31889:31889"]\n`
    + (named ? `    volumes:\n      - {type: volume, source: ${homeKey}, target: /var/lib/dsh}\n`
      + `      - {type: volume, source: ${fallback}, target: /opt/node_modules, read_only: true}\n`
      + `volumes:\n  ${homeKey}: {}\n  ${fallback}: {}\n`
      + `x-hep-trusted-fallback-origin: {volume: ${fallback}, image_id: "${image}"}\n` : '')
  writeFileSync(compose, composeText)
  const config = { old, project, oldHome, newHome, image, container, state, log, compose, record }
  writeFileSync(state, JSON.stringify({ container: named ? 'exited' : null, originalHome: named, created: null, ...docker }))
  writeFileSync(join(binary, 'docker'), dockerFixture(config), { mode: 0o755 })
  const env = { ...process.env, PATH: binary + ':' + process.env.PATH, HARNESS_PLATFORM_SERVICE_ROOT: authority,
    HARNESS_ASSET_ROOT: data, HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python') }
  delete env.HEP_TEST_INSTANCE_REGISTRY
  delete env.HARNESS_INSTANCE_STATE_ROOT
  const call = (...options) => {
    const result = spawnSync(cli, ['instance', '--repo', data, 'adopt', name, ...options], { env, encoding: 'utf8', timeout: 30_000 })
    if (result.error) throw result.error
    return { ...result, value: result.stdout.trim() ? JSON.parse(result.stdout) : undefined }
  }
  return { root, control, data, dir, backups, home, record, compose, state, call, commands: () => dockerCommands(log) }
}

test('公开 Node adopt 无 Python 完成只读预览、原地采用、原字节备份和幂等查询', t => {
  const f = fixture(t, { fullLayout: true })
  const original = [readFileSync(f.compose), readFileSync(f.record)]
  const planned = f.call()
  assert.equal(planned.status, 0, planned.stderr)
  assert.deepEqual(planned.value, { name, previousProject: old, project, homeVolume: null, homeDirectory: f.home, status: 'planned' })
  assert.deepEqual(f.commands().map(args => args[0]), ['ps'])
  assert.deepEqual(readdirSync(f.dir).sort(), ['compose.yaml', 'dsh-home', 'instance.json', 'project-workspace'])
  assert.equal(existsSync(f.backups), false)
  assert.deepEqual([readFileSync(f.compose), readFileSync(f.record)], original)
  const apply = f.call('--apply')
  assert.equal(apply.status, 0, apply.stderr)
  assert.equal(apply.value.status, 'adopted')
  assert.equal(dirname(apply.value.backup), f.backups)
  assert.deepEqual([readFileSync(join(apply.value.backup, 'compose.yaml')), readFileSync(join(apply.value.backup, 'instance.json'))], original)
  assert.deepEqual(readdirSync(apply.value.backup).sort(), ['compose.yaml', 'instance.json'])
  assert.equal(read(f.record).port, 31889)
  assert.equal(read(f.record).home_directory, f.home)
  assert.equal(read(f.record).workspace_id, workspace)
  assert.equal(read(f.compose).services.dsh.container_name, project + '-dsh')
  assert.deepEqual(read(f.compose).services.dsh.labels, { 'io.hep.workspace': workspace, 'io.hep.instance': name })
  assert.equal(readFileSync(join(f.home, 'saved-session'), 'utf8'), '保留原会话和原路径')
  assert.ok(!f.commands().some(args => args.includes('down') || args[0] === 'run'))
  const count = f.commands().length
  assert.deepEqual(f.call('--apply').value, { name, project, status: 'already-adopted' })
  assert.equal(f.commands().length, count)
  assert.deepEqual(inspectLayout(f.control).issues, [])
  assert.throws(() => gcDirectory(f.control, relative(f.control, apply.value.backup)), /不属于定期 GC 范围/)
  const extra = join(apply.value.backup, 'extra')
  mkdirSync(extra)
  assert.deepEqual(inspectLayout(f.control).issues.map(({ code, path }) => [code, path]), [['undeclared_directory', relative(f.control, extra)]])
})

test('已停止的旧命名 HOME 按实际容器和不可变镜像复制，私有 Compose 重写只指向新卷', t => {
  const f = fixture(t, { named: true })
  const result = f.call('--apply')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.value.copiedHomeVolume, newHome)
  const state = read(f.state)
  assert.equal(state.originalHome, true)
  assert.equal(state.copied, true)
  assert.equal(state.container, null)
  const adopted = read(f.compose)
  assert.equal(adopted.volumes[project + '-home'].name, newHome)
  assert.equal(adopted.services.dsh.volumes[0].source, project + '-home')
  assert.equal(adopted.services.dsh.volumes[1].source, project + '-fallback')
  assert.equal(adopted['x-hep-trusted-fallback-origin'], undefined)
  const actions = f.commands()
  const order = [actions.findIndex(args => args.includes('config')), actions.findIndex(args => args[1] === 'create'),
    actions.findIndex(args => args[0] === 'run'), actions.findIndex(args => args.includes('down'))]
  assert.ok(order[0] >= 0)
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  const copy = actions[order[2]]
  assert.equal(copy[copy.indexOf('--network') + 1], 'none')
  assert.equal(copy[copy.indexOf('--pull') + 1], 'never')
  assert.ok(!actions.some(args => args[1] === 'rm'))
})

test('采用先拒绝 PG、运行容器、外部归属以及不明 Compose 卷', async t => {
  const cases = [
    ['PG', { pg: true }, /采用 PostgreSQL 实例登记前/],
    ['仍在运行', { docker: { container: 'running' } }, /必须先执行 hep instance stop/],
    ['其他工作区', { docker: { container: 'exited', foreign: true } }, /必须先执行 hep instance stop/],
    ['未知 Docker', { docker: { unknown: true } }, /必须先执行 hep instance stop/],
    ['目标已占用', { named: true, docker: { targetBusy: true } }, /目标 Compose 项目已经存在/],
    ['卷已存在', { named: true, docker: { preexistingVolume: true } }, /目标 HOME 卷已存在/],
    ['实际镜像不符', { named: true, docker: { wrongImage: true } }, /无法证明实际镜像与旧 HOME 卷归属/],
    ['旧 HOME 挂载不符', { named: true, docker: { wrongHome: true } }, /无法证明实际镜像与旧 HOME 卷归属/],
  ]
  for (const [name, options, error] of cases) await t.test(name, t => {
    const f = fixture(t, options)
    const result = f.call('--apply')
    assert.equal(result.status, 1)
    assert.match(result.stderr, error)
    if (options.pg) assert.deepEqual(f.commands(), [])
    assert.ok(!f.commands().some(args => args[0] === 'run' || args.includes('down') || args.includes('create')))
    assert.equal(existsSync(f.backups), false)
  })
  await t.test('自定义持久卷保留原声明', t => {
    const f = fixture(t)
    writeFileSync(f.compose, readFileSync(f.compose, 'utf8') + `volumes:\n  ${old}-authored: {}\n`)
    assert.match(f.call('--apply').stderr, /未知或外部卷/)
    assert.deepEqual(f.commands(), [])
  })
})

test('采用活动期间失败保留原字节，补偿仅回收本次确认且尚未使用的目标卷', async t => {
  for (const [label, docker, pattern, volumeKept] of [
    ['配置预检失败', { configFails: true }, /校验迁移后的 Compose 失败/, false],
    ['复制失败', { copyFails: true }, /离线复制 HOME 失败/, false],
    ['同名卷被替换', { foreignVolumeAfterCreate: true }, /本次迁移身份无法确认/, true],
    ['旧容器未卸载', { downFails: true }, /卸载旧 Compose 容器失败/, false],
    ['迁移前登记被修改', { concurrentManifest: true }, /instance.json 已变化/, false],
    ['卸载后登记被修改', { concurrentOnDown: true }, /instance.json 已变化/, true],
  ]) await t.test(label, t => {
    const f = fixture(t, { named: true, docker })
    const original = [readFileSync(f.compose, 'utf8'), readFileSync(f.record, 'utf8')]
    const result = f.call('--apply')
    assert.equal(result.status, 1)
    assert.match(result.stderr, pattern)
    assert.equal(readFileSync(f.compose, 'utf8'), original[0])
    assert.equal(readFileSync(f.record, 'utf8'), original[1] + (docker.concurrentManifest || docker.concurrentOnDown ? '\n' : ''))
    assert.equal(read(f.state).originalHome, true)
    assert.equal(Boolean(read(f.state).created), volumeKept)
    const [backup, extra] = readdirSync(f.backups)
    assert.equal(extra, undefined)
    assert.deepEqual(readdirSync(join(f.backups, backup)).sort(), ['compose.yaml', 'instance.json'])
    assert.ok(!f.commands().some(args => args[0] === 'volume' && args[1] === 'rm' && args[2] !== newHome))
    if (!docker.downFails && !docker.concurrentOnDown) assert.ok(!f.commands().some(args => args.includes('down')))
  })
})
