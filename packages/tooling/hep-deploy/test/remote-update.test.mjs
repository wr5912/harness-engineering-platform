import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { applyUpdate, cancelPreparation, decodeUpdate, encodeUpdate, inspectUpdate, prepareDependencyDelta, refreshMinimalData, remoteUpdateSource, updateRemote } from '../remote-update.mts'
import { bundlePaths, deployToolDirectory, deployToolLayout } from '../bundle-layout.mts'
import { platformBuildEntry } from '../build/platform-build-entry.mts'
import migrationLayout from '../mcp-migration-layout.json' with { type: 'json' }
import { initializeTestWorkspace } from '../../../../tests/support/resilience-program.mts'

const gitEnvironmentKeys = ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_OPTIONAL_LOCKS']
let gitEnvironment
test.beforeEach(() => {
  gitEnvironment = Object.fromEntries(gitEnvironmentKeys.map(key => [key, process.env[key]]))
  for (const key of gitEnvironmentKeys) delete process.env[key]
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'; process.env.GIT_CONFIG_NOSYSTEM = '1'; process.env.GIT_OPTIONAL_LOCKS = '0'
})
test.afterEach(() => { for (const key of gitEnvironmentKeys) { if (gitEnvironment[key] === undefined) delete process.env[key]; else process.env[key] = gitEnvironment[key] } })

const hash = value => createHash('sha256').update(value).digest('hex')
const git = (root, args, input) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', root, ...args], { input, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['pipe', 'pipe', 'pipe'] })
const indexPath = root => join(root, git(root, ['rev-parse', '--git-path', 'index']).toString().trim())
function interceptFs(t, name, intercept) {
  const original = fs[name]
  fs[name] = (...args) => intercept(original, args)
  syncBuiltinESMExports()
  t.after(() => { fs[name] = original; syncBuiltinESMExports() })
}
function advanceRepositories(update) {
  for (const repo of update.repositories) {
    const source = `${repo.root}-source`
    execFileSync('git', ['clone', '-q', repo.root, source])
    writeFileSync(join(source, 'asset'), 'new')
    git(source, ['add', 'asset'])
    git(source, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'update'])
    repo.commit = git(source, ['rev-parse', 'HEAD']).toString().trim()
    const bundle = join(source, 'delta.bundle')
    git(source, ['bundle', 'create', bundle, 'HEAD', `^${repo.before}`])
    repo.bundle = readFileSync(bundle).toString('base64')
  }
}
function fixture(t, { workspaceLayout = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'hep-update-test-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const workspace = workspaceLayout ? initializeTestWorkspace(join(base, 'installation')) : undefined
  if (!workspace) mkdirSync(join(base, 'platform-manager-dsh-home'))
  const target = { prefix: workspace?.program ?? join(base, 'program'), dataRoot: workspace?.data ?? join(base, 'data') }
  const repositories = Object.values(target).map(root => {
    if (!workspace) {
      mkdirSync(root)
      execFileSync('git', ['init', '-q', root])
    }
    writeFileSync(join(root, 'asset'), 'old')
    execFileSync('git', ['-C', root, 'add', '.'])
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'baseline'])
    const before = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD']).toString().trim()
    return { root, before, commit: before, files: [{ path: 'asset', before: hash('old'), content: Buffer.from('new').toString('base64'), mode: 0o644 }] }
  })
  mkdirSync(join(target.prefix, '.hep/state'), { recursive: true })
  writeFileSync(join(target.prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1, files: [], package: {}, data: {} }))
  return { base, workspace, target, update: { repositories, artifacts: [] } }
}

test('平台构建入口按所选快照声明选择，声明缺件不回退', t => {
  const { target: { prefix } } = fixture(t)
  const cwd = join(prefix, 'packages/tooling/hep-deploy/platform-support/plugin')
  const owner = join(prefix, 'packages/tooling/hep-deploy')
  const manifest = join(owner, 'package.json')
  const current = join(owner, 'build/platform-bundles.mts')
  const historical = join(cwd, 'build.mjs')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(owner, 'build'), { recursive: true })
  assert.throws(() => platformBuildEntry(prefix), /历史平台构建入口缺失.*platform-support\/plugin\/build\.mjs/)
  writeFileSync(historical, 'export {}\n')
  writeFileSync(manifest, JSON.stringify({ exports: { './cli': './cli.mts' } }))
  assert.deepEqual(platformBuildEntry(prefix), { file: historical, cwd, declared: false })

  writeFileSync(manifest, JSON.stringify({ exports: { './platform-bundles': './build/platform-bundles.mts' } }))
  assert.throws(() => platformBuildEntry(prefix), /平台构建公开入口缺失.*build\/platform-bundles\.mts/)
  writeFileSync(current, 'export {}\n')
  assert.deepEqual(platformBuildEntry(prefix), { file: current, cwd, declared: true })
  writeFileSync(manifest, JSON.stringify({ exports: { './platform-bundles': '../../packages/tooling/hep-deploy/platform-support/plugin/build.mjs' } }))
  assert.throws(() => platformBuildEntry(prefix), /平台构建公开入口声明无效.*platform-bundles/)
})

test('平台构建入口拒绝所选快照中的外部链接', t => {
  const { target: { prefix, dataRoot } } = fixture(t)
  const cwd = join(prefix, 'packages/tooling/hep-deploy/platform-support/plugin')
  const owner = join(prefix, 'packages/tooling/hep-deploy')
  const external = join(dataRoot, 'unrelated-build.mjs')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(join(owner, 'build'), { recursive: true })
  writeFileSync(external, 'export {}\n')
  symlinkSync(external, join(cwd, 'build.mjs'))
  assert.throws(() => platformBuildEntry(prefix), /平台构建入口必须是所选程序根内的实体文件/)

  writeFileSync(join(owner, 'package.json'), JSON.stringify({ exports: { './platform-bundles': './build/platform-bundles.mts' } }))
  symlinkSync(external, join(owner, 'build/platform-bundles.mts'))
  assert.throws(() => platformBuildEntry(prefix), /平台构建入口必须是所选程序根内的实体文件/)
})

test('远端脚本从目标安装解析工具布局并使用所属的暂存目录', t => {
  const program = fileURLToPath(new URL('../../../../', import.meta.url))
  const target = JSON.stringify(program)
  const { prefix } = fixture(t).target
  const source = remoteUpdateSource() + `\nconsole.log(JSON.stringify([
    programDeployLayout(${target}, true), platformLifecycleEntry(${target}),
    createWorkspaceOperation(${JSON.stringify(prefix)}, 'update-wire'),
  ]))`
  assert.equal(source.split('\n').some(line => line.startsWith('import ') && line.includes('platform-build-entry.mts')), false)
  const result = execFileSync(process.execPath, ['--input-type=module-typescript', '-'], { input: source, encoding: 'utf8' })
  const [layout, entry, scratch] = JSON.parse(result)
  assert.equal(layout, deployToolLayout)
  assert.equal(entry, fileURLToPath(new URL('../platform-lifecycle.mts', import.meta.url)))
  assert.ok(scratch.startsWith(join(prefix, '.tmp/work/operation-update-wire-')))
  assert.ok(statSync(scratch).isDirectory())
})

