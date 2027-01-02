import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { contract } from '../../../host/hep-context/contracts/directory-layout.ts'
import { processBirth } from '../../../host/hep-context/contracts/platform-entry.ts'
import { assertPlatformLaunchReady, blockingPlatformSwitch, platformUpdateBootId, updateLocation } from '../platform-update-receipt.mts'
import { installedGitDirectory, platformInstallationGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'
import { dshSourceLockFile } from '../../../host/hep-context/contracts/source-lock.ts'
import { bundlePaths, deployToolLayout } from '../bundle-layout.mts'
import { run, tarCreate, tarList, zipCreate, zipExtract } from '../fsutil.mts'
import { collectEntries, sha256File, writeManifest } from '../manifest.mts'
import { platformUpdateTarget, platformUpdateTargetMatches, verifyPlatformUpdate } from '../platform-update-manifest.mts'
import { stagePlatformUpdate } from '../platform-update-stage.mts'
import { preparePlatformSwitch, switchPlatformFiles, verifyPlatformSwitch } from '../platform-update-switch.mts'
import { allocateCommandScratch } from '../layout/temporary-gc.mts'
import { programDependencyProjects } from '../program-dependencies.mts'
import { repositorySnapshotPolicy, snapshotRepository } from '../repository.mts'
import { workspaceInstallDataPath } from '../workspace.mts'

function fixture(t, target) {
  const root = mkdtempSync(join(tmpdir(), 'platform-update-manifest-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bundle = join(root, 'bundle'), source = join(root, 'source'), trustedKey = join(root, 'release.pub')
  mkdirSync(bundle)
  mkdirSync(source)
  const keys = generateKeyPairSync('ed25519')
  writeFileSync(trustedKey, keys.publicKey.export({ type: 'spki', format: 'pem' }))
  const archives = { program: 'program.tar', managerHome: 'manager-home.tar', platformPlugins: 'platform-plugins.tar' }
  const components = Object.fromEntries(Object.entries(archives).map(([name, archive], index) => {
    writeFileSync(join(source, 'fixture.txt'), name)
    const path = join(bundle, archive)
    tarCreate(source, path)
    return [name, { commit: String(index + 1).repeat(40), sha256: sha256File(path), bytes: statSync(path).size }]
  }))
  const { arch, ...compatibility } = target
  const manifest = { kind: 'platform-update', schemaVersion: 1, arch, compatibility, components }
  function signed(value = manifest, signingKey = keys.privateKey) {
    const bytes = Buffer.from(JSON.stringify(value))
    writeFileSync(join(bundle, 'platform-update.json'), bytes)
    writeFileSync(join(bundle, 'platform-update.sig'), sign(null, bytes, signingKey))
    return createHash('sha256').update(bytes).digest('hex')
  }
  return { root, bundle, source, keys, trustedKey, manifest, signed }
}

const runtime = { id: 'sha256:' + '1'.repeat(64), fingerprint: 'sha256:' + '2'.repeat(64) }
const laboratory = { installationGeneration: platformInstallationGeneration, runtime,
  arch: 'amd64', layoutVersion: contract.splitWorkspace.version, programCommit: 'a'.repeat(40),
  dshCommit: 'b'.repeat(40), dshVersion: '0.4.0-rc.1', dshLockSha256: 'c'.repeat(64), dataLayoutSha256: 'd'.repeat(64) }

test('平台独立升级只接受受信签名和三个完整制品，检查实际目标兼容性', t => {
  const { bundle, source, trustedKey, manifest, signed } = fixture(t, laboratory)
  const check = (target = laboratory) => verifyPlatformUpdate(bundle, trustedKey, target)
  const manifestSha256 = signed()
  const report = check()
  assert.equal(report.manifestSha256, manifestSha256)
  assert.deepEqual(Object.keys(report.components), ['program', 'managerHome', 'platformPlugins'])
  assert.throws(() => verifyPlatformUpdate(bundle, join(bundle, 'program.tar'), laboratory), /受信公钥/)
  assert.throws(() => check({ ...laboratory, arch: 'arm64' }), /架构/)
  assert.throws(() => check({ ...laboratory, layoutVersion: 0 }), /不兼容/)
  assert.throws(() => check({ ...laboratory, dataLayoutSha256: 'c'.repeat(64) }), /不兼容/)
  assert.throws(() => check({ ...laboratory, dshCommit: 'c'.repeat(40) }), /不兼容/)
  assert.throws(() => check({ ...laboratory, dshLockSha256: 'd'.repeat(64) }), /不兼容/)
  assert.throws(() => check({ ...laboratory, programCommit: 'd'.repeat(40) }), /不兼容/)
  assert.ok(platformUpdateTargetMatches(laboratory, report))
  assert.deepEqual(report.compatibility.runtime, runtime)
  assert.throws(() => check({ ...laboratory, runtime: { ...runtime, fingerprint: 'sha256:' + '3'.repeat(64) } }), /标准 Runtime 不兼容/)
  const { installationGeneration, ...oldCompatibility } = manifest.compatibility
  signed({ ...manifest, compatibility: oldCompatibility })
  assert.throws(check, /不兼容/)
  signed({ ...manifest, compatibility: { ...manifest.compatibility, runtime: undefined } })
  assert.throws(check, /标准 Runtime 不兼容/)
  signed(manifest, generateKeyPairSync('ed25519').privateKey)
  assert.throws(check, /签名不符/)
  signed({ ...manifest, components: { ...manifest.components, data: manifest.components.program } })
  assert.throws(check, /三份制品/)
  signed()
  writeFileSync(join(bundle, 'manager-home.tar'), Buffer.alloc(manifest.components.managerHome.bytes, 0x42))
  assert.throws(check, /摘要不符/)
  rmSync(join(bundle, 'manager-home.tar'))
  symlinkSync(join(source, 'fixture.txt'), join(bundle, 'manager-home.tar'))
  assert.throws(check, /普通文件/)
})

function cliWorkspace(t) {
  const source = fileURLToPath(new URL('../../../..', import.meta.url))
  const root = mkdtempSync(join(tmpdir(), 'platform-update-installed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const programRoot = join(root, contract.repositories.program), dataRoot = join(root, contract.splitWorkspace.data)
  const repositories = [['control', '.'], ['manager-home', contract.repositories.managerHome], ['business', contract.repositories.business]]
    .map(([name, path]) => ({ name, path, origin: 'https://example.test/' + name + '.git', commit: 'a'.repeat(40) }))
  for (const path of ['.', contract.repositories.program, contract.splitWorkspace.data, ...repositories.slice(1).map(item => item.path)]) {
    mkdirSync(join(root, path), { recursive: true })
    run('git', ['-C', join(root, path), 'init', '-q', '--template='])
  }
  const layout = 'packages/host/hep-context/resources/directory-layout.json'
  for (const path of [layout, dshSourceLockFile, 'packages/host/hep-context/package.json',
    'packages/runtime/hep-business-runtime/package.json']) write(programRoot, path, readFileSync(join(source, path)))
  run('git', ['-C', programRoot, 'add', '.'])
  run('git', ['-C', programRoot, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Update Fixture', 'commit', '-qm', '签名升级基线'])
  const commit = run('git', ['-C', programRoot, 'rev-parse', 'HEAD']).trim()
  write(root, 'manager-workspace/.manager-workspace', '')
  const workspaceId = 'workspace-signed-update-fixture'
  write(dataRoot, 'workspace.json', JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const record = {
    schemaVersion: 1, installationGeneration: platformInstallationGeneration, image: runtime, files: [],
    package: { commit }, source: { programOrigin: 'https://example.test/program.git', dataOrigin: 'https://example.test/data.git' },
    data: { workspaceId }, workspace: { directoryLayoutVersion: contract.splitWorkspace.version, repositories },
  }
  write(programRoot, '.hep/state/installation.json', JSON.stringify(record))
  const { target } = platformUpdateTarget(programRoot, dataRoot)
  const command = (name, ...args) => [fileURLToPath(new URL('../cli.mts', import.meta.url)), name, ...args,
    '--program-root', programRoot, '--data-root', dataRoot]
  const cli = (...args) => spawnSync(process.execPath, command(...args), { encoding: 'utf8' })
  return { cli, command, programRoot, dataRoot, target, record }
}

function withBundledGitOnly(programRoot, work) {
  const git = join(programRoot, installedGitDirectory, 'git')
  mkdirSync(dirname(git), { recursive: true })
  copyFileSync(run('which', ['git']).trim(), git)
  chmodSync(git, 0o755)
  const bin = mkdtempSync(join(tmpdir(), 'platform-update-local-path-'))
  const previous = process.env.PATH
  try {
    for (const command of ['tar', 'gzip', 'sync']) symlinkSync(run('which', [command]).trim(), join(bin, command))
    process.env.PATH = bin
    assert.equal(spawnSync('git', ['--version']).error?.code, 'ENOENT')
    return work(git)
  } finally {
    process.env.PATH = previous
    rmSync(bin, { recursive: true, force: true })
  }
}

test('部署 CLI 按安装布局、锁版 DSH 和宿主架构核对签名制品', t => {
  const { cli, target } = cliWorkspace(t)
  const { bundle, trustedKey, signed } = fixture(t, target)
  signed()
  const result = cli('verify-platform-update', '--bundle-root', bundle, '--trusted-key', trustedKey)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).status, 'verified')
})

test('同为第 3 版目录，缺代际回执或数据根身份不符时拒绝升级', t => {
  const { cli, programRoot, dataRoot, target, record } = cliWorkspace(t)
  const { bundle, trustedKey, signed } = fixture(t, target)
  signed()
  const check = () => cli('verify-platform-update', '--bundle-root', bundle, '--trusted-key', trustedKey)
  const path = '.hep/state/installation.json'
  write(programRoot, path, JSON.stringify({ ...record, installationGeneration: undefined }))
  assert.match(check().stderr, /安装代际/)
  rmSync(join(programRoot, path))
  assert.match(check().stderr, /缺少安装回执/)
  write(programRoot, path, JSON.stringify(record))
  write(dataRoot, 'workspace.json', JSON.stringify({ schemaVersion: 1, id: 'workspace-other' }))
  assert.match(check().stderr, /数据根身份不一致/)
})

test('签名事务中断后禁止混合启动，活跃执行器可启动已核对的回退版本', t => {
  const { programRoot, dataRoot, target, record } = cliWorkspace(t)
  const id = '00000000-0000-4000-8000-000000000001'
  const receipt = {
    schemaVersion: 1, kind: 'platform-update-preflight', id, attempts: 1,
    binding: { programRoot, dataRoot, workspaceId: record.data.workspaceId },
    release: { compatibility: target, manifestSha256: 'e'.repeat(64), components: { program: { commit: 'f'.repeat(40) } } },
  }
  const roots = { programRoot, dataRoot }, bootId = platformUpdateBootId()
  const accept = () => assertPlatformLaunchReady(roots)
  const saved = (status, birth, boot = bootId) => write(programRoot, `.hep/state/platform-updates/${id}/receipt.json`,
    JSON.stringify({ ...receipt, status, worker: { pid: process.pid, birth, bootId: boot } }))
  const birth = processBirth(process.pid)
  assert.ok(birth)
  saved('switching', birth)
  assert.throws(accept, /尚未完成/)
  saved('starting', birth)
  assert.throws(accept, /尚未完成/)
  saved('starting-restored', 'stale')
  assert.throws(accept, /尚未完成/)
  saved('starting-restored', birth, 'other-boot')
  assert.equal(blockingPlatformSwitch(roots)?.running, false)
  assert.throws(accept, /尚未完成/)
  saved('starting-restored', birth)
  assert.throws(accept, /尚未完成/)
  assert.doesNotThrow(() => assertPlatformLaunchReady(roots, { systemd: false, parent: process.pid }))
  assert.doesNotThrow(() => assertPlatformLaunchReady(roots, { systemd: true, parent: 0 }))
  withBundledGitOnly(programRoot, () => {
    assert.equal(blockingPlatformSwitch(roots), undefined)
    assert.doesNotThrow(() => assertPlatformLaunchReady(roots, { systemd: true, parent: 0 }))
  })
  saved('rolled-back', birth, 'other-boot')
  assert.doesNotThrow(accept)
})

function write(root, path, contents) {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, contents)
}

function frozenRepository(source, release, component, path) {
  const git = (...args) => run('git', ['-C', source, ...args])
  git('init', '-b', 'main')
  git('remote', 'add', 'origin', `https://example.test/${component}.git`)
  git('add', '.')
  git('-c', 'user.email=release-fixture@example.test', '-c', 'user.name=Release Fixture', 'commit', '-m', '冻结源码')
  return snapshotRepository(source, join(release, path), join(release, bundlePaths.repositories, component + '.bundle'))
}

function offlineRelease(root, programRoot, { arch, layoutVersion }) {
  const release = join(root, 'release'), program = join(root, 'program-source'), home = join(root, 'manager-source')
  const directory = 'packages/host/hep-context', resource = directory + '/resources/directory-layout.json'
  const catalog = directory + '/resources/plugin-catalog.json', plugin = directory + '/lib/index.js'
  const pkg = '@harness-engineering-platform/hep-context'
  write(program, resource, readFileSync(join(programRoot, resource)))
  write(program, dshSourceLockFile, readFileSync(join(programRoot, dshSourceLockFile)))
  write(program, directory + '/package.json', JSON.stringify({ exports: { './plugin-catalog-data': './resources/plugin-catalog.json' } }))
  write(program, catalog, JSON.stringify({ packages: { [pkg]: directory }, nodes: [
    { id: 'H01', name: 'hep-context', package: pkg, source: directory + '/src/index.ts', output: plugin },
  ] }))
  write(program, directory + '/src/index.ts', 'export const id = "H01"\n')
  write(home, 'profiles/harness-platform/package.json', '{}')
  write(home, 'skills/demo/SKILL.md', '# 预置方法')
  write(home, '.credentials.yaml', 'fixture: keep-local')
  write(home, 'AGENTS.override.md', '保留本地覆盖')
  const lock = 'lockfileVersion: 9.0\n'
  for (const path of programDependencyProjects) {
    write(program, path + '/package.json', '{}')
    write(program, path + '/pnpm-lock.yaml', lock)
  }
  const p = frozenRepository(program, release, 'program', bundlePaths.program)
  const m = frozenRepository(home, release, 'manager-home', bundlePaths.managerHome)
  for (const path of [bundlePaths.program, bundlePaths.managerHome]) rmSync(join(release, path, '.git'), { recursive: true })
  write(release, join(bundlePaths.program, plugin), 'export const id = "H01"\n')
  for (const path of programDependencyProjects) write(release, join(bundlePaths.program, path, 'node_modules/.pnpm/lock.yaml'), lock)
  for (const path of [workspaceInstallDataPath(layoutVersion) + '/config/deployment.yaml', bundlePaths.business + '/private.md',
    bundlePaths.managerHome + '/sessions/session.json', bundlePaths.managerHome + '/attachments/attachment.txt']) {
    write(release, path, '现场数据')
  }
  const manifest = {
    schemaVersion: 1, installationGeneration: platformInstallationGeneration, image: runtime, gitSnapshotPolicy: repositorySnapshotPolicy,
    package: { ...p, arch, snapshot: 'HEAD', deployLayout: deployToolLayout }, data: {},
    source: { programOrigin: p.origin, dataOrigin: 'https://example.test/data.git' },
    workspace: { directoryLayoutVersion: layoutVersion, repositories: [
      { name: 'control', path: '.', origin: 'https://example.test/control.git' },
      { name: 'manager-home', path: bundlePaths.managerHome, ...m },
      { name: 'business', path: bundlePaths.business, origin: 'https://example.test/business.git' },
    ] },
    files: collectEntries(release),
  }
  mkdirSync(dirname(join(release, bundlePaths.manifest)), { recursive: true })
  writeManifest(join(release, bundlePaths.manifest), manifest)
  return { release, program, home, manifest, plugin }
}

async function serveFixture(t, root, archive) {
  const key = join(root, 'https.key'), cert = join(root, 'https.pem')
  run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert])
  const bytes = readFileSync(archive)
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: '/update.zip' }).end()
    if (req.url === '/downgrade') return res.writeHead(302, { location: 'http://127.0.0.1/update.zip' }).end()
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': bytes.length }).end(bytes)
  })
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  await once(server.listen(0, '127.0.0.1'), 'listening')
  return { origin: `https://127.0.0.1:${server.address().port}`, cert }
}

