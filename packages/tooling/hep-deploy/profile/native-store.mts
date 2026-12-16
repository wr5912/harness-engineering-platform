import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync, type BigIntStats } from 'node:fs'
import { createRequire } from 'node:module'
import { constants } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runtimeModule } from '../../../host/hep-context/contracts/dsh-runtime.ts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import { nativeProfileExchange } from './native-store-system.mts'
import { canonicalIfMissing, linkProfile } from './program-links.mts'

const require = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))
const inputs = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs']
const ownerFile = '.hep-native-pnpm-migration.json'
const migrationPrefix = (profile: string) => `.${basename(profile)}-hep-pnpm11-`
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code
const readText = (path: string) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))

function contains(directory: string, path: string) {
  const rel = relative(directory, path)
  return !isAbsolute(rel) && rel.split(sep)[0] !== '..'
}

function validPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid < 2 ** 31
}

function processAlive(pid: number, grouped: boolean) {
  try { process.kill(grouped ? -pid : pid, 0) }
  catch (error) {
    if (errorCode(error) === 'ESRCH') return false
    if (errorCode(error) !== 'EPERM') throw error
  }
  return true
}

function ensureNativeProfileIdle(profile: string) {
  let pid: number
  let grouped: boolean
  try {
    const run = JSON.parse(readText(join(profile, '.plugin-manager/run.json')))
    if (!validPid(run?.pid) || typeof run.grouped !== 'boolean') throw new Error()
    pid = run.pid
    grouped = run.grouped
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    throw new Error('无法确认原生插件安装已结束；请核对 Profile 的 .plugin-manager/run.json 后重试。')
  }
  if (processAlive(pid, grouped)) {
    throw new Error(`原生插件包管理操作仍在运行（PID ${pid}）；请等操作结束后重试。`)
  }
}

function ownedStaging(path: string, profile: string): number | undefined {
  try {
    const uid = process.getuid?.()
    const directory = lstatSync(path)
    if (!directory.isDirectory() || directory.uid !== uid || directory.mode & 0o077) return
    const marker = join(path, ownerFile)
    const info = lstatSync(marker)
    if (!info.isFile() || info.uid !== uid) return
    const owner = JSON.parse(readText(marker))
    if (owner?.profile === profile && validPid(owner.pid)) return owner.pid
  } catch { return }
}

function *ownedMigrations(profile: string): Generator<{ path: string; pid: number }> {
  const parent = dirname(profile)
  let names: string[]
  try { names = readdirSync(parent) }
  catch (error) {
    if (errorCode(error) === 'ENOENT') return
    throw error
  }
  for (const name of names) {
    if (!name.startsWith(migrationPrefix(profile))) continue
    const path = join(parent, name)
    const pid = ownedStaging(path, profile)
    if (pid !== undefined) yield { path, pid }
  }
}

function isLegacyStore(profile: string) {
  const metadata = join(profile, 'node_modules/.modules.yaml')
  if (!statSync(metadata, { throwIfNoEntry: false })?.isFile()) return false
  const { load } = require('js-yaml')
  try {
    const store = load(readText(metadata), { json: true })?.storeDir
    return typeof store === 'string' && basename(normalize(store)) === 'v10'
  } catch (cause) {
    throw new Error('无法读取管理助手 Profile 的 pnpm 模块元数据；请检查 .modules.yaml。', { cause })
  }
}

function profileInputs(profile: string) {
  return new Map(inputs.flatMap(name => {
    const path = join(profile, name)
    return statSync(path, { throwIfNoEntry: false })?.isFile() ? [[name, readFileSync(path)] as const] : []
  }))
}

function sameInputs(saved: ReturnType<typeof profileInputs>, path: string) {
  const current = profileInputs(path)
  return current.size === saved.size && [...saved].every(([name, bytes]) => current.get(name)?.equals(bytes))
}

function ensureRelocatableLinks(staging: string, modules: string, directory = modules) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) ensureRelocatableLinks(staging, modules, path)
    if (!entry.isSymbolicLink()) continue
    const link = readlinkSync(path)
    const target = resolve(directory, link)
    if (contains(staging, target) && (isAbsolute(link) || !contains(modules, target))) {
      throw new Error('暂存依赖包含不可搬移的本地链接；平台 Profile 未更新。')
    }
  }
}

function validateStagedModules(staging: string, modules: string) {
  let metadata
  try { metadata = JSON.parse(readText(join(modules, '.modules.yaml'))) }
  catch { throw new Error('暂存 Profile 缺少有效的 pnpm 11 模块元数据；平台 Profile 未更新。') }
  const store = metadata?.storeDir
  if (!lstatSync(modules).isDirectory() || typeof store !== 'string' || !isAbsolute(store) || basename(normalize(store)) !== 'v11'
    || contains(staging, canonicalIfMissing(store)) || typeof metadata.packageManager !== 'string'
    || !metadata.packageManager.startsWith('pnpm@11.') || metadata.virtualStoreDir !== '.pnpm') {
    throw new Error('暂存 Profile 的 pnpm 存储布局不能迁移；平台 Profile 未更新。')
  }
}

