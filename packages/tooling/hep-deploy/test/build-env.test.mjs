import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { prepareBuildEnvironment, prepareNativePnpm, preparedNativePnpm, preparedNativePnpmAsync } from '../build/build-env.mts'
import { preparedBuildNpm } from '../build/build-npm.mts'

const cli = new URL('../cli.mts', import.meta.url).pathname
const write = (file, value, mode) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, value, { mode }) }
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hep-build-env-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'program'), plugin = join(root, 'packages/tooling/hep-deploy/platform-support/plugin'), web = join(root, 'apps/web/dsh-adapter')
  const bin = join(directory, 'bin'), log = join(directory, 'commands.jsonl')
  const pluginPackage = { dependencies: { 'js-yaml': '4.3.2', fflate: '0.8.3' }, devDependencies: { typescript: '5.8.0' } }
  const webPackage = { devDependencies: { '@types/node': '24.0.0', esbuild: '0.25.0', typescript: '5.8.0' } }
  const projectLock = manifest => {
    const importer = {}
    for (const [group, dependencies] of Object.entries(manifest)) {
      importer[group] = Object.fromEntries(Object.entries(dependencies).map(([name, version]) => [name, { specifier: version, version }]))
    }
    return JSON.stringify({ lockfileVersion: '9.0', importers: { '.': importer } })
  }
  const lock = projectLock(pluginPackage), webLock = projectLock(webPackage)
  write(join(root, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ package_manager: 'pnpm@11.28.5' }))
  write(join(plugin, 'package.json'), JSON.stringify(pluginPackage))
  write(join(plugin, 'pnpm-lock.yaml'), lock)
  write(join(web, 'package.json'), JSON.stringify(webPackage))
  write(join(web, 'pnpm-lock.yaml'), webLock)
  write(join(plugin, 'source.js'), 'export const source = 1;\n')
  write(join(plugin, 'build.mjs'), `import fs from 'node:fs';import path from 'node:path';
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({command:'build',cwd:process.cwd()})+'\\n');
console.log('normal-build-output');
if(fs.existsSync(${JSON.stringify(join(directory, 'fail-build'))}))process.exit(37);
for(const name of ['standalone-bootstrap.js','standalone-plugin.js','standalone-bridge.js','standalone-connection.js','standalone-knowledge.js','model-binding-runtime.js', 'mcp-client-manager.js']){fs.mkdirSync('lib',{recursive:true});fs.copyFileSync('source.js',path.join('lib',name))}
const web=path.resolve('../../../../../apps/web/dsh-adapter/lib');fs.mkdirSync(web,{recursive:true});fs.writeFileSync(path.join(web,'platform-webserver.mjs'),'export {};\\n');fs.writeFileSync(path.join(web,'build.outputs.json'),JSON.stringify({schemaVersion:1,files:['platform-webserver.mjs']}));
`)
  write(join(bin, '.keep'), '')
  symlinkSync(process.execPath, join(bin, 'node'))
  const shim = join(root, 'packages/tooling/hep-deploy/platform-support/bin/pnpm')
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
const root=path.join(process.argv[process.argv.indexOf('--prefix')+1],'node_modules/pnpm');
const version=process.argv.at(-1).slice(5), entry='bin/pnpm.cjs';
fs.mkdirSync(path.join(root,'bin'),{recursive:true});
fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'pnpm',version,bin:{pnpm:entry}}));
fs.writeFileSync(path.join(root,entry),${JSON.stringify(pnpm)},{mode:0o755});
`
  write(join(bin, 'npm'), npm, 0o755)
  const env = { ...process.env, HOME: join(directory, 'home'), XDG_CACHE_HOME: undefined, COREPACK_HOME: undefined, HEP_NODE: join(bin, 'node'), HEP_PNPM: shim, HEP_OFFLINE: undefined, PATH: `${bin}:/usr/bin:/bin` }
  const rows = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  return { directory, root, plugin, web, bin, shim, env, rows, lock, log, pnpm, webLock, webPackage }
}

test('精简 Node 旁无 npm 时跳过无法运行的系统入口并使用兼容的 npm', t => {
  const f = fixture(t), node = join(f.directory, 'portable/node'), broken = join(f.directory, 'system/npm')
  write(node, '#!/bin/sh\nexit 99\n', 0o755)
  write(broken, '#!/bin/sh\nexit 1\n', 0o755)
  const environment = { HEP_NODE: node, PATH: [dirname(broken), f.bin].join(':') }
  assert.equal(preparedBuildNpm(environment), join(f.bin, 'npm'))
})

test('全新打包机无真实 pnpm/Node依赖时自动准备，完整锁与全部声明依赖就绪后离线复用', async t => {
  const f = fixture(t)
  await prepareBuildEnvironment('release-prepare', f.root, f.env)
  const selected = join(f.root, '.hep/state/toolchain/pnpm/11.28.5/node_modules/pnpm/bin/pnpm.cjs')
  assert.equal(f.env.HEP_PNPM, selected)
  assert.equal(f.env.PATH.split(':')[0], dirname(selected))
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm', 'pnpm', 'build'])
  assert.ok(f.rows()[0].args.includes('pnpm@11.28.5'))
  assert.deepEqual(f.rows()[1].args, ['install', '--frozen-lockfile'])
  assert.deepEqual(f.rows()[2], { command: 'pnpm', args: ['install', '--frozen-lockfile'], cwd: f.web })
  for (const name of ['js-yaml', 'fflate', 'typescript']) assert.ok(existsSync(join(f.plugin, 'node_modules', name, 'index.cjs')))
  const before = f.rows()
  await prepareBuildEnvironment('release-prepare', f.root, { ...f.env, HEP_PNPM: f.shim, HEP_OFFLINE: '1' })
  assert.deepEqual(f.rows().slice(0, -1), before, '新进程式重入也复用私有缓存和完整依赖，不重新安装')
  assert.equal(f.rows().at(-1).command, 'build')
})

test('只有 js-yaml 和相同锁不足以当作完整依赖，缺失声明包仍通过同一 frozen install 准备', async t => {
  const f = fixture(t)
  await prepareBuildEnvironment('release-prepare', f.root, f.env)
  rmSync(join(f.plugin, 'node_modules/fflate'), { recursive: true })
  await prepareBuildEnvironment('agent-prepare', f.root, f.env)
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm', 'pnpm', 'build', 'pnpm', 'build'])
  assert.ok(existsSync(join(f.plugin, 'node_modules/fflate/index.cjs')))
})

test('依赖安装失败保留非零结果，同一入口重试可恢复且不重复下载 pnpm', async t => {
  const f = fixture(t)
  write(join(f.directory, 'fail-install'), '1')
  await assert.rejects(prepareBuildEnvironment('release-prepare', f.root, f.env), /构建依赖准备失败（47）/)
  assert.equal(existsSync(join(f.plugin, 'node_modules/.pnpm/lock.yaml')), false)
  rmSync(join(f.directory, 'fail-install'))
  await prepareBuildEnvironment('release-prepare', f.root, f.env)
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm', 'pnpm', 'pnpm', 'build'])
})

test('离线缺失构建前置明确失败，不联网；安装及非构建命令不准备依赖', async t => {
  const f = fixture(t)
  await assert.rejects(prepareBuildEnvironment('release-prepare', f.root, { ...f.env, HEP_OFFLINE: '1' }), /离线环境缺少可用的 pnpm/)
  for (const command of ['install', 'verify', 'runtime-image-list', '--help']) await prepareBuildEnvironment(command, f.root, f.env)
  assert.deepEqual(f.rows(), [])
  assert.equal(existsSync(join(f.root, '.hep/state/toolchain')), false)
})

test('Web 冻结依赖在编译前按锁验证，离线拒绝漂移，联网只修复 Web 项目', async t => {
  const f = fixture(t), manifest = join(f.web, 'package.json'), virtualLock = join(f.web, 'node_modules/.pnpm/lock.yaml')
  await prepareBuildEnvironment('lfx-prepare', f.root, f.env)
  const seeded = spawnSync(f.env.HEP_PNPM, ['install', '--frozen-lockfile'], { cwd: f.web, env: f.env, encoding: 'utf8' })
  assert.equal(seeded.status, 0, seeded.stderr)
  const offline = { ...f.env, HEP_OFFLINE: '1' }, before = f.rows()
  const rejectBeforeBuild = async () => {
    await assert.rejects(prepareBuildEnvironment('release-prepare', f.root, offline), /离线环境缺少与当前锁匹配的Web 构建依赖/)
    assert.deepEqual(f.rows(), before)
    assert.equal(existsSync(join(f.web, 'lib')), false)
  }

  write(virtualLock, JSON.stringify({ ...JSON.parse(f.webLock), fixture: 'stale' }))
  await rejectBeforeBuild()
  write(virtualLock, f.webLock)
  write(manifest, JSON.stringify({ devDependencies: { ...f.webPackage.devDependencies, esbuild: '0.25.1' } }))
  await rejectBeforeBuild()
  write(manifest, JSON.stringify(f.webPackage))
  rmSync(join(f.web, 'node_modules/@types/node'), { recursive: true })
  await rejectBeforeBuild()

  await prepareBuildEnvironment('release-prepare', f.root, f.env)
  assert.deepEqual(f.rows().slice(before.length), [
    { command: 'pnpm', args: ['install', '--frozen-lockfile'], cwd: f.web },
    { command: 'build', cwd: f.plugin },
  ])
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

test('真实 release-prepare 使用 H02 合同拒绝不兼容业务版本后结束资源准备', t => {
  const f = fixture(t), business = join(f.directory, 'business'), data = join(f.directory, 'data'), version = '99.0.0'
  write(join(business, 'contract/asset-contract.v1.schema.json'), JSON.stringify({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `https://schemas.hep-lab.invalid/business/asset-contract/${version}/schema.json`,
  }))
  const result = spawnSync(process.execPath, [cli, 'release-prepare', '--program-root', f.root,
    '--data-root', data, '--environment', 'lab', '--kind', 'platform'], {
    env: { ...f.env, HARNESS_BUSINESS_AGENTS_ROOT: business }, encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /业务资产合同版本不兼容.*99\.0\.0/)
  assert.deepEqual(f.rows(), [])
  assert.equal(existsSync(data), false)
})

