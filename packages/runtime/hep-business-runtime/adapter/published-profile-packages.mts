import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { pluginArchiveName, pluginRuntimePins, verifyPluginObject, type PluginReleasePackage } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { execute } from './instance-execution.mts'
import sourceLock from './source.lock.json' with { type: 'json' }
import { fileSnapshot } from './tree-digest.mjs'

const guest = { install: '/hep-plugin-install', archives: '/hep-plugin-archives' }
const imageModules = '/opt/dsh-standalone/dependencies/node_modules'
const pnpmMetadata = new Set(['.modules.yaml', '.pnpm', '.pnpm-workspace-state-v1.json'])
const imageIdPattern = /^sha256:[a-f0-9]{64}$/u

type Packages = {
  packages: readonly PluginReleasePackage[]
  roots: readonly string[]
  imageId: string
  hostRuntimeModules?: string
}

function copyArchives(source: string, packages: Packages['packages'], directory: string) {
  mkdirSync(directory)
  for (const item of packages) {
    const name = pluginArchiveName(item.sha256)
    const archive = join(source, name), copy = join(directory, name)
    verifyPluginObject(archive, item)
    copyFileSync(archive, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    verifyPluginObject(copy, item)
  }
}

export function pluginProfileBind(source: string, target: string, readonly: boolean) {
  const sourceField = `source=${source}`
  return ['--mount', ['type=bind', `"${sourceField.replaceAll('"', '""')}"`, `target=${target}`, ...(readonly ? ['readonly'] : [])].join(',')]
}

/** 宿主 Profile 读取同一镜像的依赖，原有编译缓存有独立生命周期。 */
export function copyStandardRuntimeModules(imageId: string, destination: string) {
  assert.match(imageId, imageIdPattern, '宿主依赖副本需要完整的标准 Runtime Image ID')
  const copy = "require('node:fs').cpSync(process.argv[1], '/hep-standard-node/node_modules', { recursive: true, verbatimSymlinks: true })"
  execute('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    ...pluginProfileBind(destination, '/hep-standard-node', false), '--entrypoint', 'node', imageId, '-e', copy, imageModules],
  { env: composeProcessEnvironment(), stage: '提取宿主 Profile 的标准 Runtime Node 依赖', timeout: 120_000 })
}

const installWithRuntime = `
const { readFileSync } = require('node:fs');
const { join, dirname } = require('node:path');
const { spawnSync } = require('node:child_process');
const [modules, expected, ...args] = process.argv.slice(1);
const locked = JSON.parse(readFileSync(join(dirname(modules), 'package.json'), 'utf8')).dependencies ?? {};
for (const [name, version] of Object.entries(JSON.parse(expected))) {
  if (locked[name] !== version) throw new Error('标准 Runtime 未锁定发布插件要求的版本：' + name + '@' + version);
  const actual = JSON.parse(readFileSync(join(modules, name, 'package.json'), 'utf8'));
  if (actual.name !== name || actual.version !== version) throw new Error('标准 Runtime 的已安装版本与发布插件锁不符：' + name);
}
const result = spawnSync('corepack', args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`

function installOffline({ packages, imageId }: Packages, shared: Record<string, string>, work: string, archives: string,
  name: string, env: NodeJS.ProcessEnv) {
  assert.match(imageId, imageIdPattern, '发布插件须使用完整的标准 Runtime Image ID')
  const install = join(work, 'install')
  mkdirSync(join(install, '.tmp'), { recursive: true })
  const pins = Object.fromEntries([
    ...packages.map(item => [item.name, `file:${guest.archives}/${pluginArchiveName(item.sha256)}`]),
    ...Object.keys(shared).map(name => [name, `link:${join(imageModules, name)}`]),
  ])
  writeFileSync(join(install, 'package.json'), JSON.stringify({ name: 'hep-release-profile', private: true,
    packageManager: sourceLock.package_manager, dependencies: pins }) + '\n')
  writeFileSync(join(install, 'pnpm-workspace.yaml'), JSON.stringify({ nodeLinker: 'hoisted', packageImportMethod: 'copy', autoInstallPeers: false,
    binLinks: false, overrides: pins }) + '\n')
  const installCommand = Object.keys(shared).length
    ? ['--entrypoint', 'node', imageId, '-e', installWithRuntime, imageModules, JSON.stringify(shared)]
    : ['--entrypoint', 'corepack', imageId]
  execute('docker', ['run', '--rm', '--name', name, '--pull', 'never', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    '--env', 'COREPACK_ENABLE_NETWORK=0', '--env', `HOME=${guest.install}`, '--env', `TMPDIR=${guest.install}/.tmp`,
    '--env', `XDG_CACHE_HOME=${guest.install}/.cache`, ...pluginProfileBind(install, guest.install, false), ...pluginProfileBind(archives, guest.archives, true),
    '--workdir', guest.install, ...installCommand, 'pnpm', 'install', '--offline', '--ignore-scripts',
    '--store-dir', `${guest.install}/store`], { env, stage: '离线安装发布插件 Profile', timeout: 120_000 })
  return join(install, 'node_modules')
}

function installerRemoved(name: string, env: NodeJS.ProcessEnv) {
  const options = { env, unchecked: true, timeout: 10_000 }
  if (execute('docker', ['rm', '-f', name], options).code === 0) return true
  const listed = execute('docker', ['ps', '-aq', '--filter', `name=^/${name}$`], options)
  return listed.code === 0 && listed.stdout.trim() === ''
}

export function publishedPackageSnapshot(modules: string, { packages, roots }: Omit<Packages, 'imageId'>) {
  const selected = new Set(roots)
  return packages.map(item => {
    const directory = assertCandidatePath(modules, item.name, true)
    const manifest = JSON.parse(readFileSync(assertCandidatePath(directory, 'package.json'), 'utf8'))
    assert.ok(manifest.name === item.name && manifest.version === item.version, `发布插件的安装身份不符：${item.name}`)
    if (selected.has(item.name)) {
      const patch = manifest.dsh?.bundle?.patch
      assert.ok(typeof patch === 'string' && patch, `Profile 选装项缺少原生 DSH Bundle：${item.name}`)
      assertCandidatePath(directory, patch.replace(/^\.\//u, ''))
    }
    return { name: item.name, version: item.version, sha256: item.sha256, tree: fileSnapshot(directory).tree_sha256 }
  })
}

export function profileModuleNames(modules: string, skip = new Set<string>()) {
  return readdirSync(modules).filter(name => !skip.has(name)).flatMap(name => name.startsWith('@')
    ? readdirSync(assertCandidatePath(modules, name, true)).map(leaf => `${name}/${leaf}`) : [name]).sort()
}

export function verifyPublishedProfileModules(modules: string, packages: Packages['packages'],
  nativeLinks: Record<string, string> = {}, runtimeModules = imageModules) {
  const shared = Object.keys(pluginRuntimePins(packages))
  const expected = [...packages.map(item => item.name), ...Object.keys(nativeLinks), ...shared].sort()
  assert.equal(new Set(expected).size, expected.length, '发布插件、原生 Bundle 和标准 Runtime 依赖名称冲突')
  assert.deepEqual(profileModuleNames(modules), expected, '发布插件 Profile 出现未登记的包')
  for (const [name, target] of Object.entries(nativeLinks)) assert.equal(readlinkSync(join(modules, name)), target)
  for (const name of shared) {
    const link = join(modules, name)
    const target = join(runtimeModules, name), actual = readlinkSync(link)
    assert.ok(actual === target || runtimeModules !== imageModules && actual === relative(dirname(link), target),
      `发布插件的标准 Runtime 依赖链接变化：${name}`)
  }
}

function linkInstalledRuntimePackages(source: string, target: string, shared: Record<string, string>, host?: string) {
  for (const [name, version] of Object.entries(shared)) {
    const installedLink = readlinkSync(join(source, name))
    const packageDirectory = join(imageModules, name)
    assert.equal(resolve(guest.install, 'node_modules', dirname(name), installedLink), packageDirectory,
      `离线安装未使用标准 Runtime 依赖：${name}`)
    const link = host ? join(host, name) : packageDirectory
    if (host) {
      const manifest = JSON.parse(readFileSync(assertCandidatePath(host, `${name}/package.json`), 'utf8'))
      assert.ok(manifest.name === name && manifest.version === version, `宿主标准 Runtime 的依赖版本与发布锁不符：${name}`)
    }
    mkdirSync(dirname(join(target, name)), { recursive: true })
    symlinkSync(link, join(target, name), 'dir')
  }
}

export function installPublishedProfilePackages(plan: Packages, archiveSource: string, work: string, destination: string,
  environment?: NodeJS.ProcessEnv) {
  const archives = join(work, 'archives'), modules = join(destination, 'node_modules')
  const container = `hep-plugin-install-${randomUUID()}`, env = composeProcessEnvironment(environment)
  const shared = pluginRuntimePins(plan.packages)
  let installerMayHoldMounts = false
  try {
    copyArchives(archiveSource, plan.packages, archives)
    installerMayHoldMounts = true
    const installed = installOffline(plan, shared, work, archives, container, env)
    installerMayHoldMounts = false
    assert.deepEqual(profileModuleNames(installed, pnpmMetadata), [...plan.packages.map(item => item.name), ...Object.keys(shared)].sort(),
      '离线安装产生了未声明的插件依赖')
    const receipts = publishedPackageSnapshot(installed, plan)
    mkdirSync(modules, { recursive: true })
    for (const { name } of plan.packages) {
      mkdirSync(dirname(join(modules, name)), { recursive: true })
      renameSync(join(installed, name), join(modules, name))
    }
    linkInstalledRuntimePackages(installed, modules, shared, plan.hostRuntimeModules)
    verifyPublishedProfileModules(modules, plan.packages, {}, plan.hostRuntimeModules)
    renameSync(archives, join(destination, 'archives'))
    return receipts
  } finally {
    if (!installerMayHoldMounts || installerRemoved(container, env)) {
      for (const directory of [join(work, 'install'), archives]) rmSync(directory, { recursive: true, force: true })
    }
  }
}
