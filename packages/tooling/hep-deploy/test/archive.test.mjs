import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import yauzl from '../platform-support/plugin/node_modules/yauzl/index.js'
import { archiveOutputScratch, publishArchive, run, writeZipInstaller, zipCreate, zipExtract } from '../fsutil.mts'
import { collectEntries, sha256File } from '../manifest.mts'
import { bundlePaths, deployToolDirectory, deployToolLayout } from '../bundle-layout.mts'
import { repositorySnapshotPolicy, writeRepositorySnapshot } from '../repository.mts'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { platformInstallationGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'

test('ZIP交付保留原生链接、空目录与Unix执行权限，并拒绝越界路径', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'bundle.zip'), target = join(root, 'target')
  mkdirSync(join(source, 'bin'), { recursive: true }); mkdirSync(join(source, 'empty'))
  writeFileSync(join(source, 'bin/launcher'), '#!/bin/sh\nexit 0\n'); chmodSync(join(source, 'bin/launcher'), 0o750)
  symlinkSync('bin/launcher', join(source, '入口'))
  zipCreate(source, archive)
  assert.deepEqual([...readFileSync(archive).subarray(0, 4)], [80, 75, 3, 4])
  zipExtract(archive, target)
  assert.equal(lstatSync(join(target, 'bin/launcher')).mode & 0o777, 0o750)
  assert.equal(readlinkSync(join(target, '入口')), 'bin/launcher')
  assert.equal(lstatSync(join(target, 'empty')).isDirectory(), true)
  const bad = join(root, 'bad.zip')
  const damagedPath = readFileSync(archive)
  // 等宽替换执行文件在本地和中央目录中的文件名，构造打包器本身不会写出的越界介质。
  const originalName = Buffer.from('bin/launcher'), replacementName = Buffer.from('../out/local')
  const indices = [damagedPath.indexOf(originalName), damagedPath.lastIndexOf(originalName)]
  assert.equal(indices.length, new Set(indices).size)
  for (const offset of indices) replacementName.copy(damagedPath, offset)
  writeFileSync(bad, damagedPath)
  assert.throws(() => zipExtract(bad, join(root, 'bad-target')), /越界路径/)
})

test('ZIP混合归档保留小文件、大文件和空文件，直接存储已压缩的依赖包', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-content-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'platform.zip'), target = join(root, 'target')
  mkdirSync(source)
  const executable = Buffer.alloc(2 * 1024 * 1024, 'large runtime payload\n')
  executable.write('runtime end', executable.length - 'runtime end'.length)
  const config = Buffer.from(JSON.stringify({ name: '测试配置', description: 'offline settings '.repeat(64) }))
  const dependencyArchive = 'dependencies.tgz'
  const files = [
    { name: 'config.json', contents: config, mode: 0o640 },
    { name: 'node', contents: executable, mode: 0o750 },
    { name: 'empty', contents: Buffer.alloc(0), mode: 0o600 },
    { name: dependencyArchive, contents: gzipSync('offline dependencies'), mode: 0o644 },
  ]
  for (const { name, contents, mode } of files) {
    const path = join(source, name)
    writeFileSync(path, contents)
    chmodSync(path, mode)
  }
  zipCreate(source, archive)
  const zip = await yauzl.openPromise(archive)
  const methods = new Map()
  for await (const entry of zip.eachEntry()) methods.set(entry.fileName, entry.compressionMethod)
  assert.equal(methods.get(dependencyArchive), 0)
  zipExtract(archive, target)
  for (const { name, contents, mode } of files) {
    const path = join(target, name)
    assert.deepEqual(readFileSync(path), contents, name)
    assert.equal(lstatSync(path).mode & 0o777, mode, name)
  }
})

