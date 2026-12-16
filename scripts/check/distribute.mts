import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { pnpmInstalledLockMatches } from '../../packages/tooling/hep-deploy/build/pnpm-lock.mts'
import { createWorkspaceOperation, workspaceLocalPath } from '../../packages/host/hep-context/contracts/paths.ts'
import { lfxPythonModuleValidator, lfxRuntimeResourcePath } from '../../packages/host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { nativePlugins, platformSupportSources, pluginCatalogSourcePath, programPluginCatalogFile,
  readProgramPluginCatalog } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import type { build as esbuild, Metafile } from '../../packages/tooling/hep-deploy/platform-support/plugin/node_modules/esbuild/lib/main.js'

const program = fileURLToPath(new URL('../../', import.meta.url))
const checks = 'scripts/check'
const plugin = 'packages/tooling/hep-deploy/platform-support/plugin'
const pluginLock = `${plugin}/pnpm-lock.yaml`
const checkerLock = `${checks}/pnpm-lock.yaml`
const moduleRoot = join(program, checks, 'node_modules')
const requirePlugin = createRequire(join(program, plugin, 'package.json'))
const manifest = JSON.parse(readFileSync(join(program, checks, 'package.json'), 'utf8')) as { version: string }

function copy(source: string, target: string) {
  mkdirSync(dirname(target), { recursive: true })
  cpSync(source, target, { recursive: true, verbatimSymlinks: true })
}

type PublicEntry = { source: string; output: string; directory: string; package: string }

function packageName(specifier: string) {
  const [scope, name] = specifier.split('/')
  return scope.startsWith('@') ? `${scope}/${name}` : scope
}

function publishedWorkspace(programRoot: string) {
  const packages = new Map(Object.entries(readProgramPluginCatalog(programRoot).packages))
  const exports = new Map<string, PublicEntry>()
  for (const node of nativePlugins(programRoot)) {
    for (const entry of node.entries) {
      exports.set(node.package + entry.key.slice(1), { ...entry, package: node.package, directory: node.directory })
    }
    for (const entry of node.sourceContracts) {
      exports.set(node.package + entry.key.slice(1), { source: entry.source, output: entry.source,
        package: node.package, directory: node.directory })
    }
  }
  for (const entry of platformSupportSources(programRoot)) {
    if (entry.forward) continue
    exports.set(entry.specifier, { source: relative(programRoot, entry.source), output: `${plugin}/lib/${entry.entry}.js`,
      directory: plugin, package: packageName(entry.specifier) })
  }
  return { packages, exports }
}

type DependencyGraph = { files: Set<string>; packages: Map<string, string>; outputs: Map<string, PublicEntry>; npm: Set<string> }
type WorkspaceExports = ReturnType<typeof publishedWorkspace>

function collectExternal(source: string, path: string, registered: WorkspaceExports, graph: DependencyGraph, pending: Set<string>) {
  const entry = registered.exports.get(path)
  if (entry) {
    if (!graph.outputs.has(entry.output)) pending.add(entry.source)
    graph.outputs.set(entry.output, entry)
    graph.packages.set(entry.package, entry.directory)
    graph.files.add(`${entry.directory}/package.json`)
    return
  }
  const name = packageName(path)
  if (registered.packages.has(name)) throw Error(`检查器只能依赖工作区包的公开 Node 入口：${source} → ${path}`)
  if (source.startsWith(checks + '/')) return
  if (!source.startsWith(plugin + '/') && !source.startsWith('packages/')) throw Error(`检查器外部依赖没有发布目录：${source} → ${path}`)
  graph.npm.add(name)
}

function inspectImports(inputs: Metafile['inputs'], registered: WorkspaceExports, graph: DependencyGraph) {
  const pending = new Set<string>()
  for (const [source, input] of Object.entries(inputs)) {
    graph.files.add(source)
    for (const { path, external } of input.imports) {
      if (external && !isBuiltin(path)) collectExternal(source, path, registered, graph, pending)
    }
  }
  return [...pending]
}

const distributionBuild = { bundle: true, packages: 'external', platform: 'node', target: 'node24', format: 'esm', legalComments: 'none' } as const