test('远端按目标程序选择历史生命周期，当前声明缺件或异根时拒绝', t => {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-lifecycle-target-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prefix = join(root, 'program with spaces'), tool = join(prefix, 'packages/tooling/hep-deploy')
  mkdirSync(join(prefix, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  mkdirSync(tool, { recursive: true })
  const historical = join(prefix, 'platform/lifecycle.mts')
  mkdirSync(dirname(historical), { recursive: true })
  writeFileSync(historical, 'export {}')
  const source = remoteUpdateSource() + `\ntry { console.log(platformLifecycleEntry(${JSON.stringify(prefix)})) }
catch (error) { console.log(error.message) }`
  const selected = () => execFileSync(process.execPath, ['--input-type=module-typescript', '-'], { input: source, encoding: 'utf8' }).trim()
  assert.equal(selected(), historical)
  const name = '@harness-engineering-platform/hep-deploy'
  writeFileSync(join(tool, 'package.json'), JSON.stringify({ name, exports: { './platform-lifecycle': './platform-lifecycle.mts' } }))
  assert.match(selected(), /生命周期入口声明无效或同时含旧实现/)
  rmSync(historical)
  assert.match(selected(), /缺少生命周期入口实体文件/)
  const other = join(root, 'foreign.mts')
  writeFileSync(other, 'export {}')
  symlinkSync(other, join(tool, 'platform-lifecycle.mts'))
  assert.match(selected(), /缺少生命周期入口实体文件/)
})

test('恢复增量部署时可取消带锁定 pnpm 的离线准备，保留其他进程', t => {
  const target = { prefix: '/hep-test/program', dataRoot: '/hep-test/data' }
  const currentScript = join(target.prefix, 'packages/tooling/hep-deploy/profile/prepare.mts')
  const previousScript = join(target.prefix, 'packages/tooling/hep-deploy/platform-support/profile/prepare.mts')
  const pythonScript = join(target.prefix, 'platform/dsh-platform-internal.py')
  let launch = ['node', currentScript]
  const parents = new Map([[51001, 51002], [51002, 51003], [51003, 1], [51004, 51001], [51005, 1]])
  let prepareArgs = ['prepare', '--offline', '--native-pnpm', '/hep-test/.hep/toolchain/installed/pnpm']
  interceptFs(t, 'readFileSync', (original, args) => {
    const [, pid, file] = /^\/proc\/(\d+)\/(\w+)$/.exec(String(args[0])) ?? []
    if (file === 'status') return `PPid:\t${parents.get(Number(pid))}\n`
    if (file === 'cmdline' && pid === '51001') return [...launch, ...prepareArgs].join('\0')
    if (file === 'cmdline' && pid === '51003') return 'node\0--input-type=module-typescript\0'
    if (file === 'environ' && pid === '51001') return `HARNESS_ASSET_ROOT=${target.dataRoot}\0`
    return original(...args)
  })
  interceptFs(t, 'readdirSync', (original, args) => args[0] === '/proc' ? [...parents.keys()].map(String) : original(...args))
  const terminate = t.mock.method(process, 'kill', () => true)
  for (const validArgs of [prepareArgs, ['prepare', '--offline']]) {
    prepareArgs = validArgs
    assert.deepEqual(cancelPreparation(target, 51001), { status: 'prepare-cancelled', pid: 51001 })
  }
  launch = ['node', previousScript]
  assert.deepEqual(cancelPreparation(target, 51001), { status: 'prepare-cancelled', pid: 51001 })
  launch = ['python3', '-S', pythonScript]
  assert.deepEqual(cancelPreparation(target, 51001), { status: 'prepare-cancelled', pid: 51001 })
  launch = ['node', 'unrelated.mjs', currentScript]
  assert.throws(() => cancelPreparation(target, 51001), /增量工具启动的离线准备进程/)
  launch = ['node', currentScript]
  prepareArgs = ['start', '--offline', '--native-pnpm', '/hep-test/.hep/toolchain/installed/pnpm']
  assert.throws(() => cancelPreparation(target, 51001), /增量工具启动的离线准备进程/)
  assert.deepEqual(terminate.mock.calls.map(call => call.arguments), [
    [51004, 'SIGTERM'], [51001, 'SIGTERM'], [51004, 'SIGTERM'], [51001, 'SIGTERM'],
    [51004, 'SIGTERM'], [51001, 'SIGTERM'],
    [51004, 'SIGTERM'], [51001, 'SIGTERM'],
  ])
})

test('取消只终止本次远端调用的真实 TypeScript prepare 进程及其子树', { timeout: 15_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-cancel-prepare-'))
  const target = { prefix: join(root, 'program with spaces'), dataRoot: join(root, 'data') }
  const prepare = join(target.prefix, 'packages/tooling/hep-deploy/profile/prepare.mts')
  const lifecycle = join(target.prefix, 'platform/lifecycle.mts'), receipt = join(root, 'pid')
  mkdirSync(join(prepare, '..'), { recursive: true })
  mkdirSync(join(lifecycle, '..'), { recursive: true })
  writeFileSync(prepare, `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 100)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ pid: process.pid, child: child.pid }))
setInterval(() => {}, 100)
`)
  writeFileSync(lifecycle, `import { spawnSync } from 'node:child_process'
const child = spawnSync(process.execPath, [${JSON.stringify(prepare)}, 'prepare', '--offline', '--native-pnpm', '/fixture/pnpm'], { stdio: 'ignore' })
console.log(JSON.stringify({ status: child.status, signal: child.signal }))
`)
  const owner = spawn(process.execPath, ['--input-type=module-typescript', '-e',
    `import { spawnSync } from 'node:child_process'; spawnSync(process.execPath, [${JSON.stringify(lifecycle)}], { stdio:'inherit' })`],
    { detached: true, env: { ...process.env, HARNESS_ASSET_ROOT: target.dataRoot } })
  const neighbour = spawn(process.execPath, ['-e', 'setInterval(() => {}, 100)'], { stdio: 'ignore' })
  const exit = child => new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
  const ownerExit = exit(owner), neighbourExit = exit(neighbour)
  t.after(async () => {
    if (owner.exitCode === null && owner.signalCode === null) {
      try { process.kill(-owner.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    if (neighbour.exitCode === null && neighbour.signalCode === null) neighbour.kill()
    await Promise.all([ownerExit, neighbourExit])
    rmSync(root, { recursive: true, force: true })
  })
  let result = ''
  owner.stdout.setEncoding('utf8').on('data', text => { result += text })
  for (let i = 0; i < 120 && !existsSync(receipt); i++) await delay(25)
  const pids = JSON.parse(readFileSync(receipt, 'utf8'))
  assert.throws(() => cancelPreparation({ ...target, dataRoot: join(root, 'other') }, pids.pid), /增量工具启动的离线准备进程/)
  assert.deepEqual(cancelPreparation(target, pids.pid), { status: 'prepare-cancelled', pid: pids.pid })
  assert.equal(await ownerExit, 0)
  assert.equal(JSON.parse(result).signal, 'SIGTERM')
  assert.doesNotThrow(() => process.kill(neighbour.pid, 0))
  const childState = () => {
    try { return readFileSync(`/proc/${pids.child}/stat`, 'utf8').split(') ').at(-1)[0] }
    catch (error) { if (error.code === 'ENOENT') return; throw error }
  }
  for (let i = 0; i < 50 && childState() && childState() !== 'Z'; i++) await delay(20)
  assert.ok([undefined, 'Z'].includes(childState()))
})

test('增量更新保留 inode、现场配置及无关改动；dry-run 和重试不覆盖', t => {
  const { target, update } = fixture(t), file = join(target.prefix, 'asset'), inode = statSync(file).ino
  mkdirSync(join(target.dataRoot, 'config')); writeFileSync(join(target.dataRoot, 'config/local.json'), 'live')
  writeFileSync(join(target.dataRoot, 'unrelated'), 'parallel')
  assert.equal(applyUpdate({ ...target, dryRun: true }, update).status, 'planned')
  assert.equal(readFileSync(file, 'utf8'), 'old')
  const report = applyUpdate(target, update)
  assert.equal(report.status, 'updated'); assert.equal(report.files, 2)
  assert.equal(readFileSync(file, 'utf8'), 'new'); assert.equal(statSync(file).ino, inode)
  assert.equal(readFileSync(join(target.dataRoot, 'config/local.json'), 'utf8'), 'live')
  assert.equal(readFileSync(join(target.dataRoot, 'unrelated'), 'utf8'), 'parallel')
  assert.equal(statSync(report.backup).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(join(target.prefix, '.tmp/work')), [])
  assert.ok(readdirSync(report.backup).every(name => !name.endsWith('.next') && !name.endsWith('.bundle') && name !== 'dependencies'))
  assert.equal(applyUpdate(target, update).status, 'unchanged')
  assert.equal(inspectUpdate(target).program, update.repositories[0].before)
})

test('远端更新在修改安装清单前拒绝符号链接暂存', t => {
  const { target, update } = fixture(t)
  const manifest = join(target.prefix, '.hep/state/installation.json')
  const before = readFileSync(manifest), mode = statSync(manifest)
  symlinkSync(target.dataRoot, join(target.prefix, '.tmp'), 'dir')
  assert.throws(() => applyUpdate(target, update), /存储位置须为实体目录/)
  assert.deepEqual(readFileSync(manifest), before)
  assert.equal(statSync(manifest).mtimeMs, mode.mtimeMs)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'old')
  assert.equal(existsSync(join(target.prefix, '.hep/state/deploy-update.lock')), false)
  assert.equal(existsSync(join(target.dataRoot, 'work')), false)
})

test('增量核对只读 Git index，即使 Git 默认会刷新同内容文件的 stat 缓存', t => {
  const { target, update } = fixture(t)
  git(target.dataRoot, ['config', 'diff.autoRefreshIndex', 'true'])
  const file = join(target.dataRoot, 'asset')
  utimesSync(file, 1_000_000, 1_000_000)
  const before = readFileSync(indexPath(target.dataRoot))
  assert.equal(applyUpdate({ ...target, dryRun: true }, update).status, 'planned')
  assert.deepEqual(readFileSync(indexPath(target.dataRoot)), before)
  assert.equal(readFileSync(file, 'utf8'), 'old')
})

function localUpdateSources(target, sourcesRoot) {
  if (sourcesRoot) mkdirSync(sourcesRoot)
  const sources = [target.prefix, target.dataRoot].map(root => {
    const source = sourcesRoot ? join(sourcesRoot, basename(root)) : `${root}-source`
    execFileSync('git', ['clone', '-q', root, source])
    writeFileSync(join(source, 'asset'), 'new')
    return source
  })
  const program = sources[0]
  const tools = join(program, 'packages/tooling/hep-deploy')
  mkdirSync(join(tools, 'build'), { recursive: true })
  const buildTools = ['build-env', 'build-npm', 'pnpm-lock', 'source-build']
  const exports = Object.fromEntries(['platform-bundles', ...buildTools].map(name => [`./${name}`, `./build/${name}.mts`]))
  exports['./platform-lifecycle'] = './platform-lifecycle.mts'
  writeFileSync(join(tools, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/hep-deploy',
    exports }))
  for (const name of buildTools) writeFileSync(join(tools, `build/${name}.mts`), 'export {}\n')
  writeFileSync(join(tools, 'cli.mts'), 'export {}\n')
  writeFileSync(join(tools, 'install.sh'), '#!/bin/sh\n')
  for (const name of ['platform-lifecycle', 'mcp-migrate']) {
    writeFileSync(join(tools, `${name}.mts`), `export * from ${JSON.stringify(new URL(`../${name}.mts`, import.meta.url).href)}\n`)
  }
  writeFileSync(join(tools, 'verify.mts'), 'export const verifyDeployment = async () => ({ok:true,checks:[]})\n')
  for (const directory of ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']) {
    mkdirSync(join(program, directory, 'node_modules'), { recursive: true })
    writeFileSync(join(program, directory, '.gitignore'), 'node_modules/\nlib/\nbusiness/\n')
  }
  writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/build.mjs'), 'throw new Error("不得回退到历史平台构建入口")\n')
  writeFileSync(join(tools, 'build/platform-bundles.mts'), `import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
assert.ok(process.env.TMPDIR?.startsWith(${JSON.stringify(join(program, '.tmp/work/operation-prepare-update-'))}));
assert.equal(process.env.TMP, process.env.TMPDIR);
assert.equal(process.env.TEMP, process.env.TMPDIR);
for (const directory of ['lib','business']) {mkdirSync(directory,{recursive:true});writeFileSync(directory+'/index.js','built')}
const web = new URL('../../../../apps/web/dsh-adapter/lib/', import.meta.url)
mkdirSync(web, {recursive:true}); writeFileSync(new URL('index.js', web), 'built')\n`)
  // business 是生成的发布描述，不是有独立 node_modules 的依赖项目。
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/business'), { recursive: true })
  writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/business/package.json'), '{"type":"module"}')
  git(program, ['add', '-f', 'packages/tooling/hep-deploy/platform-support/plugin/business/package.json'])
  for (const source of sources) {
    execFileSync('git', ['-C', source, 'add', '.'])
    execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'update'])
  }
  mkdirSync(join(target.prefix, '.hep/toolchain/installed/bin'), { recursive: true }); writeFileSync(join(target.prefix, '.hep/toolchain/installed/bin/hep-env.sh'), 'export HEP_OFFLINE=1\n')
  mkdirSync(join(target.prefix, '.hep/toolchain/installed/node/bin'), { recursive: true })
  symlinkSync(process.execPath, join(target.prefix, '.hep/toolchain/installed/node/bin/node'))
  return sources
}

test('本机安装目录复用增量工具，冻结提交、预演、应用和重试均保留现场数据', t => {
  const { target } = fixture(t)
  const sources = localUpdateSources(target)
  const program = sources[0]
  mkdirSync(join(target.dataRoot, 'config')); writeFileSync(join(target.dataRoot, 'config/local.json'), 'private-local')
  // 来源工作树的未提交内容不得混入冻结的安装更新。
  writeFileSync(join(program, 'asset'), 'uncommitted')
  writeFileSync(join(program, 'packages/tooling/hep-deploy/build/platform-bundles.mts'), 'throw new Error("不得执行未提交的平台构建内容")\n')
  assert.equal(updateRemote(undefined, { ...target, dryRun: true }, ...sources), 0)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'old')
  assert.equal(updateRemote(undefined, target, ...sources), 0)
  for (const root of [target.prefix, target.dataRoot]) assert.equal(readFileSync(join(root, 'asset'), 'utf8'), 'new')
  assert.equal(readFileSync(join(target.prefix, 'packages/tooling/hep-deploy/platform-support/plugin/lib/index.js'), 'utf8'), 'built')
  assert.equal(readFileSync(join(target.prefix, 'packages/tooling/hep-deploy/platform-support/plugin/business/package.json'), 'utf8'), '{"type":"module"}')
  assert.equal(JSON.parse(readFileSync(join(target.prefix, '.hep/state/installation.json'))).package.deployLayout, 'tooling-deploy-v1')
  assert.equal(readFileSync(join(target.dataRoot, 'config/local.json'), 'utf8'), 'private-local')
  assert.equal(updateRemote(undefined, target, ...sources), 0)
  assert.deepEqual(readdirSync(join(program, '.tmp/work')), [])
  assert.deepEqual(readdirSync(join(target.prefix, '.tmp/work')), [])
})