test('跨盘归档在交付盘的 .tmp 完成压缩并原子发布', t => {
  const sourceDevice = statSync(tmpdir()).dev
  const deliveryDevice = lstatSync('/dev/shm', { throwIfNoEntry: false })
  if (!deliveryDevice?.isDirectory() || deliveryDevice.dev === sourceDevice) return t.skip('需要分开的工作盘与 tmpfs')
  const scratch = mkdtempSync(join(tmpdir(), 'hep-archive-scratch-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const delivery = mkdtempSync('/dev/shm/hep-archive-delivery-')
  t.after(() => rmSync(delivery, { recursive: true, force: true }))
  const source = join(scratch, 'media')
  mkdirSync(source)
  writeFileSync(join(source, 'payload'), 'delivery on another device')

  const operation = archiveOutputScratch(scratch, delivery)
  const archive = join(delivery, 'result.zip'), pending = join(operation.path, 'bundle.zip')
  try {
    assert.ok(operation.path.startsWith(join(delivery, '.tmp/work') + '/'))
    assert.equal(statSync(operation.path).dev, deliveryDevice.dev)
    zipCreate(source, pending)
    const sha256 = sha256File(pending)
    writeFileSync(archive, 'previous bytes')
    assert.throws(() => publishArchive(pending, archive), { code: 'EEXIST' })
    assert.equal(readFileSync(archive, 'utf8'), 'previous bytes')
    publishArchive(pending, archive, true)
    assert.equal(sha256File(archive), sha256)
    assert.equal(statSync(archive).mode & 0o777, 0o600)
    const expanded = join(scratch, 'expanded')
    zipExtract(archive, expanded)
    assert.equal(readFileSync(join(expanded, 'payload'), 'utf8'), 'delivery on another device')
  } finally { operation.close() }
  assert.deepEqual(readdirSync(join(delivery, '.tmp/work')), [])
})

test('绑定挂载与交付目录同设备时仍在交付挂载内原子发布', t => {
  const namespace = ['--user', '--map-root-user', '--mount', '--propagation', 'private', '--']
  if (process.platform !== 'linux' || spawnSync('unshare', [...namespace, 'true']).status !== 0) {
    return t.skip('需要 Linux 本地挂载命名空间')
  }
  const root = mkdtempSync(join(tmpdir(), 'hep-archive-bind-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const directory of ['input', 'bound', 'delivery']) mkdirSync(join(root, directory))
  const verify = `
    import assert from 'node:assert/strict'
    import { linkSync, readFileSync, statSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { archiveOutputScratch, assertArchiveDestination, publishArchive } from ${JSON.stringify(new URL('../fsutil.mts', import.meta.url).href)}
    const [source, delivery] = process.argv.slice(2)
    assert.equal(statSync(source).dev, statSync(delivery).dev)
    const staged = join(source, 'input.txt'), published = join(delivery, 'agent.zip')
    writeFileSync(staged, 'archive bytes')
    assert.throws(() => linkSync(staged, published), { code: 'EXDEV' })
    assert.throws(() => assertArchiveDestination(source, delivery), /交付目录/)
    const scratch = archiveOutputScratch(source, delivery)
    try {
      assert.ok(scratch.path.startsWith(join(delivery, '.tmp/work') + '/'))
      const pending = join(scratch.path, 'agent.zip')
      writeFileSync(pending, readFileSync(staged))
      publishArchive(pending, published)
      assert.equal(readFileSync(published, 'utf8'), 'archive bytes')
    } finally { scratch.close() }
  `
  const script = 'mount --bind "$1/input" "$1/bound"\nexec "$2" --input-type=module - "$1/bound" "$1/delivery"'
  const checked = spawnSync('unshare', [...namespace, 'bash', '-euc', script, 'archive-bind', root, process.execPath],
    { input: verify, encoding: 'utf8', timeout: 15_000 })
  assert.equal(checked.status, 0, checked.error?.message ?? checked.stderr)
})

test('ZIP外层安装直接解压并执行，摘要侧文件过期不阻止平台或独立包安装', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep zip install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'platform.zip'), receipt = join(root, 'receipt')
  mkdirSync(join(source, 'install'), { recursive: true })
  writeFileSync(join(source, 'install/install.sh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${receipt}'\n`); chmodSync(join(source, 'install/install.sh'), 0o755)
  zipCreate(source, archive)
  writeFileSync(archive + '.sha256', `${'0'.repeat(64)}  platform.zip\n`)
  writeZipInstaller(root, 'platform')
  run(join(root, 'install.sh'), ['--archive', archive, '--port', '18125'])
  assert.equal(readFileSync(receipt, 'utf8'), '--port\n18125\n')
  rmSync(join(source, 'install'), { recursive: true })
  writeFileSync(join(source, 'dsh-dev'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${receipt}'\n`); chmodSync(join(source, 'dsh-dev'), 0o755)
  const agent = join(root, 'agent.zip')
  zipCreate(source, agent)
  writeFileSync(agent + '.sha256', `${'0'.repeat(64)}  agent.zip\n`)
  const wrongProduct = spawnSync(join(root, 'install.sh'), ['--archive', agent], { encoding: 'utf8' })
  assert.notEqual(wrongProduct.status, 0, '平台引导只调用已声明的install入口，不猜测其他产品或旧布局')
  assert.equal(readFileSync(receipt, 'utf8'), '--port\n18125\n', '缺失平台入口时不运行独立包launcher')
  writeZipInstaller(root, 'agent')
  run(join(root, 'install.sh'), ['--archive', agent, '--port', '18552'], { cwd: root })
  assert.equal(readFileSync(receipt, 'utf8'), 'install\n--port\n18552\n')
})

test('从不同工作目录生成的离线安装器字节一致', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-installer-cwd-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const second = join(root, 'second')
  mkdirSync(second)
  const source = new URL('../fsutil.mts', import.meta.url).href
  const script = `import { writeZipInstaller } from ${JSON.stringify(source)}
writeZipInstaller(process.argv[1], 'agent')`
  run(process.execPath, ['--input-type=module', '--eval', script, root], { cwd: process.cwd() })
  run(process.execPath, ['--input-type=module', '--eval', script, second], { cwd: root })
  assert.equal(sha256File(join(root, 'install.sh')), sha256File(join(second, 'install.sh')))
})

test('ZIP 中的未压缩镜像内容变化时按原条目 CRC32 拒绝解包', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-crc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'runtime.zip')
  mkdirSync(source)
  const original = Buffer.from('fixture docker runtime archive payload')
  writeFileSync(join(source, 'dsh-runtime.tar'), original)
  zipCreate(source, archive)
  const corrupted = readFileSync(archive)
  const offset = corrupted.indexOf(original)
  assert.ok(offset > 0)
  corrupted[offset] ^= 1
  writeFileSync(archive, corrupted)
  assert.throws(() => zipExtract(archive, join(root, 'target')), /CRC32 校验失败/)
})

