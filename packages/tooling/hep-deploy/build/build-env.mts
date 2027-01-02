import { userHome, workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { preparedBuildNpm } from './build-npm.mts'
import { pnpmInstalledLockMatches } from './pnpm-lock.mts'
import { platformBuildEntry } from './platform-build-entry.mts'

const buildCommands = new Set(['release-prepare', 'pack', 'agent-preview', 'agent-prepare', 'lfx-prepare'])
const execVersion = promisify(execFile)
// 安装、启动和打包共用冷启动探测上限，兼顾低速环境。
const pnpmVersionTimeoutMs = 60_000

async function execute(command: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv, phase = '构建依赖准备'): Promise<void> {
  await new Promise<void>((done, fail) => {
    const child = spawn(command, args, { cwd, env: environment, stdio: ['ignore', 2, 2] })
    child.once('error', error => fail(new Error(`${phase}无法执行 ${command}：${error.message}`)))
    child.once('close', (code, signal) => code === 0 ? done() : fail(new Error(`${phase}失败（${code ?? signal}）：${command}`)))
  })
}

function isPnpmShim(candidate: string, root: string) {
  const shim = join(root, 'packages/tooling/hep-deploy/platform-support/bin/pnpm')
  try { return existsSync(shim) && realpathSync(candidate) === realpathSync(shim) }
  catch { return false }
}

function pnpmVersion(candidate: string, root: string, environment: NodeJS.ProcessEnv): string | undefined {
  if (!candidate || isPnpmShim(candidate, root)) return undefined
  const result = spawnSync(candidate, ['--version'], { env: environment, encoding: 'utf8', timeout: pnpmVersionTimeoutMs })
  return result.status === 0 ? result.stdout.trim() : undefined
}

function compatiblePnpm(candidate: string | undefined, root: string, environment: NodeJS.ProcessEnv): candidate is string {
  return candidate !== undefined && Number(/^(\d+)\./.exec(pnpmVersion(candidate, root, environment) ?? '')?.[1]) >= 9
}

export function lockedPnpmVersion(root: string): string {
  const lock = readDshSourceLock(root)
  const version = /^pnpm@(\d+\.\d+\.\d+)$/.exec(lock.package_manager ?? '')?.[1]
  if (!version) throw new Error('Runtime 来源锁必须声明固定 pnpm 版本')
  return version
}

function privatePnpmCache(root: string, version: string): string {
  return workspaceLocalPath(root, 'toolchain/pnpm', version)
}

function installedPnpm(directory: string, version: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pnpm
    if (pkg.name !== 'pnpm' || pkg.version !== version || typeof entry !== 'string' || !entry) return undefined
    const executable = realpathSync(resolve(directory, entry))
    const inside = relative(realpathSync(directory), executable)
    if (!inside || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return undefined
    if (!statSync(executable).isFile()) return undefined
    accessSync(executable, constants.X_OK)
    return executable
  } catch { return undefined }
}

/** 异架构资产复用只读取已收集发行包，避免执行目标机工具。 */
export function assertPackagedNativePnpm(programRoot: string, prefix: string): void {
  const version = lockedPnpmVersion(programRoot)
  const launcher = statSync(join(prefix, 'bin/pnpm'), { throwIfNoEntry: false })
  if (!launcher?.isFile() || !(launcher.mode & 0o111) || !installedPnpm(join(prefix, 'lib/node_modules/pnpm'), version)) {
    throw new Error(`已准备平台资源的 pnpm 缺失或与来源锁 pnpm@${version} 不一致，请在目标架构重新准备`)
  }
}

export function pnpmPackageRoot(executable: string): string {
  let root = dirname(realpathSync(executable))
  while (root !== dirname(root)) {
    for (const candidate of [root, join(root, 'lib/node_modules/pnpm')]) {
      const manifest = join(candidate, 'package.json')
      if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === 'pnpm') return candidate
    }
    root = dirname(root)
  }
  throw new Error(`无法从统一环境入口 ${executable} 定位 pnpm 安装包`)
}

function privatePnpm(root: string, version: string): string | undefined {
  return installedPnpm(join(privatePnpmCache(root, version), 'node_modules/pnpm'), version)
}

/** 普通构建沿用已准备的私有缓存。环境发现本身没有安装副作用。 */
export function preparedPnpm(programRoot: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = resolve(programRoot)
  try {
    const candidate = privatePnpm(root, lockedPnpmVersion(root))
    return compatiblePnpm(candidate, root, offlinePnpmEnvironment(environment)) ? candidate : undefined
  } catch { return undefined }
}

function offlinePnpmEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...environment, COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_AUTO_PIN: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', npm_config_offline: 'true', npm_config_manage_package_manager_versions: 'false',
    NODE_DISABLE_COMPILE_CACHE: '1',
    PATH: `${dirname(environment.HEP_NODE || process.execPath)}${delimiter}${environment.PATH ?? ''}` }
}