function installedActivation(target, programSource) {
  const { prefix, dataRoot } = target
  mkdirSync(join(prefix, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  mkdirSync(join(prefix, deployToolDirectory), { recursive: true })
  for (const file of ['package.json', 'platform-lifecycle.mts']) {
    writeFileSync(join(prefix, deployToolDirectory, file), readFileSync(join(programSource, deployToolDirectory, file)))
  }
  for (const path of ['.hep/state/platform-service', '.hep/state/credentials']) mkdirSync(join(dataRoot, path), { recursive: true })
  writeFileSync(join(dataRoot, '.hep/state/credentials/admin.json'), '{"username":"fixture","password":"fixed"}')
  const state = join(dataRoot, '.hep/state/platform-service/state.json')
  const script = join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  writeFileSync(script, `#!${process.execPath}
import { createServer } from 'node:http'
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { processBirth } from ${JSON.stringify(pathToFileURL(join(prefix, deployToolDirectory, 'platform-lifecycle.mts')).href)}
const prefix = ${JSON.stringify(prefix)}, dataRoot = ${JSON.stringify(dataRoot)}, state = ${JSON.stringify(state)}
const action = process.argv[2]
if (action !== 'serve') appendFileSync(prefix + '/actions', action + '\\n')
if (action === 'serve') {
  const server = createServer((req, res) => {
    if (req.url === '/hep/login') return res.writeHead(303, { 'Set-Cookie': 'session=test' }).end()
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/hep/readyz') return res.end(JSON.stringify({ ready: true }))
    if (req.url === '/hep/healthz') return res.end(JSON.stringify({ alive: true }))
    res.end(JSON.stringify({ result: { ok: true, value: { items: [{ sessionId: 'existing-session' }] } } }))
  })
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    writeFileSync(state, JSON.stringify({ pid: process.pid, birth: processBirth(process.pid), host: '127.0.0.1', port, url: 'http://127.0.0.1:' + port + '/hep/', dataRoot, programRoot: prefix }))
  })
} else if (action === 'stop') {
  process.kill(JSON.parse(readFileSync(state)).pid, 'SIGTERM'); unlinkSync(state)
} else if (action === 'prepare') {
  if (JSON.parse(readFileSync(dataRoot + '/mcp/manager.json')).schemaVersion !== 2) throw new Error('prepare saw v1')
  if (existsSync(prefix + '/interrupt-prepare')) process.kill(process.pid, 'SIGTERM')
} else if (action === 'start') {
  spawn(process.execPath, [process.argv[1], 'serve'], { detached: true, stdio: 'ignore' }).unref()
  for (let i = 0; !existsSync(state) && i < 500; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  if (!existsSync(state)) throw new Error('fixture failed to start')
}
`, { mode: 0o755 })
  const start = () => execFileSync(process.execPath, [script, 'start'])
  const cleanup = () => { if (existsSync(state)) execFileSync(process.execPath, [script, 'stop']) }
  return { start, cleanup, state }
}

function migrationActivationFixture(t) {
  const { base, workspace, target } = fixture(t, { workspaceLayout: true })
  const sources = localUpdateSources(target, join(base, 'sources'))
  return { target, sources, service: installedActivation(target, sources[0]), managerHome: workspace.home }
}

test('官方增量激活预检 MCP 并存冲突，准备中断回滚现场文件，同批次重试只迁移一次', t => {
  const { target, sources, service } = migrationActivationFixture(t)
  const manager = join(target.dataRoot, 'mcp/manager.json')
  const sidecar = join(target.dataRoot, migrationLayout.sidecars.previous)
  const catalog = join(target.dataRoot, '.hep/state/mcp/cache/host/manager.json')
  const older = join(target.dataRoot, 'config/mcp-manager.json')
  const pending = join(target.prefix, '.hep/state/deploy-activation.json')
  for (const path of [dirname(manager), dirname(sidecar), dirname(catalog), dirname(older)]) mkdirSync(path, { recursive: true })
  const original = '{"schemaVersion":1,"servers":[],"groups":[]}\n'
  const credentials = '{"schemaVersion":1,"sharedToken":"fixed-example","servers":{}}\n'
  writeFileSync(manager, original, { mode: 0o640 })
  writeFileSync(sidecar, credentials, { mode: 0o600 })
  writeFileSync(catalog, '{"prior":"projection"}\n', { mode: 0o640 })
  chmodSync(manager, 0o640)
  chmodSync(catalog, 0o640)
  service.start()
  try {
    const pid = JSON.parse(readFileSync(service.state)).pid
    assert.equal(updateRemote(undefined, { ...target, start: true, dryRun: true }, ...sources), 0)
    assert.equal(updateRemote(undefined, target, ...sources), 0)
    assert.equal(readFileSync(manager, 'utf8'), original)
    writeFileSync(older, original)
    assert.throws(() => updateRemote(undefined, { ...target, start: true }, ...sources), /MCP 新旧配置并存/)
    assert.equal(JSON.parse(readFileSync(service.state)).pid, pid)
    assert.equal(readFileSync(older, 'utf8'), original)
    rmSync(older)

    const interrupt = join(target.prefix, 'interrupt-prepare')
    writeFileSync(interrupt, '')
    assert.throws(() => updateRemote(undefined, { ...target, start: true }, ...sources), /MCP 增量升级未完成.*SIGTERM/)
    assert.equal(readFileSync(manager, 'utf8'), original)
    assert.equal(readFileSync(sidecar, 'utf8'), credentials)
    assert.equal(readFileSync(catalog, 'utf8'), '{"prior":"projection"}\n')
    assert.equal(statSync(manager).mode & 0o777, 0o640)
    assert.equal(statSync(catalog).mode & 0o777, 0o640)
    assert.equal(existsSync(service.state), false)
    assert.deepEqual(JSON.parse(readFileSync(pending)).snapshot.sessions, ['existing-session'])
    const backupRoot = join(target.prefix, '.hep/state/deploy-updates')
    const rollback = readdirSync(backupRoot).find(name => name.startsWith('mcp-'))
    assert.equal(JSON.parse(readFileSync(join(backupRoot, rollback, 'receipt.json'))).status, 'rolled-back')
    assert.equal(statSync(join(backupRoot, rollback)).mode & 0o777, 0o700)
    rmSync(interrupt)

    assert.equal(updateRemote(undefined, { ...target, start: true }, ...sources), 0)
    const canonical = readFileSync(manager, 'utf8')
    assert.equal(JSON.parse(canonical).schemaVersion, 2)
    assert.equal(JSON.parse(canonical).publicationAuth.bearerToken, 'fixed-example')
    assert.equal(existsSync(sidecar), false)
    assert.equal(existsSync(pending), false)
    assert.equal(updateRemote(undefined, { ...target, start: true }, ...sources), 0)
    assert.equal(readFileSync(manager, 'utf8'), canonical)
    assert.equal(readdirSync(backupRoot).filter(name => name.startsWith('mcp-')).length, 2)
  } finally { service.cleanup() }
})

test('增量激活迁移仅有旧原生 HOME 的配置，准备中断恢复原生 Patch 与运行投影', t => {
  const { target, sources, service, managerHome } = migrationActivationFixture(t)
  const profile = join(managerHome, 'profiles/harness-platform')
  const patch = join(profile, 'cordis.patch.yml'), manager = join(target.dataRoot, 'mcp/manager.json')
  const catalog = join(target.dataRoot, '.hep/state/mcp/cache/host/manager.json')
  const priorCatalog = '{"prior":"projection"}\n', remaining = '- id: existing-plugin\n  config: {enabled: true}\n'
  const plugin = 'file://' + join(profile, 'node_modules/@harness-engineering-platform/harness-platform/lib/mcp.js')
  const original = `- id: mcp-session-manager\n  name: "${plugin}"\n  config:\n    servers: []\n    groups: []\n    sharedToken: '${'a'.repeat(64)}'\n${remaining}`
  mkdirSync(profile, { recursive: true })
  mkdirSync(dirname(catalog), { recursive: true })
  writeFileSync(patch, original, { mode: 0o640 })
  chmodSync(patch, 0o640)
  writeFileSync(catalog, priorCatalog)
  const interrupt = join(target.prefix, 'interrupt-prepare')
  writeFileSync(interrupt, '')
  service.start()
  try {
    assert.throws(() => updateRemote(undefined, { ...target, start: true }, ...sources), /MCP 增量升级未完成.*SIGTERM/)
    assert.equal(readFileSync(patch, 'utf8'), original)
    assert.equal(statSync(patch).mode & 0o777, 0o640)
    assert.equal(existsSync(manager), false)
    assert.equal(readFileSync(catalog, 'utf8'), priorCatalog)
    rmSync(interrupt)
    assert.equal(updateRemote(undefined, { ...target, start: true }, ...sources), 0)
    assert.equal(readFileSync(patch, 'utf8'), remaining)
    assert.equal(JSON.parse(readFileSync(manager)).publicationAuth.bearerToken, 'a'.repeat(64))
    assert.equal(JSON.parse(readFileSync(catalog)).schemaVersion, 'runtime')
  } finally { service.cleanup() }
})

test('增量激活联动迁移旧 MCP 分组与编排目录，失败保留原工作区登记', t => {
  const { target, sources, service } = migrationActivationFixture(t)
  const root = target.dataRoot
  const put = (path, value) => writeFileSync(join(root, path), JSON.stringify(value))
  mkdirSync(join(root, 'config'), { recursive: true })
  mkdirSync(dirname(join(root, migrationLayout.sidecars.older)), { recursive: true })
  const workspace = { extensions: [{ id: 'security-operations-compositions', path: 'extensions/security-operations' }] }
  const draft = { kind: 'workflow', workflow: 'lookup', toolName: 'lookup', title: '查询示例', description: '查阅固定资产资料' }
  const compositions = { schema_version: '1.0', compositions: [{ id: 'fixture', draft }] }
  put('workspace.json', workspace)
  put(migrationLayout.previousManager, { schemaVersion: 1, servers: [], groups: [] })
  put('config/mcp-compositions.json', compositions)
  put(migrationLayout.sidecars.older, { schemaVersion: 1, sharedToken: 'fixed-example', servers: {} })
  const interrupt = join(target.prefix, 'interrupt-prepare')
  writeFileSync(interrupt, '')
  service.start()
  try {
    assert.throws(() => updateRemote(undefined, { ...target, start: true }, ...sources), /SIGTERM/)
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'workspace.json'))), workspace)
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'config/mcp-compositions.json'))), compositions)
    assert.equal(existsSync(join(root, 'mcp/manager.json')), false)
    rmSync(interrupt)
    assert.equal(updateRemote(undefined, { ...target, start: true }, ...sources), 0)
    assert.equal(JSON.parse(readFileSync(join(root, 'workspace.json'))).extensions[0].path, 'mcp')
    assert.equal(JSON.parse(readFileSync(join(root, 'mcp/manager.json'))).publicationAuth.bearerToken, 'fixed-example')
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'mcp/compositions/fixture/composition.json'))).draft, draft)
    assert.deepEqual(JSON.parse(readFileSync(join(root, '.hep/state/mcp/migration-originals/compositions.json'))), compositions)
  } finally { service.cleanup() }
})