function verifyZipInstallerWithExtractor(t, extractor) {
  const lookup = extractor === 'python3' ? 'command -p -v "$1"' : 'command -v "$1"'
  const executable = spawnSync('bash', ['-c', lookup, 'fixture', extractor], { encoding: 'utf8' }).stdout.trim()
  if (!executable) { t.skip(`系统未安装 ${extractor}`); return }
  const root = mkdtempSync(join(tmpdir(), `hep zip ${extractor}-`))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const outside = join(root, 'bin'), source = join(root, 'source')
  mkdirSync(outside)
  for (const tool of ['bash', 'basename', 'cat', 'chmod', 'mktemp', 'realpath', 'rm', 'tar', 'xz']) {
    const path = run('bash', ['-c', 'command -v "$1"', 'fixture', tool]).trim()
    symlinkSync(path, join(outside, tool))
  }
  symlinkSync(executable, join(outside, extractor))
  const parent = join(root, '.tmp', 'work')
  const temp = join(parent, `operation-archive-${extractor}`)
  const linked = join(parent, 'operation-archive-linked')
  mkdirSync(temp, { recursive: true })
  symlinkSync(temp, linked, 'dir')
  const env = { PATH: outside, TMPDIR: temp }
  const bundledNode = "#!/bin/sh\nexec '" + process.execPath + "' \"$@\"\n"
  for (const kind of ['agent', 'platform']) {
    rmSync(source, { recursive: true, force: true })
    const entry = kind === 'agent' ? 'dsh-dev' : 'install/install.sh'
    const nodeDirectory = kind === 'agent' ? join(source, 'runtime/node/bin') : join(root, 'node-tree/node-fixture/bin')
    mkdirSync(nodeDirectory, { recursive: true })
    writeFileSync(join(nodeDirectory, 'node'), bundledNode, { mode: 0o755 })
    mkdirSync(join(source, entry, '..'), { recursive: true })
    writeFileSync(join(source, entry), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
    if (kind === 'platform') {
      mkdirSync(join(source, 'install/offline/node'), { recursive: true })
      run('tar', ['-cJf', join(source, 'install/offline/node/node-fixture-linux-amd64.tar.xz'), '-C', join(root, 'node-tree'), 'node-fixture'])
    }
    const archive = join(root, kind + '.zip')
    zipCreate(source, archive)
    writeZipInstaller(root, kind)
    const args = kind === 'agent' ? ['--prefix=' + root + '/other install'] : ['--port', '18123']
    const rejected = spawnSync(join(root, 'install.sh'), ['--archive', archive, ...args], {
      encoding: 'utf8', env: { ...env, TMPDIR: linked },
    })
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, /安装暂存须使用当前账户拥有的实体目录/)
    const result = run(join(root, 'install.sh'), ['--archive', archive, ...args], { env })
    assert.deepEqual(result.trim().split('\n'), kind === 'agent' ? ['install', ...args] : args)
  }
}