function installStagedModules(program: string, staging: string, pnpm: string, offline: boolean) {
  const tools = join(program, 'packages/tooling/hep-deploy/platform-support/bin')
  const path = (process.env.PATH ?? '').split(delimiter).filter(entry => entry && entry !== tools)
  const result = spawnSync(pnpm, ['install', '--frozen-lockfile', ...(offline ? ['--offline'] : [])], {
    cwd: staging, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, HEP_PNPM: pnpm, PATH: [tools, ...path].join(delimiter), npm_config_manage_package_manager_versions: 'false' },
  })
  if (result.error) throw new Error(`管理助手 Profile pnpm 存储迁移无法执行：${result.error.message}；平台 Profile 未更新。`)
  if (result.status === 0) return
  const report = redactText(result.stdout + result.stderr)
  process.stderr.write(report)
  const reason = report.split(/\r?\n/).reverse().find(line => /\[ERR_|error|failed|失败|无法/i.test(line)
    && !/password|token|secret|api.?key|sk-/i.test(line))?.trim().replace(/\s+/g, ' ').slice(0, 300)
  const code = result.status ?? (result.signal ? -constants.signals[result.signal] : '?')
  throw new Error(`管理助手 Profile pnpm 存储迁移失败（退出码 ${code}）${reason ? '：' + reason : ''}；平台 Profile 未更新。`)
}

function assertOriginalModules(active: string, saved: BigIntStats) {
  const current = lstatSync(active, { bigint: true, throwIfNoEntry: false })
  if (!current?.isDirectory() || current.ino !== saved.ino || current.dev !== saved.dev) {
    throw new Error('管理助手 Profile 的 node_modules 发生变化；请重试准备。')
  }
}

interface StoreUpgrade {
  program: string
  profile: string
  runtime: string
  pnpm?: string
  offline: boolean
}

function stageMigration({ program, profile, runtime, pnpm, offline }: StoreUpgrade & { pnpm: string }) {
  const active = join(profile, 'node_modules')
  const original = lstatSync(active, { bigint: true, throwIfNoEntry: false })
  if (!original?.isDirectory() || !statSync(join(profile, 'pnpm-lock.yaml'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('管理助手 Profile 迁移需要本地 node_modules 目录和 pnpm-lock.yaml。')
  }
  const swap = nativeProfileExchange(runtime)
  const staging = mkdtempSync(join(dirname(profile), migrationPrefix(profile)))
  try {
    writeFileSync(join(staging, ownerFile), JSON.stringify({ profile, pid: process.pid }))
    const saved = profileInputs(profile)
    for (const [name, bytes] of saved) writeFileSync(join(staging, name), bytes)
    installStagedModules(program, staging, pnpm, offline)
    const modules = join(staging, 'node_modules')
    validateStagedModules(staging, modules)
    if (!sameInputs(saved, profile) || !sameInputs(saved, staging)) {
      throw new Error('管理助手 Profile 的 pnpm 输入发生变化；请重试准备。')
    }
    ensureRelocatableLinks(staging, modules)
    assertOriginalModules(active, original)
    linkProfile(program, staging, { requireArtifacts: false, previousModules: active })
    assertOriginalModules(active, original)
    swap(active, modules)
  } finally {
    try { rmSync(staging, { recursive: true, force: true }) } catch { }
  }
}

export async function upgradeNativeProfileStore(request: StoreUpgrade) {
  const { profile, runtime, pnpm } = request
  const legacy = isLegacyStore(profile)
  if (!legacy && ownedMigrations(profile).next().done) return { preserveManifest: false, migrated: false }
  if (!pnpm) throw new Error('旧版管理助手 Profile 迁移缺少锁定的 pnpm；请运行 ./packages/tooling/hep-deploy/platform-support/dsh-platform prepare。')
  const { withFileLock } = await runtimeModule<{
    withFileLock<T>(path: string, operation: () => Promise<T>, options: { waitMs: number }): Promise<T>
  }>('@deepseek-ai/dsh-atomic-write', runtime)
  const migrated = await withFileLock(join(profile, 'package.json'), async () => {
    ensureNativeProfileIdle(profile)
    for (const { path, pid } of ownedMigrations(profile)) {
      if (!processAlive(pid, true)) rmSync(path, { recursive: true, force: true })
    }
    if (!isLegacyStore(profile)) return false
    stageMigration({ ...request, pnpm })
    return true
  }, { waitMs: 120_000 })
  return { preserveManifest: legacy || migrated, migrated }
}

if (import.meta.main) {
  try {
    const { positionals: [runtime, profile, pnpm, ...extra], values } = parseArgs({
      allowPositionals: true, options: { offline: { type: 'boolean', default: false } },
    })
    if (!runtime || !profile || extra.length) throw new Error('使用 native-store.mts RUNTIME PROFILE [PNPM] [--offline]')
    const program = fileURLToPath(new URL('../../../../', import.meta.url))
    const result = await upgradeNativeProfileStore({ program, profile: resolve(profile), runtime, pnpm, offline: values.offline })
    process.stdout.write(JSON.stringify({ ...result, message: result.migrated ? '管理助手 Profile 的 pnpm 存储已从 v10 迁移到 v11。' : '' }) + '\n')
  } catch (error) {
    process.stderr.write(`dsh-platform: 无法完成管理助手 Profile 迁移：${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 78
  }
}