function collectablePnpm(executable: string, version: string): string | undefined {
  try { return installedPnpm(pnpmPackageRoot(executable), version) } catch { return undefined }
}

function nativePnpmCandidates(root: string, version: string, environment: NodeJS.ProcessEnv, collect: boolean) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const selected = environment.HEP_PNPM
  const explicit = selected && isAbsolute(selected) ? (collect ? collectablePnpm(selected, version) : selected) : undefined
  const corepackHome = environment.COREPACK_HOME || join(environment.XDG_CACHE_HOME || join(userHome(environment), '.cache'), 'node/corepack')
  const discovered = (environment.PATH ?? '').split(delimiter).filter(isAbsolute)
    .map(directory => join(directory, 'pnpm')).filter(existsSync)
  return new Set([
    installedPnpm(join(root, '.hep/toolchain/installed/pnpm/lib/node_modules/pnpm'), version),
    installedPnpm(workspaceLocalPath(root, 'deploy-platform-assets', arch, 'pnpm/lib/node_modules/pnpm'), version),
    privatePnpm(root, version),
    explicit,
    installedPnpm(join(corepackHome, 'v1/pnpm', version), version),
    ...discovered.map(path => collect ? collectablePnpm(path, version) : path),
  ])
}

function findNativePnpm(root: string, version: string, environment: NodeJS.ProcessEnv, collect = false): string | undefined {
  const probe = offlinePnpmEnvironment(environment)
  for (const candidate of nativePnpmCandidates(root, version, environment, collect)) {
    if (candidate && pnpmVersion(candidate, root, probe) === version) return candidate
  }
  return undefined
}

/** 原生 DSH 的工具发现只选择来源锁的精确版本，且不会联网准备。 */
export function preparedNativePnpm(programRoot: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = resolve(programRoot)
  try { return findNativePnpm(root, lockedPnpmVersion(root), environment) } catch { return undefined }
}

/** 启动器可并行核对相同候选的锁定版本，无需阻塞其他启动检查。 */
export async function preparedNativePnpmAsync(programRoot: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const root = resolve(programRoot)
  try {
    const version = lockedPnpmVersion(root)
    const env = offlinePnpmEnvironment(environment)
    for (const candidate of nativePnpmCandidates(root, version, environment, false)) {
      if (!candidate || isPnpmShim(candidate, root)) continue
      const result = await execVersion(candidate, ['--version'], { env, encoding: 'utf8', timeout: pnpmVersionTimeoutMs }).catch(() => undefined)
      if (result?.stdout.trim() === version) return candidate
    }
  } catch { /* 工具缺失由启动器按来源锁报告。 */ }
}

