import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { prepareBuildEnvironment } from '../../build-env.mts'

const cli = new URL('../cli.mts', import.meta.url).pathname
const write = (file, value, mode) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, value, { mode }) }
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-env-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'program'), plugin = join(root, 'platform/plugin'), bin = join(directory, 'bin'), log = join(directory, 'commands.jsonl')
  const lock = 'lockfileVersion: 9.0\nfixture: complete-lock\n'
  write(join(root, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({ package_manager: 'pnpm@11.28.5' }))
  write(join(plugin, 'package.json'), JSON.stringify({ dependencies: { 'js-yaml': '4.3.2', fflate: '0.8.3' }, devDependencies: { typescript: '5.8.0' } }))
  write(join(plugin, 'pnpm-lock.yaml'), lock)
  write(join(bin, '.keep'), '')
  symlinkSync(process.execPath, join(bin, 'node'))
  const shim = join(root, 'platform/bin/pnpm')
  write(shim, '#!/bin/sh\necho "不应执行转发器自身" >&2\nexit 88\n', 0o755)
  const pnpm = `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('--version')) {console.log('11.28.5');process.exit(0)}
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({command:'pnpm',args:process.argv.slice(2),cwd:process.cwd()})+'\\n');
console.log('pnpm-install-output');
if(fs.existsSync(${JSON.stringify(join(directory, 'fail-install'))}))process.exit(47);
fs.mkdirSync('node_modules/.pnpm',{recursive:true});fs.copyFileSync('pnpm-lock.yaml','node_modules/.pnpm/lock.yaml');
const pkg=JSON.parse(fs.readFileSync('package.json'));
for(const name of Object.keys({...pkg.dependencies,...pkg.devDependencies})) {
 const target=path.join('node_modules',name);fs.mkdirSync(target,{recursive:true});fs.writeFileSync(path.join(target,'package.json'),JSON.stringify({name,main:'index.cjs'}));
 fs.writeFileSync(path.join(target,'index.cjs'),name==='js-yaml'?'exports.load = JSON.parse;':'module.exports = {}');
}
`
  const npm = `#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('--version')) {console.log('11.19.1');process.exit(0)}
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({command:'npm',args:process.argv.slice(2)})+'\\n');
console.log('npm-install-output');
const target=path.join(process.argv[process.argv.indexOf('--prefix')+1],'node_modules/pnpm/bin/pnpm.cjs');fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,${JSON.stringify(pnpm)},{mode:0o755});
`
  write(join(bin, 'npm'), npm, 0o755)
  const env = { ...process.env, HEP_NODE: join(bin, 'node'), HEP_PNPM: shim, HEP_OFFLINE: undefined, PATH: bin + ':' + process.env.PATH }
  const rows = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  return { directory, root, plugin, bin, shim, env, rows, lock }
}

test('全新打包机无真实 pnpm/Node依赖时自动准备，完整锁与全部声明依赖就绪后离线复用', async t => {
  const f = fixture(t)
  await prepareBuildEnvironment('release-plan', f.root, f.env)
  const selected = join(f.root, '.local/toolchain/pnpm/11.28.5/node_modules/pnpm/bin/pnpm.cjs')
  assert.equal(f.env.HEP_PNPM, selected)
  assert.equal(f.env.PATH.split(':')[0], dirname(selected))
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm'])
  assert.ok(f.rows()[0].args.includes('pnpm@11.28.5'))
  assert.deepEqual(f.rows()[1].args, ['install', '--frozen-lockfile'])
  for (const name of ['js-yaml', 'fflate', 'typescript']) assert.ok(existsSync(join(f.plugin, 'node_modules', name, 'index.cjs')))
  const before = f.rows()
  await prepareBuildEnvironment('release-plan', f.root, { ...f.env, HEP_PNPM: f.shim, HEP_OFFLINE: '1' })
  assert.deepEqual(f.rows(), before, '新进程式重入也复用私有缓存和完整依赖，不重新安装')
})

test('只有 js-yaml 和相同锁不足以当作完整依赖，缺失声明包仍通过同一 frozen install 准备', async t => {
  const f = fixture(t)
  await prepareBuildEnvironment('release-plan', f.root, f.env)
  rmSync(join(f.plugin, 'node_modules/fflate'), { recursive: true })
  await prepareBuildEnvironment('agent-pack', f.root, f.env)
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm', 'pnpm'])
  assert.ok(existsSync(join(f.plugin, 'node_modules/fflate/index.cjs')))
})

test('依赖安装失败保留非零结果，同一入口重试可恢复且不重复下载 pnpm', async t => {
  const f = fixture(t)
  write(join(f.directory, 'fail-install'), '1')
  await assert.rejects(prepareBuildEnvironment('release-plan', f.root, f.env), /构建依赖准备失败（47）/)
  assert.equal(existsSync(join(f.plugin, 'node_modules/.pnpm/lock.yaml')), false)
  rmSync(join(f.directory, 'fail-install'))
  await prepareBuildEnvironment('release-plan', f.root, f.env)
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm', 'pnpm'])
})

test('离线缺失构建前置明确失败，不联网；安装及非构建命令不准备依赖', async t => {
  const f = fixture(t)
  await assert.rejects(prepareBuildEnvironment('release-plan', f.root, { ...f.env, HEP_OFFLINE: '1' }), /离线环境缺少可用的 pnpm/)
  for (const command of ['install', 'verify', 'runtime-image-list', '--help']) await prepareBuildEnvironment(command, f.root, f.env)
  assert.deepEqual(f.rows(), [])
  assert.equal(existsSync(join(f.root, '.local/toolchain')), false)
})

test('真实部署 CLI 的帮助、错误参数和缺必填参数不触发依赖准备', t => {
  const f = fixture(t)
  for (const args of [['--help'], ['release-plan', '--unknown'], ['release-plan'], ['agent-pack', '--agent-id', 'fixture']]) {
    const result = spawnSync(process.execPath, [cli, ...args, '--program-root', f.root], { env: f.env, encoding: 'utf8' })
    assert.equal(result.status, args[0] === '--help' ? 0 : 1, result.stderr)
    assert.deepEqual(f.rows(), [])
    assert.equal(existsSync(join(f.plugin, 'node_modules')), false)
  }
})

test('真实 release-plan 在加载依赖图前自动准备，原生安装进度进入 stderr 且 stdout 保持 JSON', t => {
  const f = fixture(t), data = join(f.directory, 'data')
  write(join(data, 'config/deployment.yaml'), JSON.stringify({ schemaVersion: 1, environments: { lab: { arch: 'arm64',
    platform: { assetsDir: 'program:.local/assets', imageArchive: 'program:.local/image.tar' }, agent: { resourcesDir: 'program:.local/agent', mode: 'offline' } } } }))
  write(join(f.root, 'runtime/adapters/dsh-container/source_contract.py'), 'import json\nprint(json.dumps({"tag":"fixture-arm64","fingerprint":"sha256:' + 'a'.repeat(64) + '"}))\n')
  const result = spawnSync(process.execPath, [cli, 'release-plan', '--program-root', f.root, '--data-root', data, '--environment', 'lab'], { env: f.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).arch, 'arm64')
  assert.match(result.stderr, /npm-install-output/)
  assert.match(result.stderr, /pnpm-install-output/)
  assert.ok(!result.stdout.includes('install-output'))
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm'])
})