test('冲突、现场配置、目录越界和符号链接在写入前拒绝', t => {
  const { target, update } = fixture(t), file = join(target.prefix, 'asset')
  writeFileSync(file, 'parallel'); assert.throws(() => applyUpdate(target, update), /冲突/)
  writeFileSync(file, 'old')
  for (const path of ['../escape', '/absolute', '.git/HEAD']) {
    update.repositories[0].files[0].path = path
    assert.throws(() => applyUpdate(target, update), /路径无效/)
  }
  update.repositories[0].files[0].path = 'asset'
  update.repositories[1].files[0].path = 'config/test.json'
  assert.throws(() => applyUpdate(target, update), /现场配置/)
  update.repositories[1].files[0].path = 'asset'
  rmSync(file); symlinkSync(join(target.dataRoot, 'asset'), file)
  assert.throws(() => applyUpdate(target, update), /符号链接/)
  assert.equal(readFileSync(join(target.dataRoot, 'asset'), 'utf8'), 'old')
})

test('Git 推进失败恢复已写文件和安装清单，留下回执并释放锁', t => {
  const { target, update } = fixture(t), manifest = join(target.prefix, '.hep/state/installation.json'), original = readFileSync(manifest)
  update.repositories[1].commit = 'f'.repeat(40)
  assert.throws(() => applyUpdate(target, update), /已回滚/)
  for (const repo of update.repositories) assert.equal(readFileSync(join(repo.root, 'asset'), 'utf8'), 'old')
  assert.deepEqual(readFileSync(manifest), original)
  assert.equal(existsSync(join(target.prefix, '.hep/state/deploy-update.lock')), false)
})

