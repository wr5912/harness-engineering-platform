import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { pluginArchiveName, verifyPluginObject, type PluginReleasePackage } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { execute } from './instance-execution.mts'
import sourceLock from './source.lock.json' with { type: 'json' }
import { fileSnapshot } from './tree-digest.mjs'

const guest = { install: '/hep-plugin-install', archives: '/hep-plugin-archives' }
const pnpmMetadata = new Set(['.modules.yaml', '.pnpm', '.pnpm-workspace-state-v1.json'])
const imageIdPattern = /^sha256:[a-f0-9]{64}$/u

type Packages = {
  packages: readonly PluginReleasePackage[]
  roots: readonly string[]
  imageId: string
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

function installOffline({ packages, imageId }: Packages, work: string, archives: string, name: string, env: NodeJS.ProcessEnv) {
  assert.match(imageId, imageIdPattern, '发布插件须使用完整的标准 Runtime Image ID')
  const install = join(work, 'install')
  mkdirSync(join(install, '.tmp'), { recursive: true })
  const pins = Object.fromEntries(packages.map(item => [item.name, `file:${guest.archives}/${pluginArchiveName(item.sha256)}`]))
  writeFileSync(join(install, 'package.json'), JSON.stringify({ name: 'hep-release-profile', private: true,
    packageManager: sourceLock.package_manager, dependencies: pins }) + '\n')
  writeFileSync(join(install, 'pnpm-workspace.yaml'), JSON.stringify({ nodeLinker: 'hoisted', packageImportMethod: 'copy', autoInstallPeers: false,
    binLinks: false, overrides: pins }) + '\n')
  execute('docker', ['run', '--rm', '--name', name, '--pull', 'never', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    '--env', 'COREPACK_ENABLE_NETWORK=0', '--env', `HOME=${guest.install}`, '--env', `TMPDIR=${guest.install}/.tmp`,
    '--env', `XDG_CACHE_HOME=${guest.install}/.cache`, ...pluginProfileBind(install, guest.install, false), ...pluginProfileBind(archives, guest.archives, true),
    '--workdir', guest.install, '--entrypoint', 'corepack', imageId, 'pnpm', 'install', '--offline', '--ignore-scripts',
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

export function installPublishedProfilePackages(plan: Packages, archiveSource: string, work: string, destination: string,
  environment?: NodeJS.ProcessEnv) {
  const archives = join(work, 'archives'), modules = join(destination, 'node_modules')
  const container = `hep-plugin-install-${randomUUID()}`, env = composeProcessEnvironment(environment)
  let installerMayHoldMounts = false
  try {
    copyArchives(archiveSource, plan.packages, archives)
    installerMayHoldMounts = true
    const installed = installOffline(plan, work, archives, container, env)
    installerMayHoldMounts = false
    assert.deepEqual(profileModuleNames(installed, pnpmMetadata), plan.packages.map(item => item.name).sort(),
      '离线安装产生了未声明的插件依赖')
    const receipts = publishedPackageSnapshot(installed, plan)
    mkdirSync(modules, { recursive: true })
    for (const { name } of plan.packages) {
      mkdirSync(dirname(join(modules, name)), { recursive: true })
      renameSync(join(installed, name), join(modules, name))
    }
    renameSync(archives, join(destination, 'archives'))
    return receipts
  } finally {
    if (!installerMayHoldMounts || installerRemoved(container, env)) {
      for (const directory of [join(work, 'install'), archives]) rmSync(directory, { recursive: true, force: true })
    }
  }
}
