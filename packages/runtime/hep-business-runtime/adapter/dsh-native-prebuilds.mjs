import * as nativeFs from 'node:fs'
import * as nativePath from 'node:path'
import { spawnSync as spawnNative } from 'node:child_process'
import { createRequire as nativeRequire } from 'node:module'

function binaryKey({ tool, kind, libc }) {
  if (tool === 'landlock-run' && kind === 'static-musl') return tool
  if (tool === 'flock' && kind === 'node-api' && ['glibc', 'musl'].includes(libc)) return libc
}

function verifyBinary(platformRoot, entry, machine) {
  const file = nativePath.join(platformRoot, entry.path)
  if (!nativeFs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || nativeFs.realpathSync(file) !== file) {
    throw new Error('缺少 DSH 原生产物或其路径不安全：' + file)
  }
  const bytes = nativeFs.readFileSync(file)
  if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1 ||
    bytes.readUInt16LE(18) !== machine) {
    throw new Error('DSH 原生产物 ELF 架构不匹配：' + file)
  }
  if (entry.tool === 'landlock-run') {
    try { nativeFs.accessSync(file, nativeFs.constants.X_OK) }
    catch (error) { throw new Error('DSH 原生 Landlock 启动器不可执行：' + file, { cause: error }) }
  }
  return file
}

function readPrebuilds(platformRoot, platform, machine) {
  const manifest = JSON.parse(nativeFs.readFileSync(nativePath.join(platformRoot, 'prebuilds.json'), 'utf8'))
  if (manifest.platform !== platform || !Array.isArray(manifest.binaries)) {
    throw new Error('DSH 原生产物清单与目标架构不匹配：' + platformRoot)
  }
  const binaries = new Map()
  for (const entry of manifest.binaries) {
    const { path } = entry
    const key = binaryKey(entry)
    if (!key || binaries.has(key) || typeof path !== 'string' || !path.startsWith('bin/') ||
      path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('DSH 原生产物清单条目无效：' + JSON.stringify(entry))
    }
    binaries.set(key, verifyBinary(platformRoot, entry, machine))
  }
  for (const required of ['landlock-run', 'glibc', 'musl']) {
    if (!binaries.has(required)) throw new Error('DSH 原生产物清单缺少 ' + required + '：' + platformRoot)
  }
  return binaries
}

function verifyLoadedPrebuilds(root, platformRoot, platform, binaries) {
  const require = nativeRequire(nativePath.join(root, 'packages/sandbox/sandbox-local/package.json'))
  const entryRequire = nativeRequire(require.resolve('@deepseek-ai/node-addon-system/landlock-run'))
  const installed = entryRequire.resolve('@deepseek-ai/node-addon-system-' + platform + '/package.json')
  if (nativePath.dirname(nativeFs.realpathSync(installed)) !== platformRoot) {
    throw new Error('DSH 实际使用的系统原生包与待交付清单不同：' + installed)
  }
  const libc = process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'
  if (typeof entryRequire(binaries.get(libc)).tryLock !== 'function') {
    throw new Error('DSH 原生 flock 未导出 tryLock：' + binaries.get(libc))
  }
  // 无参调用在建立规则前返回用法错误，检查程序可启动且不依赖运行内核的沙箱能力。
  const launcher = binaries.get('landlock-run')
  const result = spawnNative(launcher, [], { encoding: 'utf8', timeout: 5_000 })
  if (result.status !== 125 || !result.stderr?.startsWith('landlock-run: usage error:')) {
    throw new Error('DSH 原生 Landlock 启动器无法加载：' + launcher +
      '：' + (result.error?.message ?? result.stderr?.trim() ?? result.signal ?? result.status))
  }
}

/**
 * 由 DSH 自带的目标架构清单定位原生产物。能否施加 Landlock 由实际运行内核决定。
 * @param {string} root
 * @param {string} arch Node 或 Docker 架构名
 * @param {{ load?: boolean }} options
 */
export function assertDshNativePrebuilds(root, arch, { load = false } = {}) {
  const nodeArch = arch === 'amd64' ? 'x64' : arch
  const machine = { x64: 62, arm64: 183 }[nodeArch]
  if (!machine) throw new Error('不支持的 DSH 原生产物架构：' + arch)
  const platform = 'linux-' + nodeArch
  const platformRoot = nativePath.join(nativeFs.realpathSync(root), 'native/system/packages', platform)
  const binaries = readPrebuilds(platformRoot, platform, machine)
  if (!load) return
  if (process.platform !== 'linux' || process.arch !== nodeArch) throw new Error('必须在目标架构上加载 DSH 原生产物')
  verifyLoadedPrebuilds(root, platformRoot, platform, binaries)
}