test('Git 增量包推进两仓 HEAD 并保留现场脏改动', t => {
  const { target, update } = fixture(t)
  const pending = join(target.prefix, '.hep/state/deploy-activation.json')
  const snapshot = { state: { pid: 123 }, sessions: ['kept-session'] }
  writeFileSync(pending, JSON.stringify({ ...target, commit: update.repositories[0].before, snapshot }))
  for (const [index, repo] of update.repositories.entries()) {
    const source = `${repo.root}-source`
    execFileSync('git', ['clone', '-q', repo.root, source])
    writeFileSync(join(source, 'asset'), 'new')
    execFileSync('git', ['-C', source, 'add', '.'])
    execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'update'])
    repo.commit = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD']).toString().trim()
    const bundle = join(source, 'delta.bundle')
    execFileSync('git', ['-C', source, 'bundle', 'create', bundle, 'HEAD', `^${repo.before}`])
    repo.bundle = readFileSync(bundle).toString('base64')
    writeFileSync(join(repo.root, 'untracked'), `keep-${index}`)
  }
  assert.equal(applyUpdate(target, update).status, 'updated')
  assert.deepEqual(JSON.parse(readFileSync(pending)), { ...target, commit: update.repositories[0].commit, snapshot })
  for (const [index, repo] of update.repositories.entries()) {
    assert.equal(execFileSync('git', ['-C', repo.root, 'rev-parse', 'HEAD']).toString().trim(), repo.commit)
    assert.equal(readFileSync(join(repo.root, 'untracked'), 'utf8'), `keep-${index}`)
    assert.equal(execFileSync('git', ['-C', repo.root, 'diff', '--name-only']).toString(), '')
  }
})

test('两仓已有暂存增删、模式、二进制、冲突stage及未暂存修改均继续并保留', t => {
  const { target, update } = fixture(t), originals = []
  for (const repo of update.repositories) {
    for (const path of ['deleted', 'mode', 'conflict', 'unstaged', 'assume']) writeFileSync(join(repo.root, path), 'baseline')
    writeFileSync(join(repo.root, 'binary'), Buffer.from([1, 0, 2]))
    git(repo.root, ['add', 'deleted', 'mode', 'conflict', 'unstaged', 'assume', 'binary'])
    git(repo.root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'local baseline'])
    repo.before = git(repo.root, ['rev-parse', 'HEAD']).toString().trim()
    writeFileSync(join(repo.root, 'added'), 'staged addition')
    git(repo.root, ['add', 'added']); writeFileSync(join(repo.root, 'added'), 'unstaged after addition')
    git(repo.root, ['rm', '-q', 'deleted'])
    chmodSync(join(repo.root, 'mode'), 0o755); git(repo.root, ['add', 'mode']); chmodSync(join(repo.root, 'mode'), 0o644)
    writeFileSync(join(repo.root, 'binary'), Buffer.from([255, 0, 128])); git(repo.root, ['add', 'binary'])
    writeFileSync(join(repo.root, 'binary'), Buffer.from([4, 0, 5]))
    writeFileSync(join(repo.root, 'unstaged'), 'unstaged tracked contents')
    writeFileSync(join(repo.root, 'intent'), 'intent-to-add'); git(repo.root, ['add', '-N', 'intent'])
    git(repo.root, ['update-index', '--assume-unchanged', 'assume'])
    const blobs = ['base', 'ours', 'theirs'].map(value => git(repo.root, ['hash-object', '-w', '--stdin'], value).toString().trim())
    git(repo.root, ['update-index', '--index-info'], `0 ${'0'.repeat(40)}\tconflict\n` + blobs.map((blob, index) => `100644 ${blob} ${index + 1}\tconflict\n`).join(''))
    writeFileSync(join(repo.root, 'conflict'), 'user is resolving this file')
    originals.push({ entries: git(repo.root, ['ls-files', '--stage', '-z']).toString().split('\0').filter(row => row && !row.endsWith('\tasset')).sort(),
      flags: git(repo.root, ['ls-files', '-v', '--', 'assume']), intent: git(repo.root, ['diff', '--cached', '--name-only', '--', 'intent']) })
  }
  advanceRepositories(update)
  const report = applyUpdate(target, update)
  assert.equal(report.status, 'updated'); assert.equal(report.warnings.length, 2)
  for (const [index, repo] of update.repositories.entries()) {
    assert.deepEqual(git(repo.root, ['ls-files', '--stage', '-z']).toString().split('\0').filter(row => row && !row.endsWith('\tasset')).sort(), originals[index].entries)
    assert.deepEqual(git(repo.root, ['ls-files', '-v', '--', 'assume']), originals[index].flags)
    assert.deepEqual(git(repo.root, ['diff', '--cached', '--name-only', '--', 'intent']), originals[index].intent)
    assert.equal(git(repo.root, ['ls-files', '--unmerged']).toString().trim().split('\n').length, 3)
    assert.equal(readFileSync(join(repo.root, 'added'), 'utf8'), 'unstaged after addition')
    assert.equal(readFileSync(join(repo.root, 'unstaged'), 'utf8'), 'unstaged tracked contents')
    assert.equal(readFileSync(join(repo.root, 'conflict'), 'utf8'), 'user is resolving this file')
    assert.deepEqual(readFileSync(join(repo.root, 'binary')), Buffer.from([4, 0, 5]))
    assert.equal(existsSync(join(repo.root, 'deleted')), false)
    assert.equal(statSync(join(repo.root, 'mode')).mode & 0o777, 0o644)
    assert.equal(readFileSync(join(repo.root, 'asset'), 'utf8'), 'new')
    assert.equal(git(repo.root, ['diff', '--name-only', '--cached', '--', 'asset']).length, 0)
  }
})

test('同一更新路径的暂存内容独立保留，真实工作文件冲突仍不覆盖', t => {
  const { target, update } = fixture(t)
  writeFileSync(join(target.prefix, 'asset'), 'user staged content'); git(target.prefix, ['add', 'asset'])
  const staged = git(target.prefix, ['ls-files', '--stage', '--', 'asset'])
  writeFileSync(join(target.prefix, 'asset'), 'old')
  advanceRepositories(update)
  assert.equal(applyUpdate(target, update).status, 'updated')
  assert.deepEqual(git(target.prefix, ['ls-files', '--stage', '--', 'asset']), staged)
  assert.equal(git(target.prefix, ['show', ':asset']).toString(), 'user staged content')
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'new')
  const conflicting = fixture(t)
  writeFileSync(join(conflicting.target.prefix, 'asset'), 'user working contents'); git(conflicting.target.prefix, ['add', 'asset'])
  const before = readFileSync(indexPath(conflicting.target.prefix))
  assert.throws(() => applyUpdate(conflicting.target, conflicting.update), /文件存在冲突/)
  assert.deepEqual(readFileSync(indexPath(conflicting.target.prefix)), before)
  assert.equal(readFileSync(join(conflicting.target.prefix, 'asset'), 'utf8'), 'user working contents')
})