async function installPrivatePnpm(root: string, version: string, environment: NodeJS.ProcessEnv): Promise<string> {
  const cache = privatePnpmCache(root, version), parent = dirname(cache)
  const npm = preparedBuildNpm(environment)
  mkdirSync(parent, { recursive: true })
  const staging = mkdtempSync(join(parent, '.pnpm-'))
  try {
    console.error(`hep: 正在准备 pnpm@${version}，安装到项目私有缓存`)
    await execute(npm, ['install', '--prefix', staging, '--no-audit', '--no-fund', '--ignore-scripts', '--package-lock=false', `pnpm@${version}`], root, environment)
    const executable = installedPnpm(join(staging, 'node_modules/pnpm'), version)
    if (!executable || pnpmVersion(executable, root, offlinePnpmEnvironment(environment)) !== version) {
      throw new Error(`下载的 pnpm 与来源锁不符或无法执行：pnpm@${version}`)
    }
    const entry = relative(realpathSync(staging), executable)
    const concurrent = privatePnpm(root, version)
    if (concurrent && pnpmVersion(concurrent, root, offlinePnpmEnvironment(environment)) === version) return concurrent
    const previous = staging + '.previous'
    if (lstatSync(cache, { throwIfNoEntry: false })) {
      try { renameSync(cache, previous) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    try { renameSync(staging, cache) }
    catch (error) {
      const prepared = privatePnpm(root, version)
      if (prepared && pnpmVersion(prepared, root, offlinePnpmEnvironment(environment)) === version) {
        rmSync(previous, { recursive: true, force: true })
        return prepared
      }
      if (lstatSync(previous, { throwIfNoEntry: false }) && !lstatSync(cache, { throwIfNoEntry: false })) renameSync(previous, cache)
      throw new Error(`无法发布锁定 pnpm 到项目私有缓存：${cache}`, { cause: error })
    }
    rmSync(previous, { recursive: true, force: true })
    return join(cache, entry)
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

/** 打包路径可以准备缺失的原生 pnpm，离线时只接受已准备的精确版本。 */
export async function prepareNativePnpm(programRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const root = resolve(programRoot), version = lockedPnpmVersion(root)
  const prepared = findNativePnpm(root, version, environment, true)
  if (prepared) return prepared
  if (environment.HEP_OFFLINE === '1') {
    throw new Error(`离线环境缺少锁定的 pnpm@${version}。请检查随包 pnpm 能否在 ${pnpmVersionTimeoutMs / 1000} 秒内运行 --version，或在打包机重新准备原生 DSH 工具`)
  }
  return installPrivatePnpm(root, version, environment)
}

const buildDependencyProjects = {
  'packages/tooling/hep-deploy/platform-support/plugin': '插件依赖',
  'apps/web/dsh-adapter': 'Web 构建依赖',
} as const
type BuildDependencyProject = keyof typeof buildDependencyProjects

function dependenciesReady(root: string, project: BuildDependencyProject): boolean {
  const directory = join(root, project), manifest = join(directory, 'package.json')
  try {
    const require = createRequire(manifest), pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    const { load } = createRequire(join(root, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml')
    const wanted = readFileSync(join(directory, 'pnpm-lock.yaml'), 'utf8')
    if (!pnpmInstalledLockMatches(wanted, readFileSync(join(directory, 'node_modules/.pnpm/lock.yaml'), 'utf8'), load)) return false
    const importer = load(wanted).importers['.']
    const resolved: Record<string, { specifier: string }> = { ...importer.dependencies, ...importer.devDependencies, ...importer.optionalDependencies }
    const specifiers = Object.fromEntries(Object.entries(resolved).map(([name, dependency]) => [name, dependency.specifier]))
    const peers = Object.entries(pkg.peerDependencies ?? {})
    const requiredPeers = Object.fromEntries(peers.filter(([name]) => !pkg.peerDependenciesMeta?.[name]?.optional))
    const lockedOptionalPeers = Object.fromEntries(peers.filter(([name]) => pkg.peerDependenciesMeta?.[name]?.optional && name in specifiers))
    const required = { ...requiredPeers, ...pkg.devDependencies, ...pkg.dependencies }
    if (!isDeepStrictEqual(specifiers, { ...lockedOptionalPeers, ...required, ...pkg.optionalDependencies })) return false
    for (const name of Object.keys(required)) {
      if (!existsSync(join(directory, 'node_modules', name))) return false
      try { if (!existsSync(require.resolve(name))) return false } catch { if (!existsSync(require.resolve(`${name}/package.json`))) return false }
    }
    return true
  } catch { return false }
}

/** 构建前置只在打包机准备；安装与运行沿用包内环境，不在目标机下载。 */
export async function prepareBuildDependencies(programRoot: string, environment: NodeJS.ProcessEnv = process.env, includeWeb = false): Promise<void> {
  const root = resolve(programRoot), version = lockedPnpmVersion(root)
  let selected = environment.HEP_PNPM
  if (!compatiblePnpm(selected, root, offlinePnpmEnvironment(environment))) selected = preparedPnpm(root, environment)
  if (!selected) {
    if (environment.HEP_OFFLINE === '1') throw new Error('离线环境缺少可用的 pnpm，请先在打包机联网准备构建依赖')
    selected = await installPrivatePnpm(root, version, environment)
  }
  environment.HEP_PNPM = selected
  environment.PATH = `${dirname(selected)}${delimiter}${environment.PATH ?? ''}`
  const projects: BuildDependencyProject[] = includeWeb ? ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter'] : ['packages/tooling/hep-deploy/platform-support/plugin']
  for (const project of projects) {
    if (dependenciesReady(root, project)) continue
    const label = buildDependencyProjects[project]
    if (environment.HEP_OFFLINE === '1') throw new Error(`离线环境缺少与当前锁匹配的${label}，请在打包机联网准备后重新打包`)
    console.error(`hep: 正在按锁准备${label}（pnpm install --frozen-lockfile）`)
    await execute(selected, ['install', '--frozen-lockfile'], join(root, project), environment)
    if (!dependenciesReady(root, project)) throw new Error(`${label}准备后仍不完整，请核对上方 pnpm 原始输出`)
    console.error(`hep: ${label}已就绪`)
  }
}

export async function prepareBuildEnvironment(command: string, programRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!buildCommands.has(command)) return
  const root = resolve(programRoot), buildWeb = command !== 'lfx-prepare'
  await prepareBuildDependencies(root, environment, buildWeb)
  // 所选部署制品从当前源码构建，Web 和独立适配器随包交付。
  if (buildWeb) {
    console.error('hep: 正在构建当前源码的 Web 与独立运行制品')
    const { file, cwd } = platformBuildEntry(root)
    await execute(environment.HEP_NODE || process.execPath, [file], cwd, environment, '运行制品构建')
  }
}
