import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join } from 'node:path'
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'

const [mode, root, patchRoot] = process.argv.slice(2)
const patchId = 'hep-platform-git-offline-arm64-20261116'
let stage
function git(command, args = [], extra = {}) {
  try { return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...extra }).trim() }
  catch (error) { throw new Error(`执行失败：${command} ${args.join(' ')}\n${error.stderr?.toString().trim() || error.message}`) }
}
function hash(path) {
  const fd = openSync(path, 'r'), digest = createHash('sha256'), buffer = Buffer.allocUnsafe(65536)
  try { let n; while ((n = readSync(fd, buffer, 0, buffer.length, null))) digest.update(buffer.subarray(0, n)); return digest.digest('hex') }
  finally { closeSync(fd) }
}
function entries(directory, prefix = '') {
  const result = []
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name), relative = prefix + name, stat = lstatSync(path)
    if (stat.isSymbolicLink()) result.push({ path: relative, type: 'symlink', target: readlinkSync(path) })
    else if (stat.isDirectory()) result.push(...entries(path, relative + '/'))
    else if (stat.isFile()) result.push({ path: relative, type: 'file', sha256: hash(path), mode: stat.mode & 0o777 })
  }
  return result
}
const quote = text => "'" + text.replaceAll("'", "'\\''") + "'"
try {
  if (process.platform !== 'linux' || process.arch !== 'arm64') throw new Error(`需要 Linux ARM64，当前 ${process.platform}/${process.arch}`)
  const media = mode === 'media'
  if (!media && mode !== 'installation') throw new Error(`未知模式：${mode}`)
  const manifestPath = join(root, media ? 'install/manifest.json' : '.hep/state/installation.json')
  if (!existsSync(manifestPath)) throw new Error(`缺少平台清单：${manifestPath}；请检查目标目录层级`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (manifest.package?.arch !== 'arm64') throw new Error(`目标清单架构为 ${manifest.package?.arch ?? '缺失'}，补丁仅支持 ARM64`)
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || !manifest.runtime?.git) throw new Error('目标清单不包含可识别的 Git Runtime 合同')
  const target = join(root, media ? 'install/offline/git' : 'runtime/git')
  if (!existsSync(target) || lstatSync(target).isSymbolicLink()) throw new Error(`Git 目标必须是实际目录：${target}`)
  stage = mkdtempSync(join(dirname(target), '.hep-git-patch-'))
  git('tar', ['-xzf', join(patchRoot, 'payload/git.tar.gz'), '-C', stage])
  const replacement = join(stage, 'git'), executable = join(replacement, 'git')
  const version = git(executable, ['--version'])
  const binary = readFileSync(join(replacement, 'root/usr/bin/git')).subarray(0, 20)
  if (binary.readUInt32BE(0) !== 0x7f454c46 || binary.readUInt16LE(18) !== 183) throw new Error('补丁内 Git 不是 ARM64 ELF 程序')
  // 使用独立仓库验证完整辅助程序；不依赖用户 Git 身份、网络或现有仓库。
  const probe = join(stage, 'probe'), clone = join(stage, 'clone'), bundle = join(stage, 'probe.bundle')
  const probeEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  git(executable, ['init', probe], { env: probeEnv })
  git(executable, ['-C', probe, '-c', 'user.name=HEP patch check', '-c', 'user.email=patch-check@localhost', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'offline Git check'], { env: probeEnv })
  git(executable, ['-C', probe, 'bundle', 'create', bundle, 'HEAD'], { env: probeEnv })
  git(executable, ['bundle', 'list-heads', bundle, 'HEAD'], { env: probeEnv })
  git(executable, ['clone', bundle, clone], { env: probeEnv })
  if (media) {
    const directory = join(root, 'install/repositories')
    const bundles = existsSync(directory) ? readdirSync(directory).filter(name => name.endsWith('.bundle')) : []
    if (!bundles.length) throw new Error(`安装介质缺少仓库 bundle：${directory}`)
    for (const name of bundles) git(executable, ['bundle', 'list-heads', join(directory, name), 'HEAD'])
    console.log(`已读取 ${bundles.length} 个随包仓库 bundle`)
  }
  const prefix = 'install/offline/git/'
  const added = entries(replacement, prefix)
  manifest.files = [...manifest.files.filter(entry => !entry.path.startsWith(prefix)), ...added].sort((a, b) => a.path.localeCompare(b.path))
  manifest.runtime.git = { ...manifest.runtime.git, source: 'bundle', version }
  manifest.package.warnings = [...new Set([...(manifest.package.warnings || []), patchId + '：已替换完整 Git 离线资源；源码提交与原 ZIP 保持不变'])]
  const backup = join(dirname(root), `.${basename(root)}-git-patch-backups`, new Date().toISOString().replaceAll(':', '-') + '-' + process.pid)
  mkdirSync(backup, { recursive: true, mode: 0o700 })
  const originalHash = hash(manifestPath)
  copyFileSync(manifestPath, join(backup, 'manifest.json'))
  const originalMode = lstatSync(manifestPath).mode & 0o777
  let moved = false, installed = false
  const temporaryManifest = join(stage, 'manifest.json')
  try {
    writeFileSync(temporaryManifest, JSON.stringify(manifest, null, 2) + '\n', { mode: originalMode })
    renameSync(target, join(backup, 'git')); moved = true
    renameSync(replacement, target); installed = true
    if (git(join(target, 'git'), ['--version']) !== version) throw new Error('替换后 Git 运行结果不一致')
    renameSync(temporaryManifest, manifestPath)
    writeFileSync(join(backup, 'receipt.json'), JSON.stringify({ patchId, mode, root, target, manifestPath, version, originalManifestSha256: originalHash, patchedManifestSha256: hash(manifestPath), appliedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 })
    writeFileSync(join(backup, 'rollback.sh'), '#!/usr/bin/env bash\nset -euo pipefail\n' +
      `[[ -d ${quote(join(backup, 'git'))} ]] || { echo '原 Git 备份不存在或已回退' >&2; exit 1; }\n` +
      `mv -- ${quote(target)} ${quote(join(backup, 'git.patched'))}\n` +
      `mv -- ${quote(join(backup, 'git'))} ${quote(target)}\n` +
      `cp -p -- ${quote(join(backup, 'manifest.json'))} ${quote(manifestPath)}\n` +
      "echo 'Git 与清单已回退；平台配置和会话保持原状。'\n", { mode: 0o700 })
  } catch (error) {
    if (installed) rmSync(target, { recursive: true, force: true })
    if (moved) renameSync(join(backup, 'git'), target)
    copyFileSync(join(backup, 'manifest.json'), manifestPath)
    throw error
  }
  console.log(`补丁完成：${root}\nGit：${version}\n运行检查：init / commit / bundle / clone 通过\n备份与回执：${backup}\n回退：bash ${quote(join(backup, 'rollback.sh'))}`)
  if (media) console.log(`下一步：使用 ${join(root, 'install/install.sh')} 按目标环境的目录、IP 和端口安装。`)
  else console.log('已安装平台无需因本补丁重启；配置、会话与镜像未修改。')
} catch (error) {
  console.error(`patch: ${error.message}${error.code === 'ENOSPC' ? '；目标磁盘空间不足，请清理后重试' : ''}`)
  process.exitCode = 1
} finally {
  if (stage) rmSync(stage, { recursive: true, force: true })
}