test('平台升级 CLI 从冻结安装介质选取三个组件，核对离线和在线同一 ZIP', async t => {
  const { programRoot, dataRoot, cli, command, target, record } = cliWorkspace(t)
  const { root, keys, trustedKey } = fixture(t, target)
  const { release, program, home, manifest, plugin } = offlineRelease(root, programRoot, target)
  const signingKey = join(root, 'release.key'), out = join(root, 'update.zip'), expanded = join(root, 'expanded')
  writeFileSync(signingKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  const pack = (path = out) => cli('pack-platform-update', '--release-root', release, '--signing-key', signingKey, '--out', path)
  const check = bundle => cli('verify-platform-update', '--bundle', bundle, '--trusted-key', trustedKey)
  const packed = pack()
  assert.equal(packed.status, 0, packed.stderr)
  assert.equal(JSON.parse(packed.stdout).sha256, sha256File(out))
  assert.notEqual(pack().status, 0)
  assert.equal(JSON.parse(packed.stdout).sha256, sha256File(out))
  zipExtract(out, expanded)
  const verified = check(out)
  assert.equal(verified.status, 0, verified.stderr)
  assert.equal(JSON.parse(verified.stdout).components.program.commit, manifest.package.commit)
  const endpoint = await serveFixture(t, root, out)
  const online = route => promisify(execFile)(process.execPath,
    command('verify-platform-update', '--bundle-url', endpoint.origin + route, '--trusted-key', trustedKey),
    { env: { ...process.env, NODE_EXTRA_CA_CERTS: endpoint.cert } })
  assert.deepEqual(JSON.parse((await online('/redirect')).stdout), JSON.parse(verified.stdout))
  await assert.rejects(() => online('/downgrade'), /须使用无内嵌身份信息的 HTTPS/)
  assert.ok(tarList(join(expanded, 'program.tar')).includes('./program.bundle'))
  assert.ok(tarList(join(expanded, 'platform-plugins.tar')).includes('./' + plugin))
  assert.ok(!tarList(join(expanded, 'program.tar')).includes('./checkout/' + plugin))
  const seed = tarList(join(expanded, 'manager-home.tar')).filter(entry => !entry.endsWith('/') && entry !== './files.json').sort()
  assert.deepEqual(seed, ['./profiles/harness-platform/package.json', './skills/demo/SKILL.md'])
  for (const repo of [program, home]) assert.equal(run('git', ['-C', repo, 'status', '--porcelain']), '')

  await t.test('只有随包 Git 时核对现场漂移并完成签名切换和原址恢复', t => {
    const location = updateLocation({ programRoot, dataRoot }, '00000000-0000-4000-8000-000000000002')
    mkdirSync(location.directory, { recursive: true })
    const installPath = '.hep/state/installation.json'
    const files = collectEntries(join(programRoot, 'packages')).map(file => ({
      ...file, path: join(bundlePaths.program, 'packages', file.path),
    }))
    const before = JSON.stringify({ ...record, package: { ...record.package, arch: target.arch }, files })
    write(programRoot, installPath, before)
    const stage = allocateCommandScratch(location.root, programRoot)
    const publish = allocateCommandScratch(location.root, programRoot)
    t.after(() => { publish.close(); stage.close() })
    withBundledGitOnly(programRoot, git => {
      const verified = cli('verify-platform-update', '--bundle-root', expanded, '--trusted-key', trustedKey)
      assert.equal(verified.status, 0, verified.stderr)
      const report = JSON.parse(verified.stdout)
      const payload = stagePlatformUpdate(expanded, report, stage.path, programRoot, dataRoot, location.home)
      const after = manifest.package.commit
      const transaction = preparePlatformSwitch(location, stage.path, payload, target.programCommit, after, 1)
      const localGit = (...args) => run(git, ['-C', programRoot, ...args]).trim()
      const head = () => localGit('rev-parse', 'HEAD')
      const switchFiles = direction => switchPlatformFiles(location, publish.path, stage.path, transaction, direction)
      const readReceipt = () => readFileSync(join(programRoot, installPath), 'utf8')
      const edited = transaction.changes.find(item => item.scope === 'program'
        && item.before?.type === 'file' && item.after?.type === 'file' && item.before.sha256 !== item.after.sha256)
      assert.ok(edited)
      const programFile = join(programRoot, edited.path)
      const oldContents = readFileSync(programFile)
      verifyPlatformSwitch(location, transaction)

      localGit('branch', 'parallel-maintenance')
      localGit('symbolic-ref', 'HEAD', 'refs/heads/parallel-maintenance')
      assert.throws(() => switchFiles('after'), /Git 分支或提交已发生外部变化/)
      assert.equal(localGit('symbolic-ref', 'HEAD'), 'refs/heads/parallel-maintenance')
      assert.equal(readReceipt(), before)
      assert.deepEqual(readFileSync(programFile), oldContents)
      localGit('symbolic-ref', 'HEAD', transaction.ref)

      writeFileSync(programFile, '另一次维护留下的暂存修改')
      localGit('add', '--', edited.path)
      writeFileSync(programFile, oldContents)
      const staged = localGit('rev-parse', ':' + edited.path)
      assert.throws(() => switchFiles('after'), /Git 索引已发生外部变化/)
      assert.equal(localGit('rev-parse', ':' + edited.path), staged)
      assert.equal(readReceipt(), before)
      assert.deepEqual(readFileSync(programFile), oldContents)
      localGit('reset', '-q', 'HEAD', '--', edited.path)

      const otherReceipt = JSON.stringify({ ...JSON.parse(before), operatorNote: '另一次现场写入' })
      write(programRoot, installPath, otherReceipt)
      assert.throws(() => switchFiles('after'), /不能覆盖事务外的现场文件.*installation\.json/)
      assert.equal(readReceipt(), otherReceipt)
      assert.deepEqual(readFileSync(programFile), oldContents)
      write(programRoot, installPath, before)

      const candidateReceipt = join(stage.path, 'installation.json')
      renameSync(candidateReceipt, candidateReceipt + '.saved')
      assert.throws(() => switchFiles('after'), /原件缺失或路径不符.*installation\.json/)
      assert.equal(readReceipt(), before)
      assert.deepEqual(readFileSync(programFile), oldContents)
      renameSync(candidateReceipt + '.saved', candidateReceipt)

      switchFiles('after')
      assert.equal(head(), after)
      const activeReceipt = readReceipt()
      const newContents = readFileSync(programFile)
      assert.equal(JSON.parse(activeReceipt).package.commit, after)
      assert.notDeepEqual(newContents, oldContents)

      localGit('symbolic-ref', 'HEAD', 'refs/heads/parallel-maintenance')
      assert.throws(() => switchFiles('before'), /Git 分支或提交已发生外部变化/)
      assert.equal(readReceipt(), activeReceipt)
      assert.deepEqual(readFileSync(programFile), newContents)
      localGit('symbolic-ref', 'HEAD', transaction.ref)
      writeFileSync(programFile, oldContents)
      chmodSync(programFile, edited.before.mode)
      switchFiles('before')
      verifyPlatformSwitch(location, transaction)
      assert.equal(head(), target.programCommit)
      assert.equal(readReceipt(), before)
    })
  })

  write(expanded, 'manager-home.tar', '发生变化')
  const tampered = join(root, 'modified.zip')
  zipCreate(expanded, tampered)
  assert.match(check(tampered).stderr, /长度或摘要不符/)
  write(expanded, 'data.tar', '清单外文件')
  zipCreate(expanded, tampered)
  assert.match(check(tampered).stderr, /ZIP 条目与交付合同不符/)

  const rejected = join(root, 'rejected.zip')
  copyFileSync(join(root, 'source/fixture.txt'), join(release, bundlePaths.managerHome, 'skills/demo/SKILL.md'))
  assert.match(pack(rejected).stderr, /摘要不符/)
  assert.equal(existsSync(rejected), false)
})
