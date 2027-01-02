import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { assertCandidateFile, assertCandidatePath, harnessRelativePath } from '@harness-engineering-platform/hep-assets/candidate-path'
import { readHarnessDeclaration } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import type { NativeStandalonePaths } from './source.mts'

type Entry = Record<string, any>
type ArtifactPath = (path: string) => string | undefined
const nativeHome = '/var/lib/dsh/'
const bundlesFromDsh = new Set(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-sdk-app', '@deepseek-ai/dsh-experimental-schedule-bundle'])
const pinnedGitHub = /^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9a-f]{40}$/i
const cordisSchema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: type => ({ type }) }))

function* enabledEntries(document: unknown): Generator<Entry> {
  const pending = [document], seen = new Set<object>()
  while (pending.length) {
    const node = pending.pop()
    if (!node || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    if (Array.isArray(node)) pending.push(...node)
    else if ((node as Entry).disabled !== true) {
      yield node as Entry
      pending.push(...Object.values(node))
    }
  }
}

function localReference(value: unknown, root: string, home: string, parent: string) {
  if (typeof value !== 'string') return undefined
  const path = value.startsWith('file:') ? fileURLToPath(value) : value
  if (path.startsWith(nativeHome)) return join(home, path.slice(nativeHome.length))
  if (path.startsWith('./') || path.startsWith('../')) return relative(root, resolve(root, parent, path))
}

function checkBuildInput(root: string, packageRoot: string, input: unknown) {
  if (typeof input !== 'string' || !input || input.split('/').includes('..') || input.startsWith('/')) {
    throw Error('业务插件构建输入越界：' + packageRoot)
  }
  const path = join(packageRoot, input)
  if (lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory()) assertCandidatePath(root, path, true)
  else assertCandidateFile(root, path)
}

function declaredOutput(root: string, plugins: string, path: string) {
  if (!path.startsWith(plugins + sep)) return false
  const parts = relative(plugins, path).split(sep)
  for (let length = 1; length < parts.length; length++) {
    const packageRoot = join(plugins, ...parts.slice(0, length))
    const manifest = join(packageRoot, 'package.json')
    if (!existsSync(join(root, manifest))) continue
    const recipe = JSON.parse(readFileSync(assertCandidatePath(root, manifest), 'utf8'))?.hep?.build
    if (!Array.isArray(recipe?.outputs) || !recipe.outputs.includes(relative(packageRoot, path))) continue
    if (!Array.isArray(recipe.inputs) || !recipe.inputs.length) throw Error('业务插件缺少可核对的构建输入：' + manifest)
    for (const input of recipe.inputs) checkBuildInput(root, packageRoot, input)
    return true
  }
  return false
}

function wiringFile(root: string, path: string, artifactPath?: ArtifactPath, assertFile = assertCandidatePath) {
  const artifact = artifactPath?.(harnessRelativePath(path))
  return artifact ? assertFile(dirname(artifact), basename(artifact)) : assertFile(root, path)
}

function readPatch(root: string, path: string, artifactPath?: ArtifactPath): unknown[] {
  const file = wiringFile(root, path, artifactPath)
  const content = readFileSync(file, 'utf8')
  let document: unknown
  try { document = load(content, { schema: cordisSchema }) }
  catch { throw new Error('原生装配 YAML 无法解析：' + path) }
  if (!Array.isArray(document)) throw Error('装配 YAML 须为序列：' + path)
  return document
}

function recordPreset(entry: Entry, path: string, ids: Set<string>) {
  if (entry.name !== '@deepseek-ai/dsh-agent-preset') return
  const id = entry.config?.id
  if (typeof id !== 'string' || !id || ids.has(id)) throw Error('原生 Preset 缺少唯一静态 ID：' + path)
  ids.add(id)
}

function verifyEntryFiles(root: string, native: NativeStandalonePaths, file: string, entry: Entry, pending: string[], files: Set<string>, artifactPath?: ArtifactPath) {
  const name = localReference(entry.name, root, native.home, dirname(file))
  if (name) {
    if (artifactPath?.(name) || lstatSync(join(root, name), { throwIfNoEntry: false }) || !declaredOutput(root, native.plugins, name)) {
      wiringFile(root, name, artifactPath, assertCandidateFile)
    }
    files.add(name)
  }
  if (entry.name === 'cordis:include') {
    const include = localReference(entry.config?.path, root, native.home, dirname(file))
    if (include) pending.push(include)
  }
}

function recordPluginResources(root: string, native: NativeStandalonePaths, file: string, entry: Entry, files: Set<string>, artifactPath?: ArtifactPath) {
  for (const value of Object.values(entry).flat()) {
    if (typeof value === 'string' && value.startsWith('file:') && !value.startsWith(`file://${nativeHome}`)) continue
    const path = localReference(value, root, native.home, dirname(file))
    if (path?.startsWith(native.plugins + sep)
      && (artifactPath?.(path) || lstatSync(join(root, path), { throwIfNoEntry: false }))) files.add(path)
  }
}

function verifyModules(root: string, native: NativeStandalonePaths, pending: string[], artifactPath?: ArtifactPath) {
  const visited = new Set<string>(), ids = new Set<string>(), files = new Set<string>(), names = new Set<string>()
  while (pending.length) {
    const file = pending.pop()!
    if (visited.has(file)) continue
    visited.add(file)
    files.add(file)
    for (const entry of enabledEntries(readPatch(root, file, artifactPath))) {
      if (typeof entry.name === 'string') names.add(entry.name)
      recordPreset(entry, file, ids)
      verifyEntryFiles(root, native, file, entry, pending, files, artifactPath)
      recordPluginResources(root, native, file, entry, files, artifactPath)
    }
  }
  return { ids, files, names }
}

function verifyExternalBundles(root: string, native: NativeStandalonePaths, names: string[], dependencies: Entry, local: string, artifactPath?: ArtifactPath) {
  if (new Set(names).size !== names.length || names.some(name => typeof name !== 'string' || !name)) {
    throw Error('原生 Profile Bundle 不得重复注册或缺少有效名称')
  }
  const patches: string[] = []
  for (const name of names) {
    if (bundlesFromDsh.has(name) || name === local) continue
    if (!pinnedGitHub.test(dependencies[name] ?? '')) throw Error('外部 Bundle 须固定 Git 提交：' + name)
    const directory = join(native.plugins, name)
    const manifest = JSON.parse(readFileSync(assertCandidatePath(root, join(directory, 'package.json')), 'utf8'))
    const entry = manifest.dsh?.bundle?.patch
    if (typeof entry === 'string') {
      const patch = join(directory, harnessRelativePath(entry.replace(/^\.\//u, '')))
      wiringFile(root, patch, artifactPath)
      patches.push(patch)
    }
  }
  return patches
}

export function validateNativeWiring(root: string, native: NativeStandalonePaths, names: string[], dependencies: Entry, local: string, artifactPath?: ArtifactPath) {
  if (native.home !== 'dsh-home') return
  const externalPatches = verifyExternalBundles(root, native, names, dependencies, local, artifactPath)
  const harness = readHarnessDeclaration(readFileSync(assertCandidatePath(root, 'harness.yaml'), 'utf8'))
  const main = harness.loadable_assets?.preset_id
  const roles = [...Object.keys(harness.model_bindings?.presets ?? {}), ...Object.keys(harness.role_instructions ?? {})]
  const preset = join(native.presets, harness.loadable_assets?.preset_file ?? `${main}/agent.cordis.yml`)
  const wired = verifyModules(root, native, [native.profilePatch, native.bundlePatch, preset, ...externalPatches], artifactPath)
  for (const id of new Set([main, ...roles])) {
    if (!wired.ids.has(id)) throw Error('Profile 未启用 Preset：' + id)
    if (id !== main) readPatch(root, join(native.presets, id, 'agent.cordis.yml'))
  }
  for (const instruction of Object.values(harness.role_instructions ?? {})) assertCandidatePath(root, String(instruction))
  return { files: wired.files, names: new Set([...names, ...wired.names]) }
}