test('GC 持锁时从部署入口读取打包计划、升级状态和镜像就绪信息', t => {
  const f = fixture(t), data = join(f.directory, 'data')
  const launcher = join(f.root, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
  copyFileSync(new URL('../platform-support/dsh-deploy', import.meta.url), launcher)
  write(join(dirname(launcher), 'tool-env.sh'), `hep_command_storage() {
  echo 'GC 状态正在更新，请重试' >&2
  return 75
}
`)
  write(join(dirname(launcher), '../cli.mts'), `import { main } from ${JSON.stringify(new URL('../cli.mts', import.meta.url).href)}
process.exitCode = await main()
`)
  const invoke = (...args) => spawnSync(launcher, args, { env: f.env, encoding: 'utf8' })
  write(join(data, 'config/deployment.yaml'), JSON.stringify({ schemaVersion: 1, environments: { lab: { arch: 'arm64',
    platform: { assetsDir: 'program:.hep/state/assets', imageArchive: 'program:.hep/state/image.tar' }, agent: { resourcesDir: 'program:.hep/state/agent', mode: 'offline' } } } }))
  const yaml = join(f.plugin, 'node_modules/js-yaml')
  write(join(yaml, 'index.js'), 'exports.load = JSON.parse')
  const generated = join(f.plugin, 'lib/standalone-bootstrap.js')
  write(generated, 'export const source = 0;\n')
  write(join(f.root, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts'), `import { appendFileSync, readFileSync } from 'node:fs'\nimport { createHash } from 'node:crypto'\nappendFileSync(${JSON.stringify(f.log)}, '{"command":"identity"}\\n')\nconst fingerprint = createHash('sha256').update(readFileSync(${JSON.stringify(generated)})).digest('hex')\nconsole.log(JSON.stringify({ tag: 'fixture-arm64', fingerprint: 'sha256:' + fingerprint }))\n`)
  const planArgs = ['release-plan', '--program-root', f.root, '--data-root', data, '--environment', 'lab']
  const result = invoke(...planArgs)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).arch, 'arm64')
  assert.doesNotMatch(result.stderr, /install-output|normal-build-output/)
  assert.deepEqual(f.rows().map(row => row.command), ['identity'])
  write(join(f.plugin, 'source.js'), 'export const source = 2;\n')
  const repeated = invoke(...planArgs)
  assert.equal(repeated.status, 0, repeated.stderr)
  assert.equal(JSON.parse(repeated.stdout).arch, 'arm64')
  assert.deepEqual(f.rows().map(row => row.command), ['identity', 'identity'])
  assert.equal(JSON.parse(repeated.stdout).image.fingerprint, JSON.parse(result.stdout).image.fingerprint)
  assert.equal(readFileSync(generated, 'utf8'), 'export const source = 0;\n')

  const status = invoke('platform-update-status')
  assert.equal(status.status, 1)
  assert.match(status.stderr, /platform-update-status 需要 --transaction-id/)
  const readiness = invoke('runtime-image-readiness', '--data-root')
  assert.equal(readiness.status, 1)
  assert.match(readiness.stderr, /选项 --data-root 需要值/)
  const prepare = invoke('release-prepare', '--environment', 'lab')
  assert.equal(prepare.status, 75)
  assert.match(prepare.stderr, /GC 状态正在更新/)
})

test('平台打包与显式资源准备正常构建当前源码，不因旧制品存在跳过', async t => {
  for (const command of ['release-prepare', 'pack', 'agent-preview', 'agent-prepare']) {
    const f = fixture(t)
    await prepareBuildEnvironment(command, f.root, f.env)
    assert.ok(existsSync(join(f.root, 'apps/web/dsh-adapter/lib/build.outputs.json')), command)
    assert.ok(existsSync(join(f.plugin, 'lib/model-binding-runtime.js')), command)
    const before = f.rows()
    await prepareBuildEnvironment(command, f.root, f.env)
    assert.deepEqual(f.rows().slice(0, -1), before, command)
    assert.equal(f.rows().at(-1).command, 'build', command)
  }
})

test('真实 CLI 无镜像打包先按锁准备依赖，进入打包前不构建源工作树', t => {
  const f = fixture(t)
  write(join(f.directory, 'fail-build'), '1')
  const result = spawnSync(process.execPath, [cli, 'pack', '--no-image', '--no-data', '--arch', 'amd64',
    '--program-root', f.root, '--out', join(f.directory, 'out'), '--assets-dir', join(f.directory, 'missing-assets')],
  { env: f.env, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /离线资源缺少已构建的 DSH CLI/)
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm'])
  assert.equal(existsSync(join(f.root, 'apps/web/dsh-adapter/lib')), false)
})

test('正常构建失败保留阶段和非零状态，重试沿用已准备依赖', async t => {
  const f = fixture(t)
  write(join(f.directory, 'fail-build'), '1')
  await assert.rejects(prepareBuildEnvironment('release-prepare', f.root, f.env), /运行制品构建失败（37）/)
  assert.equal(existsSync(join(f.root, 'apps/web/dsh-adapter/lib/build.outputs.json')), false)
  rmSync(join(f.directory, 'fail-build'))
  await prepareBuildEnvironment('release-prepare', f.root, f.env)
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm', 'pnpm', 'build', 'build'])
})

test('已有Web清单无效或引用文件缺失时由正常构建恢复生成物', async t => {
  const f = fixture(t), manifest = join(f.root, 'apps/web/dsh-adapter/lib/build.outputs.json')
  await prepareBuildEnvironment('release-prepare', f.root, f.env)
  for (const value of ['{broken', JSON.stringify({ schemaVersion: 9, files: ['platform-webserver.mjs'] }),
    JSON.stringify({ schemaVersion: 1, files: ['missing-output.mjs'] })]) {
    write(manifest, value)
    await prepareBuildEnvironment('release-prepare', f.root, f.env)
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), { schemaVersion: 1, files: ['platform-webserver.mjs'] })
  }
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm', 'pnpm', 'build', 'build', 'build', 'build'])
})

