import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { dataPath } from './asset-files.ts'
import { candidateFiles } from './candidate-files.ts'
import { nativeHarnessBundle, parseHarnessRuntime, readHarnessDeclaration, requiredBusinessPlugin,
  runtimeDependencyRoots } from './harness-runtime-config.ts'

export type DependencyTarget = { image: string; image_id: string; python_version: string; python_abi: string; os: string; libc: string; architecture: string }
export type DependencyMount = { source: string; target: string; read_only: true }
export type PreparedAssetDependencies = { status: 'ready' | 'pending'; reasons: string[]; mounts: DependencyMount[]; environment: Record<string, string>; target?: DependencyTarget; receipt?: Record<string, any> }

type Declaration = { kind: 'node' | 'python'; path: string; directory: string; files: { path: string; sha256: string }[] }
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const omitted = ['.venv', 'venv', '.local', '.hep', '.tmp', '.env']

export function staticPythonDependencyArray(projectSection: string): string | undefined {
  const opening = /(?:^|\n)\s*dependencies\s*=\s*\[/.exec(projectSection)
  if (!opening) return
  const start = opening.index + opening[0].length
  let quote = ''
  for (let index = start; index < projectSection.length; index++) {
    const char = projectSection[index]
    if (quote) {
      if (char === '\\' && quote === '"') index++
      else if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === ']') return projectSection.slice(start, index)
  }
}

function readNodeManifest(path: string) {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) { throw new Error(`无法读取依赖声明 ${path}：${error instanceof Error ? error.message : String(error)}`) }
}

export function runtimeNodeDependencyNames(pkg: Record<string, any>) {
  const dependencies = Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })
    .filter(([name, range]) => !name.startsWith('@deepseek-ai/') && (typeof range !== 'string' || !range.startsWith('link:')))
    .map(([name]) => name)
  // Web 客户端的 React 由原生 ModuleLoader 提供，原生包的对等版本由 DSH 锁核对。
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter(name => !pkg.peerDependenciesMeta?.[name]?.optional
    && !(name === 'react' && pkg.dsh?.client?.platform === 'web') && !name.startsWith('@deepseek-ai/'))
  return [...new Set([...dependencies, ...peers])]
}

function declarations(candidate: string, rootExclusions: string[]) {
  const text = readFileSync(dataPath(candidate, 'harness.yaml'), 'utf8')
  const harness = readHarnessDeclaration(text)
  const runtime = parseHarnessRuntime(text)
  const roots = runtimeDependencyRoots(harness.schema_version, harness.loadable_assets?.profile, runtime?.project_workspace?.path)
  const files = candidateFiles(candidate, omitted, rootExclusions).filter(path => roots.some(root => path.startsWith(root + '/')))
  const folders = new Map<string, string[]>()
  for (const path of files) if (/\/(?:package\.json|requirements(?:[-_.][A-Za-z0-9_-]+)?\.txt|pyproject\.toml)$/.test(path)) {
    const directory = dirname(path), names = folders.get(directory) ?? []; names.push(path); folders.set(directory, names)
  }
  const result = [...folders].flatMap(([directory, names]) => [
    nodeDeclaration(candidate, directory, names),
    pythonDeclaration(candidate, directory, names),
  ].filter(item => item !== undefined))
  return { items: result.sort((a, b) => a.path.localeCompare(b.path)), plugins: nativeHarnessBundle(harness.loadable_assets?.profile) + '/plugins' }
}

function lockDeclaration(candidate: string, kind: Declaration['kind'], directory: string, path: string, lock?: string): Declaration {
  const files = [path, ...(lock && lock !== path ? [lock] : [])]
    .map(path => ({ path, sha256: hash(readFileSync(dataPath(candidate, path))) }))
  return { kind, path, directory, files }
}

function nodeDeclaration(candidate: string, directory: string, files: string[]) {
  const path = files.find(path => path.endsWith('/package.json'))
  if (!path || !runtimeNodeDependencyNames(readNodeManifest(dataPath(candidate, path))).length) return
  const lock = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json'].map(name => `${directory}/${name}`)
    .find(path => existsSync(dataPath(candidate, path)))
  return lockDeclaration(candidate, 'node', directory, path, lock)
}

function pythonDeclaration(candidate: string, directory: string, files: string[]) {
  const python = files.filter(path => !path.endsWith('/package.json')).sort()
  const lock = `${directory}/requirements.lock.txt`
  const project = python.find(path => path.endsWith('/pyproject.toml'))
  const requirements = python.find(path => path.endsWith('/requirements.txt'))
  const path = project ?? requirements ?? python.find(path => path !== lock) ?? python[0]
  if (!path) return
  return lockDeclaration(candidate, 'python', directory, path, existsSync(dataPath(candidate, lock)) ? lock : undefined)
}
function declarationHash(items: Declaration[]) { return hash(JSON.stringify(items)) }

function pythonRequirements(candidate: string, item: Declaration) {
  const text = readFileSync(dataPath(candidate, item.path), 'utf8')
  let lines: string[]
  if (item.path.endsWith('.toml')) {
    const project = /(?:^|\n)\s*\[project\]\s*\n([\s\S]*?)(?=\n\s*\[|$)/.exec(text)?.[1] ?? ''
    const list = staticPythonDependencyArray(project)
    if (list === undefined) throw new Error('Python 项目没有静态 dependencies，需先声明明确的业务依赖')
    lines = [...list.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'/g)].map(match => match[1] ?? match[2])
  } else lines = text.split(/\r?\n/).map(line => line.replace(/\s+--hash=sha256:[a-f0-9]{64}/g, '').trim()).filter(line => line && !line.startsWith('#'))
  if (lines.some(line => !/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\[[A-Za-z0-9_,.-]+\])?(?:\s*[<>=!~].*)?$/.test(line) || /(?:https?:|git\+|file:|\s@\s|--)/.test(line))) throw new Error('Python 依赖含本地、VCS、URL 或安装选项；请先提供包索引版本声明')
  return lines.join('\n') + '\n'
}

function pluginManifestForDeclaration(candidate: string, plugins: string, path: string) {
  if (!path.startsWith(plugins + '/')) return
  const [plugin, child] = path.slice(plugins.length + 1).split('/')
  if (!child) return
  const file = dataPath(candidate, `${plugins}/${plugin}/package.json`)
  return existsSync(file) ? { file, manifest: readNodeManifest(file) } : undefined
}

export function readAssetDependencyDeclarations(candidate: string, rootExclusions: string[]) {
  const { items: declarationsFound, plugins } = declarations(candidate, rootExclusions)
  if (!declarationsFound.length) return undefined
  const entries = declarationsFound.map(item => {
    const plugin = pluginManifestForDeclaration(candidate, plugins, item.path)
    return {
      path: item.path,
      manifest: item.kind === 'node' ? readNodeManifest(dataPath(candidate, item.path)) : undefined,
      requirements: item.kind === 'python' ? pythonRequirements(candidate, item).trim().split('\n').filter(Boolean) : [],
      optionalPlugin: Boolean(plugin && !requiredBusinessPlugin(plugin.manifest, plugin.file)),
    }
  })
  return { entries, receipt: { declarations_sha256: declarationHash(declarationsFound) } }
}

export function assetDependencyFailure(experimentId: string, error: unknown): string {
  return `业务来源 ${experimentId} 的标准 Runtime 依赖检查失败：${error instanceof Error ? error.message : String(error)}`
}