for (const mode of ['detached', 'split-index']) test(`原生${mode}仓库推进基线后保持暂存条目`, t => {
  const { target, update } = fixture(t)
  for (const repo of update.repositories) {
    if (mode === 'detached') git(repo.root, ['checkout', '--detach', '-q', repo.before])
    else git(repo.root, ['update-index', '--split-index'])
    writeFileSync(join(repo.root, 'staged'), 'native index metadata')
    git(repo.root, ['add', 'staged'])
  }
  advanceRepositories(update)
  assert.equal(applyUpdate(target, update).status, 'updated')
  for (const repo of update.repositories) {
    assert.equal(git(repo.root, ['show', ':staged']).toString(), 'native index metadata')
    assert.equal(git(repo.root, ['rev-parse', 'HEAD']).toString().trim(), repo.commit)
    assert.equal(git(repo.root, ['diff', '--name-only', '--cached', '--', 'asset']).length, 0)
  }
})

for (const flags of [['--assume-unchanged'], ['--skip-worktree'], ['--assume-unchanged', '--skip-worktree']]) test(`实际更新路径保留原生index标志${flags.join('+')}`, t => {
  const { target, update } = fixture(t), before = []
  for (const repo of update.repositories) {
    for (const flag of flags) git(repo.root, ['update-index', flag, 'asset'])
    before.push(git(repo.root, ['ls-files', '-v', '--', 'asset']).toString()[0])
  }
  advanceRepositories(update)
  assert.equal(applyUpdate(target, update).status, 'updated')
  for (const [index, repo] of update.repositories.entries()) {
    assert.equal(git(repo.root, ['ls-files', '-v', '--', 'asset']).toString()[0], before[index])
    assert.equal(git(repo.root, ['show', ':asset']).toString(), 'new')
    assert.equal(readFileSync(join(repo.root, 'asset'), 'utf8'), 'new')
  }
})

test('第二仓index发布失败时，两仓HEAD、暂存index原字节与文件精确回滚', t => {
  const { target, update } = fixture(t)
  for (const repo of update.repositories) { writeFileSync(join(repo.root, 'staged'), 'user staged'); git(repo.root, ['add', 'staged']); git(repo.root, ['update-index', '--assume-unchanged', 'asset']) }
  advanceRepositories(update)
  const originals = update.repositories.map(repo => readFileSync(indexPath(repo.root))), dataIndex = indexPath(target.dataRoot)
  let injected = false
  interceptFs(t, 'renameSync', (original, args) => {
    if (!injected && args[1] === dataIndex && args[0] === dataIndex + '.lock') { injected = true; throw new Error('fixture index publication failed') }
    return original(...args)
  })
  assert.throws(() => applyUpdate(target, update), /已回滚.*fixture index publication failed/)
  for (const [index, repo] of update.repositories.entries()) {
    assert.deepEqual(readFileSync(indexPath(repo.root)), originals[index])
    assert.equal(git(repo.root, ['rev-parse', 'HEAD']).toString().trim(), repo.before)
    assert.equal(readFileSync(join(repo.root, 'asset'), 'utf8'), 'old')
    assert.equal(existsSync(indexPath(repo.root) + '.lock'), false)
  }
})

test('准备期间用户真实git add改变index，更新CAS停止并保留新暂存字节', t => {
  const { target, update } = fixture(t)
  advanceRepositories(update)
  let changedIndex, injected = false
  interceptFs(t, 'writeFileSync', (original, args) => {
    if (!injected && String(args[0]).endsWith('/index-0.next')) {
      injected = true; original(join(target.prefix, 'parallel-staged'), 'new staged during preparation')
      git(target.prefix, ['add', 'parallel-staged']); changedIndex = readFileSync(indexPath(target.prefix))
    }
    return original(...args)
  })
  assert.throws(() => applyUpdate(target, update), /Git index 已变化/)
  assert.deepEqual(readFileSync(indexPath(target.prefix)), changedIndex)
  assert.equal(readFileSync(join(target.prefix, 'parallel-staged'), 'utf8'), 'new staged during preparation')
  assert.equal(git(target.prefix, ['rev-parse', 'HEAD']).toString().trim(), update.repositories[0].before)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'old')
})

test('首仓index发布后用户真实git add，后续失败不回写用户index并明确需要恢复', t => {
  const { target, update } = fixture(t)
  advanceRepositories(update)
  const dataIndex = indexPath(target.dataRoot)
  let changedIndex, injected = false
  interceptFs(t, 'renameSync', (original, args) => {
    if (!injected && args[1] === dataIndex && args[0] === dataIndex + '.lock') {
      injected = true; writeFileSync(join(target.prefix, 'parallel-staged'), 'keep current index')
      git(target.prefix, ['add', 'parallel-staged']); changedIndex = readFileSync(indexPath(target.prefix))
      throw new Error('fixture after parallel stage')
    }
    return original(...args)
  })
  assert.throws(() => applyUpdate(target, update), /需根据备份恢复/)
  assert.deepEqual(readFileSync(indexPath(target.prefix)), changedIndex)
  assert.equal(git(target.prefix, ['show', ':parallel-staged']).toString(), 'keep current index')
  assert.equal(git(target.prefix, ['rev-parse', 'HEAD']).toString().trim(), update.repositories[0].commit)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'new')
  assert.equal(readFileSync(join(target.dataRoot, 'asset'), 'utf8'), 'old')
})

test('准备期间并行HEAD推进被CAS识别，不覆盖新HEAD或暂存状态', t => {
  const { target, update } = fixture(t)
  advanceRepositories(update)
  const beforeIndex = readFileSync(indexPath(target.prefix))
  let injected = false
  interceptFs(t, 'writeFileSync', (original, args) => {
    if (!injected && String(args[0]).endsWith('/index-0.next')) {
      injected = true; git(target.prefix, ['update-ref', 'HEAD', update.repositories[0].commit, update.repositories[0].before])
    }
    return original(...args)
  })
  assert.throws(() => applyUpdate(target, update), /Git HEAD 已变化/)
  assert.equal(git(target.prefix, ['rev-parse', 'HEAD']).toString().trim(), update.repositories[0].commit)
  assert.deepEqual(readFileSync(indexPath(target.prefix)), beforeIndex)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'old')
})

test('Web 制品可由现场源码复现即修订清单，暂存、未暂存和未跟踪源码不阻塞', t => {
  const { target, update } = fixture(t)
  const adapter = join(target.prefix, 'apps/web/dsh-adapter'), path = 'apps/web/dsh-adapter/lib/index.mjs'
  mkdirSync(join(adapter, 'lib'), { recursive: true })
  writeFileSync(join(adapter, '.gitignore'), 'lib/\n')
  writeFileSync(join(adapter, 'source.txt'), 'rebuilt-with-local-dependency-path')
  writeFileSync(join(adapter, 'build.mjs'), `import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'; import {join} from 'node:path'; const output=process.argv[3]; mkdirSync(output,{recursive:true}); writeFileSync(join(output,'index.mjs'),readFileSync('source.txt'))`)
  execFileSync('git', ['-C', target.prefix, 'add', 'apps/web/dsh-adapter'])
  execFileSync('git', ['-C', target.prefix, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'builder'])
  for (const repo of update.repositories) { repo.before = repo.commit = execFileSync('git', ['-C', repo.root, 'rev-parse', 'HEAD']).toString().trim(); repo.files = [] }
  const manifest = join(target.prefix, '.hep/state/installation.json')
  const original = JSON.stringify({ schemaVersion: 1, files: [{ path: `${bundlePaths.program}/${path}`, sha256: hash('packaged-with-other-path'), mode: 0o644 }], package: {}, data: {} })
  writeFileSync(manifest, original)
  writeFileSync(join(adapter, 'source.txt'), 'staged local source')
  git(target.prefix, ['add', 'apps/web/dsh-adapter/source.txt'])
  const originalIndex = readFileSync(indexPath(target.prefix))
  writeFileSync(join(adapter, 'source.txt'), 'rebuilt-from-local-source')
  writeFileSync(join(adapter, 'local-notes.txt'), 'untracked local notes')
  writeFileSync(join(target.prefix, path), 'rebuilt-from-local-source')
  assert.deepEqual(inspectUpdate(target).revalidated, [path])
  assert.equal(applyUpdate({ ...target, dryRun: true }, update).status, 'planned')
  assert.equal(readFileSync(manifest, 'utf8'), original)
  const report = applyUpdate(target, update)
  assert.equal(report.status, 'updated'); assert.equal(report.files, 0)
  assert.deepEqual(report.revalidatedArtifacts, [path])
  assert.equal(inspectUpdate(target).revalidated.length, 0)
  assert.equal(readFileSync(join(report.backup, 'installation.json'), 'utf8'), original)
  assert.deepEqual(readFileSync(indexPath(target.prefix)), originalIndex)
  assert.equal(git(target.prefix, ['show', ':apps/web/dsh-adapter/source.txt']).toString(), 'staged local source')
  assert.equal(readFileSync(join(adapter, 'source.txt'), 'utf8'), 'rebuilt-from-local-source')
  assert.equal(readFileSync(join(adapter, 'local-notes.txt'), 'utf8'), 'untracked local notes')
  writeFileSync(join(target.prefix, path), 'tampered')
  assert.throws(() => inspectUpdate(target), /无法复现/)
  writeFileSync(join(adapter, 'source.txt'), 'dirty')
  assert.throws(() => inspectUpdate(target), /无法复现/)
  writeFileSync(join(target.prefix, path), 'dirty')
  assert.deepEqual(inspectUpdate(target).revalidated, [path])
})