test('LFX依赖准备不计算镜像身份，不会在离线安装路径隐式编译Web', async t => {
  const f = fixture(t)
  await prepareBuildEnvironment('lfx-prepare', f.root, f.env)
  assert.deepEqual(f.rows().map(row => row.command), ['npm', 'pnpm'])
  assert.equal(existsSync(join(f.root, 'apps/web/dsh-adapter/lib/build.outputs.json')), false)
  const before = f.rows()
  await prepareBuildEnvironment('lfx-prepare', f.root, { ...f.env, HEP_OFFLINE: '1' })
  assert.deepEqual(f.rows(), before)
})

test('pnpm 虚拟存储省略补丁路径时复用依赖，补丁哈希变化时拒绝离线复用', async t => {
  const f = fixture(t)
  await prepareBuildEnvironment('lfx-prepare', f.root, f.env)
  const lock = { ...JSON.parse(f.lock), patchedDependencies: { 'example@1.0.0': { hash: 'same-hash', path: 'patches/example.patch' } } }
  write(join(f.plugin, 'pnpm-lock.yaml'), JSON.stringify(lock))
  const virtualLock = join(f.plugin, 'node_modules/.pnpm/lock.yaml')
  const before = f.rows()
  const offline = { ...f.env, HEP_OFFLINE: '1' }
  write(virtualLock, JSON.stringify({ ...lock, patchedDependencies: { 'example@1.0.0': 'same-hash' } }))
  await prepareBuildEnvironment('lfx-prepare', f.root, offline)
  assert.deepEqual(f.rows(), before)
  write(virtualLock, JSON.stringify({ ...lock, patchedDependencies: { 'example@1.0.0': 'stale-hash' } }))
  await assert.rejects(prepareBuildEnvironment('lfx-prepare', f.root, offline), /离线环境缺少与当前锁匹配的插件依赖/)
})