test('无宿主 Node、Python 和 unzip 时用现有 bsdtar 装载独立包和平台 tar.xz 中的 Node', t => {
  verifyZipInstallerWithExtractor(t, 'bsdtar')
})

test('ZIP 安装器在仅有 Python ZIP 工具时装载独立包和平台 tar.xz 中的 Node', t => {
  verifyZipInstallerWithExtractor(t, 'python3')
})

test('公开 ZIP 或包内入口收到终止信号时关闭安装进程并清理暂存', { timeout: 45_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-install-launcher-cancel-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'bundle.zip')
  const staged = join(root, '.tmp/work/operation-cancel')
  const install = join(source, 'install')
  const tools = join(source, bundlePaths.program, deployToolDirectory)
  const node = join(install, 'offline/node/bin/node')
  for (const directory of [tools, join(node, '..'), staged]) mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(node, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 })
  writeFileSync(join(install, 'install.sh'), readFileSync(new URL('../install.sh', import.meta.url)), { mode: 0o755 })
  writeFileSync(join(tools, 'install-process.sh'), readFileSync(new URL('../install-process.sh', import.meta.url)))
  writeFileSync(join(tools, 'cli.mts'), `import { writeFileSync } from 'node:fs'
const receipt = process.argv.at(-1)
process.stdin.once('data', data => {
  writeFileSync(receipt, JSON.stringify({ pid: process.pid, shell: process.ppid, input: data.toString() }))
})
process.on('SIGTERM', () => { writeFileSync(receipt + '.stopped', 'ok'); process.exit(143) })
setInterval(() => {}, 1000)
`)
  zipCreate(source, archive)
  writeZipInstaller(root, 'platform')
  for (const endpoint of ['outer', 'inner']) {
    const receipt = join(root, endpoint)
    const child = spawn(join(root, 'install.sh'), ['--archive', archive, receipt], {
      env: { ...process.env, TMPDIR: staged }, stdio: ['pipe', 'ignore', 'pipe'],
    })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM') })
    const exited = once(child, 'close')
    child.stdin.end('从公开入口进入的原始输入')
    const deadline = Date.now() + 12_000
    while (child.exitCode === null && Date.now() < deadline && !(statSync(receipt, { throwIfNoEntry: false })?.size)) await delay(30)
    const payload = JSON.parse(readFileSync(receipt, 'utf8'))
    assert.equal(payload.input, '从公开入口进入的原始输入')
    process.kill(endpoint === 'outer' ? child.pid : payload.shell, 'SIGTERM')
    assert.deepEqual(await exited, [143, null])
    assert.equal(readFileSync(receipt + '.stopped', 'utf8'), 'ok')
    assert.throws(() => process.kill(payload.pid, 0), { code: 'ESRCH' })
    assert.deepEqual(readdirSync(staged), [])
  }
})