test('最小数据只更新管理资产；保留本地智能体及配置，不导入完整研究历史', t => {
  const { target } = fixture(t), source = target.prefix, minimal = target.dataRoot
  for (const path of ['AGENTS.md', '.agents/skills/test/SKILL.md', 'docs/reference.md', 'agents/source-only/asset', 'evolution/source-only/result']) {
    mkdirSync(join(source, path, '..'), { recursive: true }); writeFileSync(join(source, path), path)
  }
  execFileSync('git', ['-C', source, 'add', '.'])
  execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'full source'])
  mkdirSync(join(minimal, 'agents/local'), { recursive: true }); writeFileSync(join(minimal, 'agents/local/asset'), 'keep')
  writeFileSync(join(minimal, 'workspace.json'), 'local identity')
  refreshMinimalData(minimal, source)
  assert.equal(readFileSync(join(minimal, '.agents/skills/test/SKILL.md'), 'utf8'), '.agents/skills/test/SKILL.md')
  assert.equal(existsSync(join(minimal, 'agents/source-only')), false)
  assert.equal(existsSync(join(minimal, 'evolution')), false)
  assert.equal(readFileSync(join(minimal, 'agents/local/asset'), 'utf8'), 'keep')
  assert.equal(readFileSync(join(minimal, 'workspace.json'), 'utf8'), 'local identity')
  // 现场提交的自定义资料和未跟踪文件均不属于上次管理来源。
  writeFileSync(join(minimal, 'docs/site-notes.md'), 'local research')
  git(minimal, ['add', 'docs/site-notes.md'])
  git(minimal, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'site docs'])
  writeFileSync(join(minimal, 'docs/unsaved.md'), 'local draft')
  const before = execFileSync('git', ['-C', minimal, 'rev-parse', 'HEAD'])
  refreshMinimalData(minimal, source)
  assert.deepEqual(execFileSync('git', ['-C', minimal, 'rev-parse', 'HEAD']), before)
  execFileSync('git', ['-C', source, 'mv', '.agents/skills', 'skills'])
  execFileSync('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'native skills'])
  refreshMinimalData(minimal, source)
  assert.equal(readFileSync(join(minimal, 'skills/test/SKILL.md'), 'utf8'), '.agents/skills/test/SKILL.md')
  assert.equal(existsSync(join(minimal, '.agents/skills/test/SKILL.md')), false)
  assert.equal(readFileSync(join(minimal, 'docs/site-notes.md'), 'utf8'), 'local research')
  assert.equal(readFileSync(join(minimal, 'docs/unsaved.md'), 'utf8'), 'local draft')
  assert.equal(git(minimal, ['ls-files', '--', 'docs/unsaved.md']).length, 0)
  assert.equal(readFileSync(join(minimal, 'agents/local/asset'), 'utf8'), 'keep')
})

test('最小更新从五仓管理 HOME 固定提交投影到旧安装，回读两个来源并保留现场历史', t => {
  const { target } = fixture(t)
  const [program, dataRepo] = localUpdateSources(target)
  const root = join(target.prefix, '..', 'sources')
  const workspace = join(root, 'manager-workspace')
  mkdirSync(workspace, { recursive: true })
  const data = join(workspace, 'harness-engineering-platform-data')
  fs.renameSync(dataRepo, data)
  const home = join(root, 'platform-manager-dsh-home')
  git(root, ['init', '-q', home])
  const skill = 'skills/inspection/SKILL.md'
  for (const path of ['AGENTS.md', skill, 'docs/guide.md', 'profiles/harness-platform/package.json']) {
    mkdirSync(join(home, path, '..'), { recursive: true })
    writeFileSync(join(home, path), path)
  }
  git(home, ['add', '.'])
  git(home, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'management'])
  const managerCommit = git(home, ['rev-parse', 'HEAD']).toString().trim()
  writeFileSync(join(home, skill), 'unpublished')
  const initial = git(target.dataRoot, ['rev-parse', 'HEAD']).toString().trim()
  mkdirSync(join(target.dataRoot, 'config'))
  writeFileSync(join(target.dataRoot, 'config/local.json'), 'local')
  const cli = fileURLToPath(new URL('../cli.mts', import.meta.url))
  const args = [cli, 'update', '--program-root', program, '--data-root', data, '--prefix', target.prefix, '--remote-data-root', target.dataRoot, '--minimal-data']
  const execute = (...extra) => JSON.parse(execFileSync(process.execPath, [...args, ...extra], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  const planned = execute('--dry-run')
  assert.equal(planned.status, 'planned')
  assert.equal(planned.sourceManagerHomeCommit, managerCommit)
  assert.equal(planned.sourceDataCommit, git(data, ['rev-parse', 'HEAD']).toString().trim())
  assert.notEqual(planned.sourceDataCommit, managerCommit)
  assert.equal(existsSync(join(target.dataRoot, skill)), false)
  assert.equal(execute().status, 'updated')
  const installation = () => JSON.parse(readFileSync(join(target.prefix, '.hep/state/installation.json'), 'utf8'))
  assert.equal(installation().data.sourceManagerHomeCommit, managerCommit)
  assert.equal(installation().data.sourceCommit, planned.sourceDataCommit)
  assert.equal(readFileSync(join(target.dataRoot, skill), 'utf8'), skill)
  assert.equal(readFileSync(join(target.dataRoot, 'config/local.json'), 'utf8'), 'local')
  git(target.dataRoot, ['merge-base', '--is-ancestor', initial, 'HEAD'])
  const installed = installation().data.commit
  assert.equal(execute().status, 'unchanged')
  git(data, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'data version'])
  assert.equal(execute().status, 'updated')
  assert.equal(installation().data.sourceCommit, git(data, ['rev-parse', 'HEAD']).toString().trim())
  assert.equal(installation().data.commit, installed)
  assert.equal(installation().data.sourceManagerHomeCommit, managerCommit)
})

test('离线依赖增量只携带缺少的纯 JS 依赖，保留目标架构已有二进制', t => {
  const { target } = fixture(t), directory = 'packages/tooling/hep-deploy/platform-support/plugin', base = join(target.prefix, directory)
  mkdirSync(join(base, 'node_modules/.pnpm/native/node_modules/native'), { recursive: true })
  mkdirSync(join(base, 'node_modules/.pnpm/pure/node_modules/pure'), { recursive: true })
  writeFileSync(join(base, 'node_modules/.pnpm/native/node_modules/native/addon.node'), Buffer.from([127, 69, 76, 70]))
  writeFileSync(join(base, 'node_modules/.pnpm/native/node_modules/native/package.json'), '{"name":"native"}')
  writeFileSync(join(base, 'node_modules/.pnpm/pure/node_modules/pure/index.js'), 'export const value = 1')
  writeFileSync(join(base, 'node_modules/.pnpm/pure/node_modules/pure/package.json'), '{"name":"pure","bin":{"pure":"index.js"}}')
  symlinkSync('.pnpm/native/node_modules/native', join(base, 'node_modules/native'))
  symlinkSync('.pnpm/pure/node_modules/pure', join(base, 'node_modules/pure'))
  writeFileSync(join(base, 'package.json'), JSON.stringify({ dependencies: { pure: '1', native: '1' } }))
  writeFileSync(join(base, 'pnpm-lock.yaml'), 'lock')
  writeFileSync(join(base, 'node_modules/.pnpm/lock.yaml'), 'lock')
  execFileSync('git', ['-C', target.prefix, 'add', `${directory}/package.json`, `${directory}/pnpm-lock.yaml`])
  execFileSync('git', ['-C', target.prefix, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'dependency contract'])
  const otherArch = process.arch === 'arm64' ? 'x64' : 'arm64'
  const delta = prepareDependencyDelta(target.prefix, directory, ['native'], otherArch)
  const files = execFileSync('tar', ['-tzf', '-'], { input: Buffer.from(delta.archive, 'base64') }).toString()
  assert.match(files, /pure\/index.js/); assert.doesNotMatch(files, /addon.node/)
  assert.equal(delta.bins.pure, '../pure/index.js')
  assert.throws(() => prepareDependencyDelta(target.prefix, directory, [], otherArch), /架构二进制/)
  writeFileSync(join(base, 'node_modules/.pnpm/lock.yaml'), 'stale')
  assert.doesNotThrow(() => prepareDependencyDelta(target.prefix, directory, ['native'], otherArch))
})

