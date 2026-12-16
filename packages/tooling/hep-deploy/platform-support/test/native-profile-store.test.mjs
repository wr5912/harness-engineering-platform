import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { preparedNativePnpm } from '../../build/build-env.mts'
import { runtimeModule } from '../../../../host/hep-context/contracts/dsh-runtime.ts'

const program = fileURLToPath(new URL('../../../../../', import.meta.url))
const platform = join(program, 'packages/tooling/hep-deploy/platform-support')
const { HEP_DSH: dsh, HEP_PNPM: legacy } = process.env
const pnpm = process.platform === 'linux' && dsh && legacy && preparedNativePnpm(program)

async function isolatedStoreTool(home) {
  const root = join(home, 'isolated program')
  for (const file of [
    'packages/tooling/hep-deploy/profile/native-store.mts', 'packages/tooling/hep-deploy/profile/native-store-system.mts',
    'packages/tooling/hep-deploy/profile/program-links.mts',
    'packages/tooling/hep-deploy/profile/native-package-links.mts', 'packages/host/hep-context/contracts/redaction.ts',
    'packages/host/hep-context/contracts/plugin-catalog.ts',
    'packages/tooling/hep-deploy/bundle-layout.mts',
    'packages/host/hep-context/contracts/dsh-runtime.ts',
  ]) {
    const target = join(root, file)
    await mkdir(dirname(target), { recursive: true })
    await copyFile(join(program, file), target)
  }
  const plugin = join(root, 'packages/tooling/hep-deploy/platform-support/plugin')
  await writeFile(join(plugin, 'catalog.json'), '{"nodes":[],"packages":{}}')
  await mkdir(join(plugin, 'node_modules'))
  await symlink(join(platform, 'plugin/node_modules/js-yaml'), join(plugin, 'node_modules/js-yaml'), 'dir')
  return { entry: join(root, 'packages/tooling/hep-deploy/profile/native-store.mts'), plugin }
}