export async function dependencyGraph(programRoot: string, build: typeof esbuild) {
  const catalog = programPluginCatalogFile(programRoot)
  if (!catalog) throw Error(`缺少插件目录：${programRoot}`)
  const catalogPath = relative(programRoot, catalog)
  const files = new Set([catalogPath])
  if (catalogPath === pluginCatalogSourcePath) files.add('packages/host/hep-context/package.json')
  const registered = publishedWorkspace(programRoot)
  const graph: DependencyGraph = { files, packages: new Map(), outputs: new Map(), npm: new Set() }
  let entryPoints = [`${checks}/runner.mts`]
  while (entryPoints.length) {
    const { metafile } = await build({ ...distributionBuild, absWorkingDir: programRoot, entryPoints, outdir: '.hep-check-build',
      write: false, metafile: true })
    entryPoints = inspectImports(metafile.inputs, registered, graph)
  }
  if (graph.files.has(`${checks}/lfx-python.mts`)) {
    graph.files.add('packages/host/hep-mcp/package.json')
    graph.files.add(join(lfxRuntimeResourcePath, lfxPythonModuleValidator))
  }
  return graph
}

async function materializeWorkspace(root: string, build: typeof esbuild, graph: DependencyGraph) {
  for (const { source, output } of graph.outputs.values()) {
    if (source !== output) await build({ ...distributionBuild, absWorkingDir: root, entryPoints: [source], outfile: join(root, output) })
  }
  const modules = join(root, 'node_modules')
  for (const [name, directory] of graph.packages) {
    const location = join(modules, name)
    mkdirSync(dirname(location), { recursive: true })
    symlinkSync(relative(dirname(location), join(root, directory)), location, 'dir')
  }
  if (!graph.packages.size) return
  for (const name of graph.npm) {
    const location = join(modules, name)
    mkdirSync(dirname(location), { recursive: true })
    symlinkSync(relative(dirname(location), join(root, plugin, 'node_modules', name)), location, 'dir')
  }
}

function pnpmLinks(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    if (entry.isSymbolicLink()) return [path]
    return entry.isDirectory() && entry.name.startsWith('@') ? pnpmLinks(path) : []
  })
}

function copyPluginDependencies(root: string, dependencies: Set<string>) {
  if (!dependencies.size) return
  const modules = realpathSync(join(program, plugin, 'node_modules'))
  const target = join(root, plugin, 'node_modules')
  if (!pnpmInstalledLockMatches(readFileSync(join(root, pluginLock), 'utf8'),
    readFileSync(join(modules, '.pnpm/lock.yaml'), 'utf8'), requirePlugin('js-yaml').load)) {
    throw Error('平台插件已安装依赖与仓库锁不一致，请按仓库锁准备检查器依赖')
  }
  const packages = new Set<string>()
  function visit(link: string) {
    const raw = readlinkSync(link)
    const resolved = resolve(dirname(link), raw)
    const [store, locator, directory] = relative(modules, resolved).split(sep)
    if (isAbsolute(raw) || store !== '.pnpm' || !locator || directory !== 'node_modules' || realpathSync(link) !== resolved) {
      throw Error(`检查器依赖必须来自同一 pnpm 安装：${relative(modules, link)}`)
    }
    const path = join(store, locator)
    if (packages.has(path)) return
    packages.add(path)
    pnpmLinks(join(modules, path, directory)).forEach(visit)
  }
  for (const name of dependencies) visit(join(modules, name))
  for (const path of packages) copy(join(modules, path), join(target, path))
  for (const name of dependencies) copy(join(modules, name), join(target, name))
}

function copyOptionalTools(root: string) {
  const source = workspaceLocalPath(program, 'check-tools'), destination = workspaceLocalPath(root, 'check-tools')
  for (const name of ['gitleaks', 'quality/bin/ruff']) {
    const file = join(source, name)
    if (existsSync(file)) copy(realpathSync(file), join(destination, name))
  }
  const library = join(source, 'quality/lib')
  if (!existsSync(library)) return
  const installed = readdirSync(library).map(name => join(library, name, 'site-packages/vulture')).find(existsSync)
  if (!installed) return
  const sitePackages = dirname(installed)
  for (const name of ['vulture', 'tomli']) {
    const module = join(sitePackages, name)
    if (existsSync(module)) copy(realpathSync(module), join(destination, 'quality', name))
  }
  const script = join(destination, 'quality/bin/vulture')
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, `#!/bin/sh
base="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"
exec "\${HEP_PYTHON:-python3}" -I -c 'import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); runpy.run_module("vulture",run_name="__main__")' "$base" "$@"
`, { mode: 0o755 })
}

