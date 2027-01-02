import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createWorkspaceOperation, sameDirectoryMount } from '../../host/hep-context/contracts/paths.ts'

const installationChildContext = new AsyncLocalStorage<{ leases?: number[]; jsonOutput?: boolean; git?: string }>()

export function withInstallationGit<T>(git: string, work: () => T): T {
  return installationChildContext.run({ ...installationChildContext.getStore(), git }, work)
}

export function installationGitCommand() {
  return installationChildContext.getStore()?.git ?? 'git'
}

export function withInstallationChildLeases<T>(fds: number[], work: () => T) {
  return installationChildContext.run({ ...installationChildContext.getStore(), leases: fds }, work)
}

export function withInstallationReportOutput<T>(jsonOutput: boolean, work: () => T) {
  return installationChildContext.run({ ...installationChildContext.getStore(), jsonOutput }, work)
}

/** 结构化安装回执独占标准输出，交互和子进程进度走标准错误。 */
export function installationProgressOutput() {
  return installationChildContext.getStore()?.jsonOutput ? process.stderr : process.stdout
}

export function installationProgressStdio(): ['inherit', number, 'inherit'] {
  return ['inherit', installationProgressOutput().fd, 'inherit']
}

/** 安装主进程退出后，正在改动现场的子命令继续持有同一把锁。 */
export function installationStdio(stdio: ('inherit' | 'ignore' | 'pipe' | number)[] = ['pipe', 'pipe', 'pipe']) {
  return [...stdio, ...(installationChildContext.getStore()?.leases ?? [])]
}