test('原生 Profile 迁移复用 DSH 锁与原生插件安装串行，失败或中断时保留原树', { timeout: 120_000 }, async t => {
  if (!pnpm || !/^10\./.test(spawnSync(legacy, ['--version'], { encoding: 'utf8' }).stdout ?? '')) {
    t.skip('需要真实 DSH、旧版 pnpm 10 和锁定 pnpm 11 的本地运行资源')
    return
  }
  const home = await mkdtemp(join(tmpdir(), 'hep-native-profile-store-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const tool = await isolatedStoreTool(home)
  const profiles = join(home, 'profiles')
  const profile = join(profiles, 'harness-platform')
  const modules = join(profile, 'node_modules')
  const metadata = join(modules, '.modules.yaml')
  const sourceLock = join(profile, 'pnpm-lock.yaml')
  const manifest = join(profile, 'package.json')
  const manifestLock = join(profile, 'package.json.lock')
  const workspace = join(profile, 'pnpm-workspace.yaml')
  const stagingPrefix = '.harness-platform-hep-pnpm11-'
  const environment = { ...process.env, DSH_HOME: home, HEP_PNPM: pnpm,
    PATH: [join(platform, 'bin'), process.env.PATH].join(delimiter), npm_config_manage_package_manager_versions: 'false' }
  await mkdir(profile, { recursive: true })

  const run = (exe, args, cwd = profile, env = environment) => {
    const result = spawnSync(exe, args, { cwd, encoding: 'utf8', env, timeout: 15_000 })
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}\n${result.error ?? ''}`)
    return result.stdout
  }
  const pack = async (name, options = {}) => {
    const source = join(home, name)
    await mkdir(source)
    await writeFile(join(source, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...options }))
    await writeFile(join(source, 'cli.js'), '#!/usr/bin/env node\nconsole.log("fixture-ready")\n')
    run(pnpm, ['pack', '--pack-destination', profiles], source)
    return `file:../${name}-1.0.0.tgz`
  }
  const start = (executable, args, cwd = home) => {
    const child = spawn(executable, args, { cwd, env: environment })
    let log = ''
    child.stdout.on('data', chunk => { log += chunk })
    child.stderr.on('data', chunk => { log += chunk })
    return new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal, log }))
    })
  }
  const startMigration = (executable = pnpm, target = profile) => start(process.execPath, [
    tool.entry, dsh, target, executable, '--offline',
  ])

  const packageName = 'hep-profile-store-fixture'
  const packageSource = await pack(packageName, { bin: { 'hep-store-fixture': 'cli.js' },
    scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'build-result\', \'allowlisted\')"' } })
  await writeFile(manifest, JSON.stringify({ name: 'hep-profile-migration-fixture', private: true,
    dependencies: { [packageName]: packageSource } }))
  const config = `packages:\n  - .\nnodeLinker: hoisted\nstoreDir: ${join(home, 'store')}\n`
  await writeFile(workspace, config)
  run(legacy, ['install', '--offline', '--ignore-scripts'], profile, { ...environment, HEP_PNPM: legacy })
  const oldMetadata = await readFile(metadata, 'utf8')
  const oldInode = (await stat(modules)).ino
  const oldManifest = await readFile(manifest, 'utf8')
  const oldLock = await readFile(sourceLock, 'utf8')
  const bundle = join(modules, '@harness-engineering-platform', 'harness-platform')
  await mkdir(join(bundle, '..'), { recursive: true })
  await symlink(tool.plugin, bundle, 'dir')
  const verifyPriorTree = async () => {
    assert.equal((await stat(modules)).ino, oldInode)
    assert.equal(await readFile(metadata, 'utf8'), oldMetadata)
    assert.equal(await readFile(manifest, 'utf8'), oldManifest)
    assert.equal(await readFile(sourceLock, 'utf8'), oldLock)
    assert.match(run(join(modules, '.bin', 'hep-store-fixture'), []), /fixture-ready/)
  }
  await verifyPriorTree()
  assert.match(oldMetadata, /["']?storeDir["']?: .*\/v10\b/)

  const blocked = await startMigration()
  assert.equal(blocked.code, 78, blocked.log)
  assert.match(blocked.log, /ERR_PNPM_IGNORED_BUILDS/)
  await verifyPriorTree()
  await assert.rejects(access(manifestLock), { code: 'ENOENT' })
  assert.ok(!(await readdir(profiles)).some(name => name.startsWith(stagingPrefix)))

  const exactApproval = config + `allowBuilds:\n  ${JSON.stringify(`${packageName}@${packageSource}`)}: true\n`
  await writeFile(workspace, exactApproval)
  const interrupter = join(home, 'interrupt-pnpm')
  await writeFile(interrupter, '#!/bin/sh\nkill -KILL "$PPID"\n', { mode: 0o700 })
  const interrupted = await startMigration(interrupter)
  assert.equal(interrupted.signal, 'SIGKILL', interrupted.log)
  await verifyPriorTree()
  assert.match(await readFile(manifestLock, 'utf8'), /^\d+\n$/)
  assert.ok((await readdir(profiles)).some(name => name.startsWith(stagingPrefix)))
  const unowned = join(profiles, `${stagingPrefix}unowned`)
  await mkdir(unowned)

  const operation = join(profile, '.plugin-manager', 'run.json')
  await mkdir(join(operation, '..'), { recursive: true })
  await writeFile(operation, JSON.stringify({ pid: process.pid, grouped: false }))
  const active = await startMigration()
  assert.equal(active.code, 78, active.log)
  assert.match(active.log, /原生插件包管理操作仍在运行/)
  await verifyPriorTree()
  await rm(operation)

  const { withFileLock } = await runtimeModule('@deepseek-ai/dsh-atomic-write', dsh)
  let contenders
  await withFileLock(manifest, async () => {
    contenders = [startMigration(), startMigration()]
    await delay(250)
    await verifyPriorTree()
    assert.equal(await readFile(manifestLock, 'utf8'), `${process.pid}\n`)
  })
  const migrations = await Promise.all(contenders)
  assert.deepEqual(migrations.map(result => result.code), [0, 0], JSON.stringify(migrations))
  assert.equal(migrations.filter(result => result.log.includes('已从 v10 迁移到 v11')).length, 1)
  await assert.rejects(access(manifestLock), { code: 'ENOENT' })
  assert.deepEqual((await readdir(profiles)).filter(name => name.startsWith(stagingPrefix)), [`${stagingPrefix}unowned`])
  assert.notEqual((await stat(modules)).ino, oldInode)
  assert.match(JSON.parse(await readFile(metadata, 'utf8')).storeDir, /\/v11$/)
  assert.equal(await readFile(join(modules, packageName, 'build-result'), 'utf8'), 'allowlisted')
  assert.equal(await readFile(manifest, 'utf8'), oldManifest)
  assert.equal(await readFile(sourceLock, 'utf8'), oldLock)
  assert.equal(await readFile(workspace, 'utf8'), exactApproval)
  assert.match(run(join(modules, '.bin', 'hep-store-fixture'), []), /fixture-ready/)

  const added = 'hep-profile-store-added-fixture'
  const addition = await pack(added)
  const competingProfile = join(profiles, 'contention')
  const competingManifest = join(competingProfile, 'package.json')
  await mkdir(competingProfile)
  await writeFile(competingManifest, oldManifest)
  await writeFile(join(competingProfile, 'pnpm-workspace.yaml'), config)
  run(legacy, ['install', '--offline', '--ignore-scripts'], competingProfile, { ...environment, HEP_PNPM: legacy })
  await writeFile(join(competingProfile, 'pnpm-workspace.yaml'), exactApproval)
  const migrationPnpm = join(home, 'pause-pnpm.mjs')
  const ready = join(home, 'migration-has-lock')
  const resume = join(home, 'resume-migration')
  await writeFile(migrationPnpm, `#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
writeFileSync(${JSON.stringify(ready)}, String(process.ppid))
for (let i = 0; !existsSync(${JSON.stringify(resume)}) && i < 600; i++) await setTimeout(25)
process.execve(${JSON.stringify(pnpm)}, [${JSON.stringify(pnpm)}, ...process.argv.slice(2)], process.env)
`, { mode: 0o700 })
  const migration = startMigration(migrationPnpm, competingProfile)
  let nativeResult
  try {
    for (let i = 0; i < 200; i++) {
      if (await access(ready).then(() => true, () => false)) break
      await delay(25)
    }
    const migrationPid = await readFile(ready, 'utf8')
    let nativeSettled = false
    nativeResult = start(dsh, ['plugin', '--profile', 'contention', 'add', addition, '--offline'], competingProfile)
    void nativeResult.then(() => { nativeSettled = true })
    await delay(500)
    assert.equal(nativeSettled, false)
    assert.equal(await readFile(`${competingManifest}.lock`, 'utf8'), `${migrationPid}\n`)
    assert.equal(await readFile(competingManifest, 'utf8'), oldManifest)
  } finally {
    await writeFile(resume, '')
  }
  const realContention = await Promise.all([migration, nativeResult])
  assert.deepEqual(realContention.map(result => result.code), [0, 0], JSON.stringify(realContention))
  const competingModules = join(competingProfile, 'node_modules')
  assert.match(JSON.parse(await readFile(join(competingModules, '.modules.yaml'), 'utf8')).storeDir, /\/v11$/)
  assert.equal(JSON.parse(await readFile(join(competingModules, added, 'package.json'), 'utf8')).version, '1.0.0')
  assert.equal(JSON.parse(await readFile(competingManifest, 'utf8')).dependencies[added],
    `file:${join(competingProfile, addition.slice('file:'.length))}`)
  await assert.rejects(access(`${competingManifest}.lock`), { code: 'ENOENT' })

  for (const scheme of ['file', 'link']) {
    const local = join(profiles, `local-${scheme}`)
    const localName = `hep-profile-local-${scheme}`
    await mkdir(local)
    let spec
    if (scheme === 'file') {
      await pack(localName)
      const archive = `${localName}-1.0.0.tgz`
      await copyFile(join(profiles, archive), join(local, archive))
      spec = `file:./${archive}`
    } else {
      await mkdir(join(local, 'plugin'))
      await writeFile(join(local, 'plugin/package.json'), JSON.stringify({ name: localName, version: '1.0.0' }))
      spec = 'link:./plugin'
    }
    const packageInfo = join(local, 'node_modules', localName, 'package.json')
    await writeFile(join(local, 'package.json'), JSON.stringify({ private: true, dependencies: { [localName]: spec } }))
    await writeFile(join(local, 'pnpm-workspace.yaml'), config)
    run(legacy, ['install', '--offline', '--ignore-scripts'], local, { ...environment, HEP_PNPM: legacy })
    const before = await readFile(packageInfo, 'utf8')
    const oldTree = (await stat(join(local, 'node_modules'))).ino
    const refused = await startMigration(pnpm, local)
    assert.equal(refused.code, 78, refused.log)
    assert.equal((await stat(join(local, 'node_modules'))).ino, oldTree)
    assert.equal(await readFile(packageInfo, 'utf8'), before)
  }
})

test('Profile 迁移拒绝不可搬移的暂存链接与并发替换的源目录', async t => {
  if (process.platform !== 'linux' || !dsh) return t.skip('需要锁定的 Linux DSH Runtime')
  const home = await mkdtemp(join(tmpdir(), 'hep-native-profile-store-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const tool = await isolatedStoreTool(home)
  const installer = join(home, 'pnpm-staging.mjs')
  await writeFile(installer, `#!${process.execPath}
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const active = join(process.env.TEST_PROFILE, 'node_modules')
mkdirSync('node_modules')
writeFileSync('node_modules/.modules.yaml', JSON.stringify({
  storeDir: ${JSON.stringify(join(home, 'v11'))}, packageManager: 'pnpm@11.28.5', virtualStoreDir: '.pnpm',
}))
if (process.env.TEST_CASE === 'link') {
  symlinkSync(join(process.cwd(), 'staged-dependency'), 'node_modules/invalid-link')
} else {
  renameSync(active, active + '.old')
  mkdirSync(active)
  writeFileSync(join(active, 'sentinel'), '并发替换目录')
}
`, { mode: 0o700 })
  for (const { name, error, activeRemains } of [
    { name: 'link', error: /不可搬移的本地链接/, activeRemains: true },
    { name: 'replace', error: /node_modules 发生变化/, activeRemains: false },
  ]) {
    const profile = join(home, name)
    const modules = join(profile, 'node_modules')
    await mkdir(modules, { recursive: true })
    await writeFile(join(profile, 'package.json'), '{"private":true}')
    await writeFile(join(profile, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
    await writeFile(join(modules, '.modules.yaml'), 'storeDir: /legacy/v10\n')
    const original = (await stat(modules)).ino
    const result = spawnSync(process.execPath, [tool.entry, dsh, profile, installer, '--offline'], {
      env: { ...process.env, TEST_PROFILE: profile, TEST_CASE: name }, encoding: 'utf8', timeout: 15_000,
    })
    assert.equal(result.status, 78, result.stderr)
    assert.match(result.stderr, error)
    const previous = activeRemains ? modules : modules + '.old'
    assert.equal((await stat(previous)).ino, original)
    assert.equal(await readFile(join(previous, '.modules.yaml'), 'utf8'), 'storeDir: /legacy/v10\n')
    if (!activeRemains) assert.equal(await readFile(join(modules, 'sentinel'), 'utf8'), '并发替换目录')
    await assert.rejects(access(join(profile, 'package.json.lock')), { code: 'ENOENT' })
    assert.ok(!(await readdir(home)).some(name => name.includes('-hep-pnpm11-')))
  }
})