const lockedVersion = '11.28.5'
function installedPnpm(directory, version = lockedVersion, entry = 'bin/pnpm.mjs') {
  write(join(directory, 'package.json'), JSON.stringify({ name: 'pnpm', version, bin: { pnpm: entry } }))
  const executable = join(directory, entry)
  write(executable, `#!${process.execPath}\nconsole.log(${JSON.stringify(version)})\n`, 0o755)
  return executable
}

test('原生 pnpm 按来源锁使用安装包、已准备资产、项目私有、显式工具和 Corepack', async t => {
  const f = fixture(t)
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const packaged = join(f.root, '.hep/toolchain/installed/pnpm/lib/node_modules/pnpm')
  const prepared = join(f.root, '.hep/state/deploy-platform-assets', arch, 'pnpm/lib/node_modules/pnpm')
  const privateStore = join(f.root, '.hep/state/toolchain/pnpm', lockedVersion, 'node_modules/pnpm')
  const explicit = join(f.bin, 'pnpm-explicit')
  write(explicit, `#!${process.execPath}
if (process.env.COREPACK_ENABLE_NETWORK !== '0' ||
    process.env.COREPACK_ENABLE_AUTO_PIN !== '0' || process.env.npm_config_offline !== 'true' ||
    process.env.npm_config_manage_package_manager_versions !== 'false') process.exit(90);
console.log('${lockedVersion}')
`, 0o755)
  const env = { ...f.env, HEP_PNPM: explicit, COREPACK_HOME: join(f.directory, 'corepack') }
  const corepack = installedPnpm(join(env.COREPACK_HOME, 'v1/pnpm', lockedVersion))
  assert.equal(preparedNativePnpm(f.root, env), explicit)
  // 裸转发器能运行，但打包必须拷贝可迁移的发行包。
  assert.equal(await prepareNativePnpm(f.root, { ...env, HEP_OFFLINE: '1' }), corepack)
  assert.equal(preparedNativePnpm(f.root, { ...env, HEP_PNPM: f.shim }), corepack)
  const cached = installedPnpm(privateStore)
  assert.equal(preparedNativePnpm(f.root, env), cached)
  installedPnpm(packaged, '10.30.3')
  assert.equal(preparedNativePnpm(f.root, env), cached)
  const collected = installedPnpm(prepared)
  assert.equal(await prepareNativePnpm(f.root, { ...env, HEP_OFFLINE: '1' }), collected)
  const bundled = installedPnpm(packaged)
  assert.equal(preparedNativePnpm(f.root, env), bundled)
  assert.equal(await preparedNativePnpmAsync(f.root, env), bundled)
  write(bundled, `#!${process.execPath}\nconsole.log('10.30.3')\n`, 0o755)
  assert.equal(await preparedNativePnpmAsync(f.root, env), collected)
  write(collected, `#!${process.execPath}\nconsole.log('10.30.3')\n`, 0o755)
  assert.equal(await preparedNativePnpmAsync(f.root, env), cached)
  assert.deepEqual(f.rows(), [])
})

