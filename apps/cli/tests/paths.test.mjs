import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { defaultAssetRoot, paths, workspaceLocator } from '../../../packages/host/hep-context/contracts/paths.ts'
import { installPathsCliFixture } from './fixtures/paths.mts'

test('H01 公开路径合同和冷启动 CLI 从标定源码位置解析程序根', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-cold-paths-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = fileURLToPath(new URL('../../../', import.meta.url))
  const relativePackage = 'packages/host/hep-context', home = join(root, 'user home')
  const environment = { HOME: home }
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
    console.log(defaultProgramRoot())
  `], { cwd: join(source, relativePackage), env: environment, encoding: 'utf8' })
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(probe.stdout.trim(), source.replace(/\/$/, ''))

  const frozen = join(root, 'frozen program')
  for (const file of ['apps/cli/hep.mts', 'apps/cli/retired-instance.mts', relativePackage + '/package.json']) {
    const target = join(frozen, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, file), target)
  }
  installPathsCliFixture(frozen)
  const cli = spawnSync(process.execPath, [join(frozen, 'apps/cli/hep.mts'), 'paths', '--json'],
    { cwd: root, env: environment, encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  const value = JSON.parse(cli.stdout)
  assert.equal(value.root, frozen)
  assert.equal(value.programLocal, join(frozen, '.hep/state'))
  assert.equal(value.dataRoot, join(home, 'harness-engineering-platform-data'))
})

test('程序与数据根按 HEP 根变量独立派生，统一命令输出相同路径', () => {
  const environment = { HOME: '/fixture home', HEP_ROOT: '~/program', HEP_DATA_ROOT: '~/data',
    HARNESS_PROGRAM_ROOT: '/other-program', HARNESS_ASSET_ROOT: '/other-data' }
  const result = paths(environment)
  assert.equal(result.root, '/fixture home/program')
  assert.equal(result.dataRoot, '/fixture home/data')
  assert.equal(result.instances, '/fixture home/data/.hep/state/instances')
  assert.equal(result.artifacts, '/fixture home/data/.hep/state/artifacts')
  const entry = fileURLToPath(new URL('../hep.mts', import.meta.url))
  const direct = fileURLToPath(new URL('../paths.mts', import.meta.url))
  const invoke = args => spawnSync(process.execPath, args, {
      cwd: tmpdir(), env: { ...process.env, ...environment, HEP_NODE: process.execPath }, encoding: 'utf8',
    })
  for (const args of [[], ['--json'], ['--program-only', '--json'], ['--program-local']]) {
    const command = invoke([entry, 'paths', ...args])
    const cold = invoke([direct, ...args])
    assert.equal(command.status, 0, command.stderr)
    assert.equal(cold.status, 0, cold.stderr)
    assert.equal(command.stdout, cold.stdout)
    if (args.length === 0 || args[0] === '--json') assert.equal(JSON.parse(command.stdout).dataRoot, result.dataRoot)
    else if (args[0] === '--program-local') assert.equal(command.stdout.trim(), result.programLocal)
    else assert.deepEqual(JSON.parse(command.stdout), { programLocal: result.programLocal })
  }
  const invalid = invoke([entry, 'paths', '--unknown'])
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /使用 hep paths --json/)
})

test('兼容旧工作区时通过同一 XDG 定位文件发现数据根，拒绝相对位置', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-paths-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const environment = { HOME: join(root, 'user'), XDG_CONFIG_HOME: join(root, 'xdg') }
  const locator = workspaceLocator(environment)
  mkdirSync(dirname(locator), { recursive: true })
  writeFileSync(locator, JSON.stringify({ assetRoot: '/site/data with spaces' }))
  assert.equal(defaultAssetRoot(environment), '/site/data with spaces')
  writeFileSync(locator, '{"assetRoot":"./data"}')
  assert.throws(() => defaultAssetRoot(environment), /绝对 assetRoot/)
})

test('冷启动从选定程序根执行声明的路径入口，历史根保留自身入口', t => {
  const program = mkdtempSync(join(tmpdir(), 'selected paths root '))
  t.after(() => rmSync(program, { recursive: true, force: true }))
  const app = join(program, 'apps/cli'), old = join(program, 'packages/tooling/hep-deploy/platform-support')
  mkdirSync(app, { recursive: true })
  mkdirSync(old)
  writeFileSync(join(app, 'paths.mts'), 'console.log("current paths")\n')
  writeFileSync(join(old, 'paths-cli.mts'), `
    import assert from 'node:assert/strict'
    import { dirname } from 'node:path'
    assert.equal(process.argv[2], '--program-local')
    assert.equal(process.env.HEP_ROOT, dirname(import.meta.dirname))
    console.log('historical paths')
  `)
  const manifest = join(app, 'package.json')
  writeFileSync(manifest, JSON.stringify({ exports: { './paths': './paths.mts' } }))
  const runtime = fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/runtime-env.sh', import.meta.url))
  const resolveProgram = () => spawnSync('bash', ['-c', 'source "$1" --node-only || exit $?; printf "%s" "$HEP_PROGRAM_LOCAL"',
    'paths-test', runtime], {
    env: { HOME: program, HARNESS_PROGRAM_ROOT: program, HEP_NODE: process.execPath, PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
  })
  const current = resolveProgram()
  assert.equal(current.status, 0, current.stderr)
  assert.equal(current.stdout, 'current paths')
  writeFileSync(manifest, JSON.stringify({ exports: {} }))
  const unregistered = resolveProgram()
  assert.equal(unregistered.status, 2, unregistered.stderr)
  assert.match(unregistered.stderr, /路径 CLI 入口缺少声明/)
  writeFileSync(manifest, JSON.stringify({ exports: { './paths': './paths.mts' } }))
  unlinkSync(join(app, 'paths.mts'))
  const missing = resolveProgram()
  assert.equal(missing.status, 2, missing.stderr)
  assert.match(missing.stderr, /路径 CLI 入口缺失/)
  const otherProgram = mkdtempSync(join(tmpdir(), 'other paths root '))
  t.after(() => rmSync(otherProgram, { recursive: true, force: true }))
  const otherEntry = join(otherProgram, 'paths.mts')
  writeFileSync(otherEntry, 'console.log("other program paths")\n')
  symlinkSync(otherEntry, join(app, 'paths.mts'))
  const linkedEntry = resolveProgram()
  assert.equal(linkedEntry.status, 2, linkedEntry.stderr)
  assert.match(linkedEntry.stderr, /文件超出选定程序根/)
  unlinkSync(join(app, 'paths.mts'))
  const otherManifest = join(otherProgram, 'package.json')
  copyFileSync(manifest, otherManifest)
  unlinkSync(manifest)
  symlinkSync(otherManifest, manifest)
  const linkedManifest = resolveProgram()
  assert.equal(linkedManifest.status, 2, linkedManifest.stderr)
  assert.match(linkedManifest.stderr, /文件超出选定程序根/)
  unlinkSync(manifest)
  writeFileSync(manifest, JSON.stringify({ exports: { './paths': '../other.mts' } }))
  const invalid = resolveProgram()
  assert.equal(invalid.status, 2, invalid.stderr)
  assert.match(invalid.stderr, /路径 CLI 入口声明无效/)
  unlinkSync(manifest)
  const historical = resolveProgram()
  assert.equal(historical.status, 0, historical.stderr)
  assert.equal(historical.stdout, 'historical paths')
})
