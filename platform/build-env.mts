import { workspaceLocalPath } from './paths.mts'
import { readDshSourceLock } from '../runtime/adapters/dsh-container/source-lock.mts'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join, resolve } from 'node:path'

const buildCommands = new Set(['release-plan', 'release-prepare', 'pack', 'agent-preview', 'agent-pack', 'agent-prepare', 'lfx-prepare'])

export function preparedBuildNpm(environment: NodeJS.ProcessEnv = process.env): string {
  const nodeDirectory = dirname(environment.HEP_NODE || process.execPath)
  const directories = new Set([nodeDirectory, ...(environment.PATH ?? '').split(delimiter).filter(Boolean)])
  const probeEnv = { ...environment, PATH: [...directories].join(delimiter) }
  for (const directory of directories) {
    const candidate = resolve(directory, 'npm')
    if (!existsSync(candidate)) continue
    const probe = spawnSync(candidate, ['--version'], { env: probeEnv, encoding: 'utf8', timeout: 15_000 })
    if (probe.status === 0 && /^\d+\.\d+\.\d+/.test(probe.stdout?.trim() ?? '')) return candidate
  }
  throw new Error('当前 Node 运行时缺少 npm；请使用包含 npm 的 Node.js 发行包准备构建工具')
}

async function execute(command: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv, phase = '构建依赖准备'): Promise<void> {
  await new Promise<void>((done, fail) => {
    const child = spawn(command, args, { cwd, env: environment, stdio: ['ignore', 2, 2] })
    child.once('error', error => fail(new Error(`${phase}无法执行 ${command}：${error.message}`)))
    child.once('close', (code, signal) => code === 0 ? done() : fail(new Error(`${phase}失败（${code ?? signal}）：${command}`)))
  })
}

function compatiblePnpm(candidate: string | undefined, root: string, environment: NodeJS.ProcessEnv): candidate is string {
  if (!candidate) return false
  const shim = join(root, 'platform/bin/pnpm')
  try { if (existsSync(shim) && realpathSync(candidate) === realpathSync(shim)) return false } catch { /* PATH 名称由 spawn 查找。 */ }
  const result = spawnSync(candidate, ['--version'], { env: environment, encoding: 'utf8', timeout: 15_000 })
  const version = /^(\d+)\./.exec(result.stdout?.trim() ?? '')
  return result.status === 0 && Boolean(version && Number(version[1]) >= 9)
}

/** 只发现已经准备的固定版本缓存；环境加载与非构建入口不下载或安装。 */
export function preparedPnpm(programRoot: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = resolve(programRoot)
  try {
    const lock = readDshSourceLock(root)
    const match = /^pnpm@(\d+\.\d+\.\d+)$/.exec(lock.package_manager ?? '')
    if (!match) return undefined
    const cached = workspaceLocalPath(root, 'toolchain/pnpm', match[1], 'node_modules/pnpm/bin/pnpm.cjs')
    const probeEnvironment = { ...environment, PATH: `${dirname(process.execPath)}${delimiter}${environment.PATH ?? ''}` }
    return compatiblePnpm(cached, root, probeEnvironment) ? cached : undefined
  } catch { return undefined }
}

function dependenciesReady(root: string): boolean {
  const directory = join(root, 'platform/plugin'), manifest = join(directory, 'package.json')
  try {
    if (!readFileSync(join(directory, 'pnpm-lock.yaml')).equals(readFileSync(join(directory, 'node_modules/.pnpm/lock.yaml')))) return false
    const require = createRequire(manifest), pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })) {
      if (!existsSync(join(directory, 'node_modules', name))) return false
      try { if (!existsSync(require.resolve(name))) return false } catch { if (!existsSync(require.resolve(`${name}/package.json`))) return false }
    }
    return true
  } catch { return false }
}

/** 构建前置只在打包机准备；安装与运行沿用包内环境，不在目标机下载。 */
export async function prepareBuildEnvironment(command: string, programRoot: string, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!buildCommands.has(command)) return
  const root = resolve(programRoot), lock = readDshSourceLock(root)
  const match = /^pnpm@(\d+\.\d+\.\d+)$/.exec(lock.package_manager ?? '')
  if (!match) throw new Error('Runtime 来源锁必须声明固定 pnpm 版本')
  const cache = workspaceLocalPath(root, 'toolchain/pnpm', match[1]), cached = join(cache, 'node_modules/pnpm/bin/pnpm.cjs')
  let selected = environment.HEP_PNPM
  if (!compatiblePnpm(selected, root, environment)) selected = compatiblePnpm(cached, root, environment) ? cached : undefined
  if (!selected) {
    if (environment.HEP_OFFLINE === '1') throw new Error('离线环境缺少可用的 pnpm，请先在打包机联网准备构建依赖')
    const npmCommand = preparedBuildNpm(environment)
    const parent = dirname(cache)
    mkdirSync(parent, { recursive: true })
    const staging = mkdtempSync(join(parent, '.pnpm-'))
    try {
      console.error(`hep: 正在准备 ${lock.package_manager}，安装到项目私有缓存`)
      await execute(npmCommand, ['install', '--prefix', staging, '--no-audit', '--no-fund', '--ignore-scripts', '--package-lock=false', lock.package_manager], root, environment)
      const executable = join(staging, 'node_modules/pnpm/bin/pnpm.cjs')
      if (!compatiblePnpm(executable, root, environment)) throw new Error('下载的 pnpm 无法执行，构建缓存未发布')
      rmSync(cache, { recursive: true, force: true })
      renameSync(staging, cache)
      selected = cached
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  environment.HEP_PNPM = selected
  environment.PATH = `${dirname(selected)}${delimiter}${environment.PATH ?? ''}`
  if (!dependenciesReady(root)) {
    if (environment.HEP_OFFLINE === '1') throw new Error('离线环境缺少与当前锁匹配的插件依赖，请在打包机联网准备后重新打包')
    console.error('hep: 正在按锁准备完整平台插件依赖（pnpm install --frozen-lockfile）')
    await execute(selected, ['install', '--frozen-lockfile'], join(root, 'platform/plugin'), environment)
    if (!dependenciesReady(root)) throw new Error('平台插件依赖准备后仍不完整，请核对上方 pnpm 原始输出')
    console.error('hep: 平台构建依赖已就绪')
  }
  // 镜像身份包含生成的 Web 与独立运行制品；计算前由正常构建同步当前源码。
  // LFX 运行环境准备不读取镜像身份，安装端也不因此编译。
  if (command !== 'lfx-prepare') {
    console.error('hep: 正在构建当前源码的 Web 与独立运行制品')
    await execute(environment.HEP_NODE || process.execPath, [join(root, 'platform/plugin/build.mjs')], join(root, 'platform/plugin'), environment, '运行制品构建')
  }
}