function writeLauncher(root: string) {
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'hep-check'), `#!/usr/bin/env bash
set -euo pipefail
root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"
HARNESS_PROGRAM_ROOT="$root"
. "$root/packages/tooling/hep-deploy/platform-support/interpreters.sh"
node="\${HEP_NODE:-$(hep_find_interpreter node || true)}"
if ! hep_interpreter_compatible node "$node"; then
  echo 'hep-check 需要 Node.js ^24.22.3 || >=26.13.1' >&2
  exit 2
fi
exec "$node" "$root/scripts/check/runner.mts" "$@"
`, { mode: 0o755 })
}

async function distribute(target: string) {
  if (existsSync(target)) throw Error(`输出目录已存在：${target}`)
  const sourceCommit = execFileSync('git', ['-C', program, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const { build } = requirePlugin('esbuild') as { build: typeof esbuild }
  const graph = await dependencyGraph(program, build)
  const assets = readdirSync(join(program, checks)).filter(name => name.endsWith('.toml') || name.endsWith('.json') || name.endsWith('.yaml'))
  const files = [...new Set([...graph.files, ...assets.map(name => join(checks, name)), pluginLock, 'packages/tooling/hep-deploy/platform-support/interpreters.sh'])]
  const inputs = [...files, `${checks}/distribute.mts`, `${plugin}/package.json`,
    ...['paths', 'plugin-catalog', 'program-io', 'strict-json'].map(name => `packages/host/hep-context/contracts/${name}.ts`)]
  // 依赖图从当前检出解析，发布字节固定取同一 Git 提交。
  const changed = execFileSync('git', ['-C', program, 'diff', '--name-only', sourceCommit, '--', ...inputs], { encoding: 'utf8' })
  const untracked = execFileSync('git', ['-C', program, 'ls-files', '--others', '--exclude-standard', '--', ...inputs], { encoding: 'utf8' })
  if (changed.trim() || untracked.trim()) throw Error('检查器输入有未提交改动，无法与版本来源对应')
  for (const file of files) {
    if (!lstatSync(join(program, file)).isFile()) throw Error(`检查器源码须为 Git 普通文件：${file}`)
  }
  const source = execFileSync('git', ['-C', program, 'archive', sourceCommit, '--', ...files], { maxBuffer: 32 * 1024 * 1024 })
  mkdirSync(dirname(target), { recursive: true })
  const temporary = createWorkspaceOperation(program, 'check-distribution', dirname(target))
  try {
    execFileSync('tar', ['-xf', '-', '-C', temporary], { input: source })
    const checkerModules = realpathSync(moduleRoot)
    if (!pnpmInstalledLockMatches(readFileSync(join(temporary, checkerLock), 'utf8'),
      readFileSync(join(checkerModules, '.pnpm/lock.yaml'), 'utf8'), requirePlugin('js-yaml').load)) {
      throw Error('检查器已安装依赖与仓库锁不一致，请按仓库锁准备检查器依赖')
    }
    copy(checkerModules, join(temporary, checks, 'node_modules'))
    copyPluginDependencies(temporary, graph.npm)
    await materializeWorkspace(temporary, build, graph)
    copyOptionalTools(temporary)
    writeLauncher(temporary)
    const metadata = { kind: 'hep-check', schemaVersion: 1, version: manifest.version, sourceCommit }
    writeFileSync(join(temporary, 'release.json'), JSON.stringify(metadata, null, 2) + '\n')
    execFileSync(join(temporary, 'bin/hep-check'), ['--version'], {
      cwd: temporary, env: { ...process.env, HEP_NODE: process.execPath, NODE_PATH: '', NODE_OPTIONS: '' },
    })
    if (lstatSync(target, { throwIfNoEntry: false })) throw Error(`输出目录已存在：${target}`)
    renameSync(temporary, target)
    return metadata
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const args = parseArgs({ options: { 'out-dir': { type: 'string' }, archive: { type: 'string' } } }).values
  if (!args['out-dir']) throw Error('用法：node scripts/check/distribute.mts --out-dir DIR [--archive FILE]')
  const target = resolve(args['out-dir'])
  const info = await distribute(target)
  if (args.archive) {
    const archive = resolve(args.archive)
    const staging = createWorkspaceOperation(program, 'check-distribution', dirname(archive))
    const temporary = join(staging, 'checker.tar.gz')
    try {
      execFileSync('tar', ['-czf', temporary, '-C', target, '.'])
      renameSync(temporary, archive)
    } finally { rmSync(staging, { recursive: true, force: true }) }
  }
  console.log(JSON.stringify(info))
}