test('只读发现展开 Corepack 默认 HOME 路径，拒绝版本和入口错配', async t => {
  const f = fixture(t), home = join(f.directory, 'private-home')
  const directory = join(home, '.cache/node/corepack/v1/pnpm', lockedVersion)
  const outside = installedPnpm(join(f.directory, 'outside'))
  write(join(directory, 'package.json'), JSON.stringify({ name: 'pnpm', version: lockedVersion, bin: { pnpm: outside } }))
  assert.equal(preparedNativePnpm(f.root, { ...f.env, HOME: home }), undefined)
  assert.equal(await preparedNativePnpmAsync(f.root, { ...f.env, HOME: home }), undefined)
  installedPnpm(directory, '10.30.3')
  assert.equal(preparedNativePnpm(f.root, { ...f.env, HOME: home }), undefined)
  const cached = installedPnpm(directory)
  assert.equal(preparedNativePnpm(f.root, { ...f.env, HOME: home }), cached)
  assert.equal(preparedNativePnpm(f.root, { ...f.env, HOME: home, HEP_PNPM: outside, COREPACK_HOME: join(f.directory, 'unrelated') }), outside)
  assert.deepEqual(f.rows(), [])
})

test('普通构建继续使用兼容 pnpm，原生入口忽略该工具的普通兼容版本', async t => {
  const f = fixture(t), compatible = join(f.bin, 'pnpm')
  write(compatible, f.pnpm.replace("console.log('11.28.5')", "console.log('10.30.3')"), 0o755)
  const environment = { ...f.env, HEP_PNPM: compatible }
  assert.equal(preparedNativePnpm(f.root, environment), undefined)
  await prepareBuildEnvironment('lfx-prepare', f.root, environment)
  assert.equal(environment.HEP_PNPM, compatible)
  assert.deepEqual(f.rows().map(row => row.command), ['pnpm'])
})

