import { spawnSync } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { dshSourceLockPath, readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'

type RuntimeCheck = 'preflight' | 'applied-preflight' | 'probe'

const versionPattern = /^\p{Nd}+\.\p{Nd}+\.\p{Nd}+(?:-[\p{L}\p{N}_.-]+)?(?:\+[\p{L}\p{N}_.-]+)?$/u

function isVersion(value: unknown): value is string {
  return typeof value === 'string' && versionPattern.exec(value)?.[0] === value
}

function readManifest(path: string) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)))
}

export function packagedDshVersion(executable: string): string | null {
  try {
    const entry = realpathSync.native(executable)
    if (!statSync(entry).isFile()) return null
    accessSync(entry, constants.X_OK)
    const root = dirname(dirname(entry))
    const manifest = readManifest(join(root, 'package.json'))
    const bin = manifest?.bin?.dsh
    if (manifest?.name !== '@deepseek-ai/dsh' || typeof bin !== 'string' || !isVersion(manifest.version)) return null
    return realpathSync.native(isAbsolute(bin) ? bin : root + '/' + bin) === entry ? manifest.version : null
  } catch {
    return null
  }
}

function lockedVersion(programRoot: string): string {
  try {
    const version = readDshSourceLock(programRoot).cli_version
    if (isVersion(version)) return version
  } catch {
  }
  throw new Error(`无法读取锁定的 DSH 版本：${dshSourceLockPath(programRoot)}`)
}

function probeVersion(executable: string, env?: NodeJS.ProcessEnv): string {
  const result = spawnSync(executable, ['--version'], { env, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' })
  return result.error || result.status !== 0 ? '' : result.stdout.trim()
}

function verifyPeers(programRoot: string, version: string) {
  const manifest = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')
  let requirements: [string, unknown][]
  try {
    const peers = readManifest(manifest).peerDependencies
    if (!peers || typeof peers !== 'object' || Array.isArray(peers)) throw new Error()
    requirements = Object.entries(peers).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
  } catch {
    throw new Error(`无法读取插件 DSH 兼容声明：${manifest}`)
  }
  if (!requirements.length) throw new Error('插件没有声明 DSH API peerDependencies。')
  const incompatible = requirements.filter(([, required]) => required !== version)
    .map(([name, required]) => `${name}=${String(required)}`)
  if (incompatible.length) {
    throw new Error(`锁定的 DSH ${version} 与插件精确 peerDependencies 不兼容：${incompatible.join(', ')}`)
  }
}

export function runtimeDsh(programRoot: string, executable: string, check: RuntimeCheck, env?: NodeJS.ProcessEnv): string | null {
  const expected = lockedVersion(programRoot)
  if (check === 'preflight') return null
  const version = check === 'probe' ? probeVersion(executable, env) : packagedDshVersion(executable)
  if (version === null) return null
  if (version !== expected) {
    const actual = isVersion(version) ? version : '无法确认'
    throw new Error(`DSH 版本不匹配：要求 ${expected}，实际 ${actual}（${executable}）。` +
      '如已设置旧入口，请执行 unset HEP_DSH HARNESS_DSH_ENTRY 后重新加载 tools/hep-env.sh')
  }
  verifyPeers(programRoot, version)
  return version
}

function main([check, executable, programRoot]: string[]) {
  if (check === 'package-version' && executable) return packagedDshVersion(executable)
  if ((check === 'preflight' || check === 'applied-preflight' || check === 'probe') && executable && programRoot) {
    return runtimeDsh(programRoot, executable, check)
  }
  throw new Error('使用 runtime-dsh.mts CHECK EXECUTABLE [PROGRAM_ROOT]')
}

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(main(process.argv.slice(2))) + '\n')
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  }
}