export function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {}): string {
  const result = spawnSync(command === 'git' ? installationGitCommand() : command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    encoding: 'utf8',
    stdio: installationStdio(),
    timeout: options.timeout ?? 600_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw new Error(`${command} 无法执行：${result.error.message}`)
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(-8).join('\n')
    throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${result.status}）${detail ? '：' + detail : ''}`)
  }
  return result.stdout
}

export function ensureEmptyDir(path: string): void {
  if (!existsSync(path)) { mkdirSync(path, { recursive: true }); return }
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`目标不是普通目录：${path}`)
  if (readdirSync(path).length > 0) throw new Error(`目标目录已存在且非空：${path}；请使用新目录或先人工迁移`)
}

export function copyTree(source: string, target: string, filter?: (source: string, target: string) => boolean): void {
  mkdirSync(dirname(target), { recursive: true })
  if (!filter && !existsSync(target)) {
    run('/bin/cp', ['-a', '--no-preserve=ownership', '--', source, target], { timeout: 0 })
    return
  }
  cpSync(source, target, {
    recursive: true,
    force: true,
    dereference: false,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    filter,
  })
}

export function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o644 })
}

export function isSubpath(parent: string, child: string): boolean {
  const base = resolve(parent) + sep
  return resolve(child).startsWith(base)
}

export function safeRelative(value: string): string {
  if (typeof value !== 'string' || !value || isAbsolute(value) || value.split('/').includes('..')) {
    throw new Error(`归档路径不安全：${value}`)
  }
  return value
}

export function isGlibcLibrary(path: string): boolean {
  return /^(?:ld-linux[^/]*\.so(?:\.[\d.]+)?|ld-[\d.]+\.so|lib(?:c|m|dl|pthread|rt|resolv|util|anl|nss_[\w-]+)(?:\.so(?:\.[\d.]+)?|-[\d.]+\.so))$/.test(basename(path))
}

export function bundledGlibcWarnings(directory: string): string[] {
  const warnings: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (isGlibcLibrary(path)) warnings.push(`离线资源包含 glibc 或动态加载器：${path}；当前主机将使用实际运行库执行`)
    if (entry.isDirectory()) warnings.push(...bundledGlibcWarnings(path))
  }
  return warnings
}

export function tarList(archive: string): string[] {
  const output = run('tar', ['-tzf', archive], { timeout: 0 })
  return output.split('\n').map(line => line.trim()).filter(Boolean)
}

export function assertSafeArchive(archive: string): void {
  for (const name of tarList(archive)) {
    const cleaned = name.replace(/^\.\//, '')
    if (!cleaned || cleaned === '.') continue
    if (cleaned.startsWith('/') || cleaned.split('/').includes('..')) {
      throw new Error(`归档包含不安全路径：${name}`)
    }
  }
}

export function tarCreate(directory: string, archive: string): void {
  mkdirSync(dirname(archive), { recursive: true })
  writeFileSync(archive, '', { mode: 0o600 })
  chmodSync(archive, 0o600)
  // 大包耗时由文件量和磁盘决定，不套用短命令的固定超时。
  run('tar', ['-C', directory, '-czf', archive, '.'], { timeout: 0 })
}

export function tarExtract(archive: string, directory: string, { preservePermissions = false } = {}): void {
  mkdirSync(directory, { recursive: true })
  run('tar', ['-xzf', archive, '-C', directory, '--no-same-owner',
    ...(preservePermissions ? ['--same-permissions'] : [])], { timeout: 0 })
}

function zipEntry(programRoot?: string) {
  return realpathSync(programRoot ? join(programRoot, 'packages/tooling/hep-deploy/zip.mts') : fileURLToPath(new URL('./zip.mts', import.meta.url)))
}

export function zipArguments(operation: 'create' | 'extract', source: string, destination: string,
  external?: { source: string; path: string }, programRoot?: string): string[] {
  if (external && (operation !== 'create' || external.path.includes('\\'))) throw new Error('ZIP 外部文件只支持包内相对路径')
  return [zipEntry(programRoot), operation, source, destination, ...(external ? [external.source, safeRelative(external.path)] : [])]
}

export function zipCreate(directory: string, archive: string): void {
  mkdirSync(dirname(archive), { recursive: true })
  writeFileSync(archive, '', { mode: 0o600 }); chmodSync(archive, 0o600)
  run(process.execPath, zipArguments('create', directory, archive), { timeout: 0 })
}

export function assertArchiveDestination(scratch: string, destination: string): void {
  if (!sameDirectoryMount(scratch, destination)) {
    throw new Error(`归档交付目录须与所属工作区 .tmp 位于同一文件系统：${destination}`)
  }
}

/** 压缩暂存与最终 ZIP 使用同一挂载，构建输入仍使用所属工作区的暂存。 */
export function archiveOutputScratch(scratch: string, destination: string) {
  const path = sameDirectoryMount(scratch, destination) ? scratch
    : createWorkspaceOperation(destination, 'archive-output', destination)
  return { path, close() { if (path !== scratch) removeTree(path) } }
}

/** 将 .tmp 中的完整归档原子发布到交付目录。 */
export function publishArchive(staged: string, target: string, replace = false): void {
  if (replace) renameSync(staged, target)
  else linkSync(staged, target)
}

export function zipExtract(archive: string, directory: string): void {
  run(process.execPath, zipArguments('extract', archive, directory), { timeout: 0 })
}

const zipBootstraps = new Map<string, string>()

function zipExtractionScratch(kind: 'platform' | 'agent') {
  const scratchOwner = kind === 'agent' ? '/standalone' : ''
  return `umask 077
temporary_parent=
requested=\${TMPDIR:-}
case "$requested/" in
  */.tmp/work/*)
    if [ ! -d "$requested" ] || [ ! -O "$requested" ] || [ "$(realpath -e -- "$requested")" != "$requested" ]; then
      echo '安装暂存须使用当前账户拥有的实体目录。' >&2; exit 2
    fi
    temporary_parent="$requested"
    ;;
esac
if [ -z "$temporary_parent" ]; then
  account=$(getent passwd "$(id -u)" | cut -d : -f 6)
  if [[ "$account" != /* || "$account" = / ]] || [ ! -O "$account" ] || [ "$(realpath -e -- "$account")" != "$account" ]; then
    echo '无法确认安装账户的实体主目录。' >&2; exit 2
  fi
  owner="$account${scratchOwner}"
  temporary_parent="$owner/.tmp/work"
  for directory in "$owner" "$owner/.tmp" "$temporary_parent"; do
    if [ ! -e "$directory" ] && [ ! -L "$directory" ]; then
      mkdir -m 700 -- "$directory" 2>/dev/null || [ -d "$directory" ] || exit 2
    fi
    if [ ! -d "$directory" ] || [ ! -O "$directory" ] || [ "$(realpath -e -- "$directory")" != "$directory" ]; then
      echo '安装暂存路径须属于当前账户，且各级均为实体目录。' >&2; exit 2
    fi
  done
fi
scratch=$(mktemp -d -- "$temporary_parent/bootstrap-zip-XXXXXXXX")
installer_cleanup() { rm -rf -- "$scratch"; }
installer_traps
scratch=$(realpath -- "$scratch")
export TMPDIR="$scratch" TMP="$scratch" TEMP="$scratch"
`
}

/** 宿主 ZIP 工具只提取随包 Node；同一 Node 归档实现负责完整解包。 */
export function writeZipInstaller(directory: string, kind: 'platform' | 'agent', programRoot?: string): void {
  const entry = zipEntry(programRoot)
  let zipBootstrap = zipBootstraps.get(entry)
  if (!zipBootstrap) {
    const require = createRequire(programRoot ? join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json') : new URL('./platform-support/plugin/package.json', import.meta.url))
    const { buildSync } = require('esbuild')
    // 固定模块路径的计算基准，确保迁移到其他工作目录后生成相同的安装器。
    zipBootstrap = buildSync({ absWorkingDir: dirname(entry), entryPoints: [entry], bundle: true, platform: 'node', target: 'node24', format: 'esm', write: false,
      banner: { js: "import { createRequire as createZipRequire } from 'node:module'; const require = createZipRequire(import.meta.url);" },
    }).outputFiles[0].text
    zipBootstraps.set(entry, zipBootstrap!)
  }
  const nodeEntry = kind === 'platform' ? 'install/offline/node/bin/node' : 'runtime/node/bin/node'
  const install = kind === 'platform' ? '"$media/install/install.sh" "$@"' : '"$media/dsh-dev" install "$@"'
  const installerProcess = readFileSync(new URL('./install-process.sh', import.meta.url), 'utf8')
  const platformNodeArchive = kind === 'platform' ? `elif zip_member 'install/offline/node/*.tar.xz' "$scratch/node.tar.xz" \\
  && tar -xJOf "$scratch/node.tar.xz" --wildcards '*/bin/node' > "$bundled" && [ -s "$bundled" ]; then
  chmod 700 "$bundled"; node="$bundled"
` : ''
  writeFileSync(join(directory, 'install.sh'), `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" != --archive ] || [ -z "\${2:-}" ]; then
  echo '用法：./install.sh --archive <安装包.zip> [安装参数]' >&2; exit 2
fi
archive=$(realpath -- "$2"); shift 2
case "$archive" in *.zip) ;; *) echo '安装介质须为ZIP文件' >&2; exit 2 ;; esac
${installerProcess}
${zipExtractionScratch(kind)}media="$scratch/media"
bundled="$scratch/node"
zip_member() {
  if command -v unzip >/dev/null && unzip -p "$archive" "$1" > "$2" 2>/dev/null && [ -s "$2" ]; then
    return 0
  fi
  if command -v bsdtar >/dev/null && bsdtar -xOf "$archive" --include "$1" > "$2" 2>/dev/null && [ -s "$2" ]; then
    return 0
  fi
  command -v python3 >/dev/null || return 1
  python3 -I -S - "$archive" "$1" > "$2" 2>/dev/null <<'HEP_ZIP_MEMBER' && [ -s "$2" ]
import fnmatch
import shutil
import stat
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    matches = [entry for entry in archive.infolist() if fnmatch.fnmatchcase(entry.filename, sys.argv[2])]
    if len(matches) != 1 or matches[0].is_dir() or stat.S_IFMT(matches[0].external_attr >> 16) not in (0, stat.S_IFREG):
        raise SystemExit(1)
    with archive.open(matches[0]) as payload:
        shutil.copyfileobj(payload, sys.stdout.buffer)
HEP_ZIP_MEMBER
}
if zip_member '${nodeEntry}' "$bundled"; then
  chmod 700 "$bundled"; node="$bundled"
${platformNodeArchive}elif [ -n "\${HEP_NODE:-}" ] && [ -x "$HEP_NODE" ]; then
  node="$HEP_NODE"
elif command -v node >/dev/null; then
  node=$(command -v node)
else
  echo '请使用支持 ZIP64 的 unzip、bsdtar 或 Python 3 提取随包 Node，也可先手动解包再运行包内安装入口。' >&2; exit 2
fi
cat > "$scratch/zip.mjs" <<'HEP_ZIP_CODE'
${zipBootstrap}HEP_ZIP_CODE
echo 'install: 正在解压ZIP安装介质' >&2
installer_run_child "$node" "$scratch/zip.mjs" extract "$archive" "$media"
export HEP_INSTALL_LAUNCHER_PID="$$"
installer_run_child ${install}
`, { mode: 0o755 })
  chmodSync(join(directory, 'install.sh'), 0o755)
}

export function defaultSkippedNames(): Set<string> {
  return new Set(['.git', 'node_modules', 'lib', '__pycache__', '.pytest_cache', 'dist', 'coverage', '.local', '.hep', '.tmp'])
}

export function removeTree(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

export function relativePortable(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}
