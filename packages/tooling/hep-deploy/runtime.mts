import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bundledGlibcWarnings, copyTree, run } from './fsutil.mts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { bundlePaths, installedDshCli, installedDshRoot, installedGitDirectory, installedToolBin } from './bundle-layout.mts'
import type { Arch } from './manifest.mts'

export interface InstalledRuntime {
  node: string
  pnpm?: string
  git?: string
  dsh?: string
  python: string
  versions: Record<string, string>
  warnings: string[]
  env: NodeJS.ProcessEnv
}

export function ensureDshScopeLink(dshRoot: string): void {
  const scope = join(dshRoot, 'packages', 'core', 'scope')
  const link = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-scope')
  if (!existsSync(scope) || existsSync(link)) return
  mkdirSync(join(dshRoot, 'node_modules', '@deepseek-ai'), { recursive: true })
  symlinkSync('../../packages/core/scope', link, 'dir')
}

function firstFile(directory: string, suffix: string): string | undefined {
  if (!existsSync(directory)) return undefined
  return readdirSync(directory).sort().map(name => join(directory, name)).find(path => path.endsWith(suffix))
}

function toolVersion(command: string, args: string[], env: NodeJS.ProcessEnv | undefined, warnings: string[]): string {
  try { return run(command, args, { env }).trim() || 'unknown' }
  catch (error) { warnings.push(`版本信息不可读取：${error instanceof Error ? error.message : String(error)}`); return 'unknown' }
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

function writeInstalledRuntimeWrappers(bin: string, prefix: string, dataRoot: string, assistantHome: string) {
  const envFile = join(bin, 'hep-env.sh')
  const lines = [
    '# 由安装器生成；路径随程序目录移动，启动地址由数据工作区维护。',
    `if [ -z "\${HEP_ROOT:-}" ] || [ ! -f "\$HEP_ROOT/${installedToolBin}/hep-env.sh" ]; then HEP_ROOT=${shellQuote(prefix)}; fi`,
    'export HEP_ROOT',
    `export HARNESS_PROGRAM_ROOT=\${HEP_ROOT:-${shellQuote(prefix)}}`,
    `export HARNESS_ASSET_ROOT=\${HARNESS_ASSET_ROOT:-${shellQuote(dataRoot)}}`,
    `export HARNESS_MANAGER_DSH_HOME=${shellQuote(assistantHome)}`,
    'export HEP_NODE=${HEP_NODE:-${HARNESS_NODE:-"$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/node/bin/node"}}',
    'case "$HEP_NODE" in /*) ;; *) HEP_NODE="$PWD/$HEP_NODE" ;; esac',
    'export HARNESS_NODE="$HEP_NODE"',
    '. "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/interpreters.sh"',
    'hep_interpreter_compatible node "$HEP_NODE" || { echo "hep-env: HEP_NODE 需要可执行的 Node.js ^24.22.3 || >=26.13.1：$HEP_NODE" >&2; return 2; }',
    'export HEP_PNPM=${HEP_PNPM:-"$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/pnpm/bin/pnpm"}',
    'export HEP_ENV_ACTIVE=1',
    'export HEP_ENV_VERSION=1',
    `export HEP_DSH="$HARNESS_PROGRAM_ROOT/${installedDshCli}"`,
    'export HEP_OFFLINE=1',
    'if [ "${hep_installed_tool_scope:-all}" != --node-only ]; then',
    'export HEP_PYTHON=${HEP_PYTHON:-${HARNESS_PYTHON:-"$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/bin/python3"}}',
    'case "$HEP_PYTHON" in /*) ;; *) HEP_PYTHON="$PWD/$HEP_PYTHON" ;; esac',
    'export HARNESS_PYTHON="$HEP_PYTHON"',
    'export HEP_LFX_PYTHON=${HEP_LFX_PYTHON:-"$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/bin/python3"}',
    'hep_interpreter_compatible python3 "$HEP_PYTHON" || { echo "hep-env: HEP_PYTHON 需要可执行的 Python 3.10+：$HEP_PYTHON" >&2; return 2; }',
    'if [ "$HEP_PYTHON" = "$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/bin/python3" ]; then',
    '  export PYTHONHOME="$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python"',
    '  export PYTHONPATH="$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python-site${PYTHONPATH:+:$PYTHONPATH}"',
    'else',
    '  unset PYTHONHOME PYTHONPATH',
    'fi',
    'export LD_LIBRARY_PATH="$HARNESS_PROGRAM_ROOT/.hep/toolchain/installed/python/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
    'fi',
    'export PATH="$(dirname -- "$HEP_NODE")${HEP_PYTHON:+:$(dirname -- "$HEP_PYTHON")}:$(dirname -- "$HEP_PNPM"):$HARNESS_PROGRAM_ROOT/' + installedGitDirectory + ':$HARNESS_PROGRAM_ROOT/' + installedToolBin + ':$PATH"',
    'hash -r 2>/dev/null || :',
    '. "$HARNESS_PROGRAM_ROOT/packages/tooling/hep-deploy/platform-support/runtime-env.sh" "${hep_installed_tool_scope:-all}" || return 2',
    'if [ -n "${BASH_VERSION:-}" ]; then hep_env_proxy "$@" || return 2; else hep_env_proxy --inherit || return 2; fi',
  ]
  writeFileSync(envFile, lines.join('\n') + '\n', { mode: 0o644 })

  const dshPath = join(bin, 'dsh')
  const dshWrapper = `#!/bin/sh
BASE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
HEP_ROOT=$(CDPATH= cd -- "$BASE/../../../.." && pwd)
. "$BASE/hep-env.sh" --inherit
exec "$HEP_NODE" "$HEP_DSH" "$@"
`
  writeFileSync(dshPath, dshWrapper, { mode: 0o755 })
  const startWrapper = `#!/bin/sh
BASE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$BASE/../../../../packages/tooling/hep-deploy/platform-support/dsh-platform" start "$@"
`
  writeFileSync(join(bin, 'hep-start'), startWrapper, { mode: 0o755 })
  chmodSync(dshPath, 0o755)
}

function installOfflineNode(offline: string, runtime: string) {
  const nodeDirectory = join(runtime, 'node')
  const nodeArchive = firstFile(join(offline, 'node'), '.tar.xz')
  if (nodeArchive) {
    mkdirSync(nodeDirectory, { recursive: true })
    run('tar', ['-xJf', nodeArchive, '-C', nodeDirectory, '--strip-components=1'], { timeout: 0 })
  } else if (existsSync(join(offline, 'node', 'bin', 'node'))) {
    copyTree(join(offline, 'node'), nodeDirectory)
  } else {
    throw new Error('安装包缺少 Node.js ^24.22.3 || >=26.13.1 运行时')
  }
  const node = join(nodeDirectory, 'bin', 'node')
  if (!existsSync(node)) throw new Error('包内 Node 运行时缺少 bin/node')
  return node
}

function installOfflinePnpm(offline: string, runtime: string) {
  let pnpm: string | undefined
  if (existsSync(join(offline, 'pnpm'))) {
    copyTree(join(offline, 'pnpm'), join(runtime, 'pnpm'))
    pnpm = join(runtime, 'pnpm', 'bin', 'pnpm')
    // npm 全局前缀中的 bin 可能被资源收集器解引用；从包声明重建可迁移入口。
    const packageRoot = join(runtime, 'pnpm/lib/node_modules/pnpm')
    const packageJson = join(packageRoot, 'package.json')
    if (existsSync(packageJson)) {
      const pkg = JSON.parse(readFileSync(packageJson, 'utf8'))
      const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pnpm
      if (!entry || !existsSync(join(packageRoot, entry))) throw Error('离线 pnpm 包缺少 package.json 声明的运行入口')
      mkdirSync(dirname(pnpm), { recursive: true })
      writeFileSync(pnpm, `#!/bin/sh\nBASE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$BASE/../../node/bin/node" "$BASE/../lib/node_modules/pnpm/${entry}" "$@"\n`, { mode: 0o755 })
    }
    if (existsSync(pnpm)) chmodSync(pnpm, 0o755)
  }
  if (!pnpm || !existsSync(pnpm)) {
    throw new Error('安装包缺少可用的 pnpm')
  }
  return pnpm
}

function installOfflinePython(offline: string, runtime: string) {
  let python = ''
  const portable = join(offline, 'python')
  const pythonTar = firstFile(portable, '.tar.gz')
  if (pythonTar) {
    mkdirSync(join(runtime, 'python'), { recursive: true })
    run('tar', ['-xzf', pythonTar, '-C', join(runtime, 'python'), '--strip-components=1'], { timeout: 0 })
    python = join(runtime, 'python', 'bin', 'python3')
  } else if (existsSync(join(portable, 'bin', 'python3'))) {
    copyTree(portable, join(runtime, 'python'))
    python = join(runtime, 'python', 'bin', 'python3')
  }
  if (!python || !existsSync(python)) throw new Error('安装包缺少可移植 Python 3.10+')
  const warnings = bundledGlibcWarnings(join(runtime, 'python'))
  const pythonSite = existsSync(join(portable, 'site')) ? join(portable, 'site') : join(runtime, 'python/site')
  const pythonPath = join(runtime, 'python-site')
  if (existsSync(pythonSite)) copyTree(pythonSite, pythonPath)
  return { python, pythonPath, warnings }
}

export function installRuntime(bundle: string, prefix: string, dataRoot: string, arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64'): InstalledRuntime {
  const offline = join(bundle, bundlePaths.offline)
  const runtime = join(prefix, '.hep/toolchain/installed')
  const bin = join(prefix, installedToolBin)
  mkdirSync(runtime, { recursive: true })
  mkdirSync(bin, { recursive: true })
  const warnings: string[] = []

  const node = installOfflineNode(offline, runtime)
  const pnpm = installOfflinePnpm(offline, runtime)

  let git: string | undefined
  if (existsSync(join(offline, 'git'))) {
    const directory = join(prefix, installedGitDirectory)
    copyTree(join(offline, 'git'), directory)
    git = join(directory, 'git')
    if (existsSync(git)) chmodSync(git, 0o755)
  }
  if (!git) throw new Error('安装包缺少可执行的 Git 客户端')
  const gitVersion = toolVersion(git, ['--version'], undefined, warnings)

  let dsh: string | undefined
  if (existsSync(join(offline, 'dsh'))) {
    const destination = join(prefix, installedDshRoot)
    copyTree(join(offline, 'dsh'), destination)
    ensureDshScopeLink(destination)
    const candidate = join(prefix, installedDshCli)
    if (existsSync(candidate)) {
      const verifier = new URL('../../runtime/hep-business-runtime/adapter/dsh-native-prebuilds.mjs', import.meta.url)
      run(node, ['--input-type=module', '--eval', `
        import { assertDshNativePrebuilds } from ${JSON.stringify(verifier.href)};
        const [dshRoot, arch] = process.argv.slice(1);
        assertDshNativePrebuilds(dshRoot, arch, { load: true });
      `, '--', destination, arch])
      dsh = candidate
    }
  }
  if (!dsh) throw new Error('安装包缺少已构建的 DSH CLI')
  if (existsSync(join(offline, 'standard-node'))) copyTree(join(offline, 'standard-node'), join(runtime, 'standard-node'))

  const { python, warnings: pythonWarnings } = installOfflinePython(offline, runtime)
  warnings.push(...pythonWarnings)
  const env = installedRuntimeEnvironment(prefix, dataRoot)
  writeInstalledRuntimeWrappers(bin, prefix, dataRoot, env.HARNESS_MANAGER_DSH_HOME!)
  const versions: Record<string, string> = {
    node: toolVersion(node, ['--version'], undefined, warnings),
    python: toolVersion(python, ['--version'], env, warnings),
  }
  if (pnpm) versions.pnpm = toolVersion(pnpm, ['--version'], env, warnings)
  versions.git = gitVersion
  if (dsh) versions.dsh = toolVersion(node, [dsh, '--version'], env, warnings)
  return { node, pnpm, git, dsh, python, versions, warnings, env }
}

export function installedRuntimeEnvironment(prefix: string, dataRoot: string): NodeJS.ProcessEnv {
  const runtime = join(prefix, '.hep/toolchain/installed')
  const bin = join(prefix, installedToolBin)
  const node = join(runtime, 'node/bin/node')
  const pnpm = join(runtime, 'pnpm/bin/pnpm')
  const git = join(prefix, installedGitDirectory, 'git')
  const dsh = join(prefix, installedDshCli)
  const python = join(runtime, 'python/bin/python3')
  const pythonPath = join(runtime, 'python-site')
  for (const path of [node, pnpm, git, dsh, python]) {
    if (!existsSync(path)) throw new Error(`随包运行时文件不存在：${path}`)
  }
  const pathParts = [dirname(node), dirname(pnpm), dirname(git), dirname(python), bin]
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESS_PROGRAM_ROOT: prefix,
    HARNESS_ASSET_ROOT: dataRoot,
    HARNESS_MANAGER_DSH_HOME: managerHome(dataRoot, { ...process.env, HARNESS_MANAGER_DSH_HOME: undefined }),
    HARNESS_PYTHON: python,
    HEP_NODE: node,
    HARNESS_NODE: node,
    HEP_PYTHON: python,
    HEP_LFX_PYTHON: python,
    HEP_PNPM: pnpm,
    HEP_ENV_ACTIVE: '1',
    HEP_ENV_VERSION: '1',
    HEP_OFFLINE: '1',
    PYTHONHOME: join(runtime, 'python'),
    LD_LIBRARY_PATH: [join(runtime, 'python', 'lib'), process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
    PATH: [...pathParts, process.env.PATH || ''].join(':'),
  }
  env.HEP_DSH = dsh
  env.PYTHONPATH = [pythonPath, process.env.PYTHONPATH].filter(Boolean).join(':')
  return env
}