test('完整包安装采用当前代际的账户规范路径，拒绝覆盖普通目录和符号链接', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep zip target '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, '实际账户 with spaces'), workspace = join(home, 'hep-lab')
  const bundle = join(root, 'media'), prefix = join(workspace, bundlePaths.program)
  mkdirSync(home)
  mkdirSync(join(bundle, bundlePaths.install), { recursive: true })
  mkdirSync(join(bundle, bundlePaths.program), { recursive: true })
  mkdirSync(join(bundle, bundlePaths.data), { recursive: true })
  mkdirSync(join(bundle, bundlePaths.business), { recursive: true })
  writeFileSync(join(bundle, bundlePaths.program, 'asset'), 'current source')
  const deploy = join(bundle, bundlePaths.program, deployToolDirectory)
  mkdirSync(deploy, { recursive: true })
  writeFileSync(join(deploy, 'cli.mts'), 'export {}\n')
  writeFileSync(join(deploy, 'install.sh'), '#!/bin/sh\n')
  writeFileSync(join(deploy, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/hep-deploy' }))
  const source = join(root, 'fixture-source')
  run('git', ['init', '--quiet', '--initial-branch=main', source])
  run('git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '--allow-empty', '-m', '建立安装夹具'])
  const commit = run('git', ['-C', source, 'rev-parse', 'HEAD']).trim()
  for (const name of ['control', 'program', 'data', 'manager-home', 'business']) {
    writeRepositorySnapshot(source, join(bundle, bundlePaths.repositories, name + '.bundle'), commit, 'main')
  }
  const manifest = { schemaVersion: 1, installationGeneration: platformInstallationGeneration, gitSnapshotPolicy: repositorySnapshotPolicy,
    package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64', commit, actual_commit: commit, branch: 'main', deployLayout: deployToolLayout },
    source: { home: root, programRoot: prefix, programOrigin: '/fixture/program.git', dataOrigin: '/fixture/data.git' },
    data: { sensitive: false, commit, branch: 'main' },
    workspace: { sourceRoot: root, directoryLayoutVersion: contract.splitWorkspace.version,
      repositories: [['control', '.'], ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]]
        .map(([name, path]) => ({ name, path, origin: `/fixture/${name}.git`, commit, branch: 'main' })) },
    runtime: {}, files: collectEntries(bundle) }
  writeFileSync(join(bundle, bundlePaths.manifest), JSON.stringify(manifest))
  const preload = join(root, 'account.cjs')
  writeFileSync(preload, `const os = require('node:os'); const original = os.userInfo; os.userInfo = (...args) => ({ ...original(...args), homedir: ${JSON.stringify(home)} }); require('node:module').syncBuiltinESMExports();\n`)
  const install = (...args) => spawnSync(process.execPath, ['--require', preload, new URL('../cli.mts', import.meta.url).pathname,
    'install', '--bundle-root', bundle, '--dry-run', '--json', ...args], { encoding: 'utf8', env: { ...process.env, HOME: join(root, 'other-home') } })
  const result = install()
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.status, 'planned')
  assert.equal(report.installationRoot, workspace)
  assert.equal(report.prefix, prefix)
  assert.equal(report.dataRoot, join(workspace, contract.splitWorkspace.data))
  assert.equal(install('--prefix', prefix, '--data-root', report.dataRoot).status, 0)
  assert.match(install('--prefix', join(root, '其他安装', bundlePaths.program)).stderr, /规范安装路径/)
  assert.match(install('--data-root', join(root, 'other-data')).stderr, /规范安装路径/)
  symlinkSync(bundle, workspace)
  assert.match(install().stderr, /真实目录/)
  rmSync(workspace)
  mkdirSync(workspace)
  writeFileSync(join(workspace, 'unrelated'), 'untouched')
  assert.match(install().stderr, /已存在且非空/)
  assert.equal(readFileSync(join(workspace, 'unrelated'), 'utf8'), 'untouched')
  assert.equal(lstatSync(bundle).isDirectory(), true)
})

test('超过65535项的完整平台资源写入ZIP64中央目录并可解压', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip64-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'large.zip')
  mkdirSync(source)
  for (let index = 0; index < 65536; index++) writeFileSync(join(source, String(index)), '')
  zipCreate(source, archive)
  assert.ok(readFileSync(archive).includes(Buffer.from([80, 75, 6, 6])), '包含ZIP64 end of central directory')
  zipExtract(archive, join(root, 'extracted'))
  assert.equal(readdirSync(join(root, 'extracted')).length, 65536)
  assert.equal(lstatSync(join(root, 'extracted/65535')).isFile(), true)
})