test('旧安装清单只按 HEAD 修订；现场源码保留且只在实际覆盖冲突时拒绝', t => {
  const { target, update } = fixture(t), before = update.repositories[0].before
  writeFileSync(join(target.prefix, 'asset'), 'committed update')
  execFileSync('git', ['-C', target.prefix, 'add', 'asset'])
  execFileSync('git', ['-C', target.prefix, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'source update'])
  update.repositories[0].before = update.repositories[0].commit = execFileSync('git', ['-C', target.prefix, 'rev-parse', 'HEAD']).toString().trim()
  update.repositories.forEach(repo => repo.files = [])
  const manifest = join(target.prefix, '.hep/state/installation.json')
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, files: [{ path: `${bundlePaths.program}/asset`, type: 'file', sha256: hash('old'), mode: 0o644 }], package: { commit: before }, data: {} }))
  writeFileSync(join(target.prefix, 'asset'), 'user staged source'); git(target.prefix, ['add', 'asset'])
  writeFileSync(join(target.prefix, 'asset'), 'committed update')
  assert.equal(applyUpdate(target, update).status, 'updated')
  assert.equal(git(target.prefix, ['show', ':asset']).toString(), 'user staged source')
  assert.equal(JSON.parse(readFileSync(manifest)).files[0].sha256, hash('committed update'))
  const legacy = JSON.parse(readFileSync(manifest)); legacy.package.commit = before; legacy.files[0].sha256 = hash('old')
  writeFileSync(manifest, JSON.stringify(legacy)); writeFileSync(join(target.prefix, 'asset'), 'uncommitted change')
  const originalIndex = readFileSync(indexPath(target.prefix)), originalManifest = readFileSync(manifest)
  assert.deepEqual(inspectUpdate(target).sources, {})
  assert.equal(applyUpdate(target, update).status, 'unchanged')
  assert.deepEqual(readFileSync(manifest), originalManifest)
  assert.deepEqual(readFileSync(indexPath(target.prefix)), originalIndex)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'uncommitted change')
  update.repositories[0].files = [{ path: 'asset', before: hash('committed update'), content: Buffer.from('next update').toString('base64'), mode: 0o644 }]
  assert.throws(() => applyUpdate(target, update), /文件存在冲突/)
  assert.deepEqual(readFileSync(manifest), originalManifest)
  assert.deepEqual(readFileSync(indexPath(target.prefix)), originalIndex)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'uncommitted change')
})

test('离线准备损坏依赖后，从工具备份验证恢复并重建可执行入口', t => {
  const { target, update } = fixture(t), directory = 'packages/tooling/hep-deploy/platform-support/plugin'
  const backup = join(target.prefix, '.hep/state/deploy-updates/previous'), modules = join(backup, 'node_modules-0')
  const packagePath = '.pnpm/native/node_modules/native'
  mkdirSync(join(target.prefix, directory, 'node_modules'), { recursive: true })
  mkdirSync(join(modules, packagePath), { recursive: true })
  writeFileSync(join(target.prefix, directory, 'package.json'), '{"dependencies":{"native":"1"}}')
  writeFileSync(join(modules, packagePath, 'cli.js'), 'original target executable')
  symlinkSync(packagePath, join(modules, 'native'))
  writeFileSync(join(backup, 'receipt.json'), JSON.stringify({ status: 'updated', dependencies: [directory] }))
  writeFileSync(join(backup, 'installation.json'), JSON.stringify({ files: [
    { path: `${bundlePaths.program}/${directory}/node_modules/native`, type: 'symlink', target: packagePath },
    { path: `${bundlePaths.program}/${directory}/node_modules/${packagePath}/cli.js`, type: 'file', sha256: hash('original target executable') },
  ] }))
  const archive = execFileSync('tar', ['-czf', '-', '-C', modules, 'native'])
  update.repositories.forEach(repo => repo.files = [])
  update.dependencies = [{ directory, archive: archive.toString('base64'), remove: ['native'], bins: { native: '../native/cli.js' } }]
  assert.equal(inspectUpdate(target).dependencyBases[directory], modules)
  assert.throws(() => applyUpdate(target, update), /install-deps/)
  assert.equal(applyUpdate({ ...target, installDeps: true }, update).status, 'updated')
  assert.equal(readFileSync(join(target.prefix, directory, 'node_modules/.bin/native'), 'utf8'), 'original target executable')
  assert.deepEqual(inspectUpdate(target).repairDependencies, [])
})

test('依赖仍可解析但内容被改写时，只复用完整分组并通过离线增量修复', t => {
  const { target, update } = fixture(t), directory = 'packages/tooling/hep-deploy/platform-support/plugin'
  const modules = join(target.prefix, directory, 'node_modules'), packagePath = '.pnpm/native/node_modules/native'
  mkdirSync(join(modules, packagePath), { recursive: true })
  mkdirSync(join(modules, '.pnpm/unchanged'))
  writeFileSync(join(target.prefix, directory, 'package.json'), '{"dependencies":{"native":"1"}}')
  symlinkSync(packagePath, join(modules, 'native'))
  writeFileSync(join(modules, packagePath, 'cli.js'), 'original executable')
  const archive = execFileSync('tar', ['-czf', '-', '-C', modules, 'native', packagePath])
  writeFileSync(join(target.prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1, files: [
    { path: `${bundlePaths.program}/${directory}/node_modules/${packagePath}/cli.js`, type: 'file', sha256: hash('original executable') },
    { path: `${bundlePaths.program}/${directory}/node_modules/.pnpm-workspace-state-v1.json`, type: 'file', sha256: hash('original state') },
  ], package: {}, data: {} }))
  writeFileSync(join(modules, packagePath, 'cli.js'), 'changed by implicit install')
  writeFileSync(join(modules, '.pnpm-workspace-state-v1.json'), 'changed state')
  const state = inspectUpdate(target)
  assert.deepEqual(state.repairDependencies, [directory])
  assert.deepEqual(state.dependencies[directory], ['unchanged'])
  update.repositories.forEach(repo => repo.files = [])
  update.dependencies = [{ directory, archive: archive.toString('base64'), remove: ['native'], bins: { native: '../native/cli.js' } }]
  assert.throws(() => applyUpdate(target, update), /install-deps/)
  assert.equal(applyUpdate({ ...target, installDeps: true }, update).status, 'updated')
  assert.equal(readFileSync(join(modules, '.bin/native'), 'utf8'), 'original executable')
  assert.equal(existsSync(join(modules, '.pnpm-workspace-state-v1.json')), false)
  assert.deepEqual(inspectUpdate(target).repairDependencies, [])
})

test('分条压缩包完整还原 Git 包和去重文件，缺失内容不会写入', t => {
  const { target, update } = fixture(t)
  const content = update.repositories[0].files[0].content, id = hash(Buffer.from(content, 'base64'))
  update.blobs = { [id]: content }
  update.repositories[0].files[0].content = `@${id}`
  const restored = decodeUpdate(encodeUpdate(update))
  assert.deepEqual(restored, update)
  delete restored.blobs[id]
  assert.throws(() => applyUpdate(target, restored), /内容缺失/)
  assert.equal(readFileSync(join(target.prefix, 'asset'), 'utf8'), 'old')
  assert.equal(applyUpdate(target, decodeUpdate(encodeUpdate(update))).status, 'updated')
})

test('工作区与安装目录更新保留各自入口，目标不完整时不触发更新', () => {
  const cli = new URL('../cli.mts', import.meta.url).pathname
  const invoke = args => execFileSync(process.execPath, [cli, 'update', ...args], { encoding: 'utf8', stdio: 'pipe' })
  assert.throws(() => invoke(['--program-root', '/tmp/hep-pull-no-such-program-jy45a6e', '--data-root', '/tmp/hep-pull-no-such-data-jy45a6e', '--dry-run']), error => /ENOENT/.test(error.stderr))
  assert.throws(() => invoke(['--prefix', '/tmp/unused']), error => /update 需要 --prefix 和 --remote-data-root/.test(error.stderr))
  assert.throws(() => invoke(['--ssh', 'invalid target', '--prefix', '/tmp/unused', '--remote-data-root', '/tmp/unused']), error => /SSH 目标无效/.test(error.stderr))
})
