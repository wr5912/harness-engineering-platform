import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

export function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {}): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    encoding: 'utf8',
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

export function tarExtract(archive: string, directory: string): void {
  mkdirSync(directory, { recursive: true })
  run('tar', ['-xzf', archive, '-C', directory, '--no-same-owner'], { timeout: 0 })
}

// 使用既有 Python 标准库流式处理 ZIP64，保留原生 Harness 和运行依赖中的 Unix 权限与链接。
const ZIP_SCRIPT = String.raw`
import os, shutil, stat, sys, time, zipfile
operation, source, destination, *external = sys.argv[1:]
if operation == "create":
    def write_entry(archive, path, relative, details):
        is_directory = stat.S_ISDIR(details.st_mode)
        entry = zipfile.ZipInfo(relative + ("/" if is_directory else ""), time.localtime(max(315532800, min(details.st_mtime, 4354819198)))[:6])
        entry.create_system = 3
        entry.external_attr = (details.st_mode & 0xffff) << 16 | (0x10 if is_directory else 0)
        if stat.S_ISLNK(details.st_mode):
            archive.writestr(entry, os.readlink(path).encode("utf-8"))
        elif is_directory:
            archive.writestr(entry, b"")
        elif stat.S_ISREG(details.st_mode):
            entry.compress_type = zipfile.ZIP_STORED if relative.endswith((".tar", ".gz", ".xz", ".zip", ".png", ".jpg", ".woff2", ".br")) else zipfile.ZIP_DEFLATED
            entry.file_size = details.st_size
            with open(path, "rb") as content, archive.open(entry, "w", force_zip64=details.st_size >= zipfile.ZIP64_LIMIT) as output:
                shutil.copyfileobj(content, output, 1024 * 1024)

    root = os.path.abspath(source)
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as archive:
        for current, directories, files in os.walk(root, followlinks=False):
            directories.sort()
            for name in sorted(directories + files):
                path = os.path.join(current, name)
                relative = os.path.relpath(path, root).replace(os.sep, "/")
                write_entry(archive, path, relative, os.lstat(path))
        if external:
            path, relative = external
            details = os.stat(path)
            if not stat.S_ISREG(details.st_mode) or relative in archive.NameToInfo:
                raise ValueError("ZIP 外部文件不是普通文件或目标已经存在：" + relative)
            write_entry(archive, path, relative, details)
else:
    root = os.path.realpath(destination)
    os.makedirs(root, exist_ok=True)
    directories, links = [], []
    def contained(path):
        return os.path.commonpath([root, os.path.realpath(path)]) == root
    with zipfile.ZipFile(source) as archive:
        for entry in archive.infolist():
            name = entry.filename
            if name.startswith("/") or "\\" in name or ".." in name.split("/"):
                raise ValueError("ZIP 包含越界路径：" + name)
            path = os.path.join(root, name)
            if not contained(os.path.dirname(path)):
                raise ValueError("ZIP 父目录位于包外：" + name)
            mode = entry.external_attr >> 16
            if stat.S_ISLNK(mode):
                links.append((path, archive.read(entry).decode("utf-8")))
            elif entry.is_dir():
                os.makedirs(path, exist_ok=True)
                directories.append((path, stat.S_IMODE(mode)))
            else:
                if not contained(path):
                    raise ValueError("ZIP 文件位于包外：" + name)
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with archive.open(entry) as content, open(path, "wb") as output:
                    shutil.copyfileobj(content, output, 1024 * 1024)
                if mode:
                    os.chmod(path, stat.S_IMODE(mode))
        for path, target in links:
            if os.path.isabs(target) or not contained(os.path.join(os.path.dirname(path), target)):
                raise ValueError("ZIP 链接目标位于包外：" + path)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            os.symlink(target, path)
        for path, mode in reversed(directories):
            if mode:
                os.chmod(path, mode)
`

export function zipArguments(operation: 'create' | 'extract', source: string, destination: string,
  external?: { source: string; path: string }): string[] {
  if (external && (operation !== 'create' || external.path.includes('\\'))) throw new Error('ZIP 外部文件只支持包内相对路径')
  return ['-c', ZIP_SCRIPT, operation, source, destination, ...(external ? [external.source, safeRelative(external.path)] : [])]
}

export function zipCreate(directory: string, archive: string): void {
  mkdirSync(dirname(archive), { recursive: true })
  writeFileSync(archive, '', { mode: 0o600 }); chmodSync(archive, 0o600)
  if (!process.env.HEP_PYTHON) throw new Error('ZIP 打包需要先通过统一环境入口选择 HEP_PYTHON')
  run(process.env.HEP_PYTHON, zipArguments('create', directory, archive), { timeout: 0 })
}

export function zipExtract(archive: string, directory: string): void {
  if (!process.env.HEP_PYTHON) throw new Error('ZIP 解包需要先通过统一环境入口选择 HEP_PYTHON')
  run(process.env.HEP_PYTHON, zipArguments('extract', archive, directory), { timeout: 0 })
}

/** ZIP 外层安装入口复用同一解压代码；目标机只用已有的归档能力。 */
export function writeZipInstaller(directory: string, kind: 'platform' | 'agent'): void {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
  const install = kind === 'platform' ? '"$media/install/install.sh" "$@"' : `supplied=false
for argument in "$@"; do [ "$argument" != --prefix ] || supplied=true; done
if [ "$supplied" = false ]; then set -- --prefix "$PWD/$(basename -- "$archive" .zip)" "$@"; fi
"$media/standalone_agent_launcher" install "$@"`
  writeFileSync(join(directory, 'install.sh'), `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" != --archive ] || [ -z "\${2:-}" ]; then
  echo '用法：./install.sh --archive <安装包.zip> [安装参数]' >&2; exit 2
fi
archive=$(realpath -- "$2"); shift 2
case "$archive" in *.zip) ;; *) echo '安装介质须为ZIP文件' >&2; exit 2 ;; esac
media=$(mktemp -d)
trap 'rm -rf -- "$media"' EXIT
echo 'install: 正在解压ZIP安装介质' >&2
python=\${HEP_PYTHON:-$(command -v python3 || true)}
if [ -n "$python" ] && [ -x "$python" ]; then
  "$python" -c ${quote(ZIP_SCRIPT)} extract "$archive" "$media"
elif command -v unzip >/dev/null; then
  unzip -q "$archive" -d "$media"
else
  echo '请先使用系统已有ZIP解压功能解包，再运行包内安装入口；目标无需新增Node或Python运行时。' >&2; exit 2
fi
${install}
`, { mode: 0o755 })
  chmodSync(join(directory, 'install.sh'), 0o755)
}

export function defaultSkippedNames(): Set<string> {
  return new Set(['.git', 'node_modules', 'lib', '__pycache__', '.pytest_cache', 'dist', 'coverage', '.local'])
}

export function removeTree(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

export function relativePortable(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}