test('原生离线缺失拒绝联网，打包可安装来源锁版本后离线复用', async t => {
  const f = fixture(t), offline = { ...f.env, HEP_OFFLINE: '1' }
  await assert.rejects(prepareNativePnpm(f.root, offline), /离线环境缺少锁定的 pnpm@11\.28\.5/)
  assert.deepEqual(f.rows(), [])
  assert.equal(existsSync(join(f.root, '.hep/state/toolchain')), false)
  const prepared = await prepareNativePnpm(f.root, f.env)
  assert.equal(preparedNativePnpm(f.root, offline), prepared)
  assert.equal(await prepareNativePnpm(f.root, offline), prepared)
  const [install] = f.rows()
  assert.equal(f.rows().length, 1)
  assert.equal(install.command, 'npm')
  assert.ok(install.args.includes('--ignore-scripts'))
  assert.ok(install.args.includes('pnpm@11.28.5'))
})



test('原生探测拒绝版本声明和入口输出不符的缓存，打包机可修复后离线使用', async t => {
  const f = fixture(t)
  const cache = join(f.root, '.hep/state/toolchain/pnpm', lockedVersion)
  const wrong = installedPnpm(join(cache, 'node_modules/pnpm'))
  write(wrong, `#!${process.execPath}\nconsole.log('10.30.3')\n`, 0o755)
  assert.equal(preparedNativePnpm(f.root, f.env), undefined)
  const prepared = await prepareNativePnpm(f.root, f.env)
  assert.notEqual(prepared, wrong)
  assert.equal(preparedNativePnpm(f.root, { ...f.env, HEP_OFFLINE: '1' }), prepared)
  assert.equal(existsSync(wrong), false)
  assert.equal(f.rows().length, 1)
})
