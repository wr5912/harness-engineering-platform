import { chmodSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { collectEntries, sha256File, sha256Text, verifyEntries, type FileEntry } from '../../../platform/deploy/manifest.mts'
import { copyBusinessArtifact } from '../../../platform/deploy/agent/artifact-groups.mts'
import { runtimeBundleDirectory } from './instance-assets.ts'
import { dataPath } from '../../../platform/plugin/src/tasks/files.ts'

const imageModules = '/opt/dsh-standalone/dependencies/node_modules'
const packageFiles = {
  host: ['package.json', 'dist/runtime.js'],
  control: ['package.json', 'dist/contracts.js', 'dist/core.js', 'dist/dsh-adapter.js', 'dist/runtime.js'],
  feedback: ['package.json', 'dist/client.js', 'dist/runtime.js'],
}
const mcpFiles = ['business/package.json', 'business/mcp-manager.js', 'lib/mcp-manager.js']
const bundleDigest = (entries: FileEntry[]) => sha256Text(JSON.stringify(entries.map(entry => [entry.type, entry.path, entry.type === 'file' ? entry.sha256 : entry.target, entry.mode ?? null])))

export function runtimeBundleRoot(dataRoot: string, digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('实例 Runtime 包摘要无效')
  return dataPath(dataRoot, runtimeBundleDirectory + '/' + digest)
}

function publishBundle(root: string, entries: FileEntry[], sources: Map<string, string>, verify: (directory: string) => void) {
  mkdirSync(dirname(root), { recursive: true })
  const stage = mkdtempSync(join(dirname(root), '.stage-'))
  try {
    for (const entry of entries) {
      const target = join(stage, entry.path)
      const parents = entry.path.split('/').slice(0, -1)
      let parent = stage
      for (const name of parents) { parent = join(parent, name); mkdirSync(parent, { recursive: true }); chmodSync(parent, 0o755) }
      if (entry.type === 'symlink') symlinkSync(imageModules, target)
      else copyBusinessArtifact({ path: entry.path, inline: target, sha256: entry.sha256! }, sources.get(entry.path)!, target, 0o644)
    }
    chmodSync(stage, 0o755)
    verify(stage)
    try { renameSync(stage, root) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      verify(root)
    }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function bindRuntimeBundle(dataRoot: string, pluginRoot: string, selection: { control: boolean; feedback: boolean; mcp: boolean },
  previous?: string, materialize = false, expected?: string) {
  const paths = Object.entries(packageFiles).flatMap(([name, files]) =>
    name === 'host' || selection[name as 'control' | 'feedback'] ? files.map(file => `business/${name}/${file}`) : [])
  if (selection.mcp) paths.push(...mcpFiles)
  const retained = previous && previous !== 'current' ? runtimeBundleRoot(dataRoot, previous) : undefined
  if (retained && (!lstatSync(retained, { throwIfNoEntry: false })?.isDirectory() || bundleDigest(collectEntries(retained)) !== previous)) {
    throw new Error('已固定的实例 Runtime 包丢失或摘要改变')
  }
  const sources = new Map<string, string>()
  const entries: FileEntry[] = paths.map(path => {
    const prior = retained && dataPath(retained, path)
    const source = prior && lstatSync(prior, { throwIfNoEntry: false }) ? prior : dataPath(pluginRoot, path)
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error('实例 Runtime 缺少已选制品 ' + path)
    sources.set(path, source)
    return { path, type: 'file', sha256: sha256File(source), mode: 0o644 }
  })
  if (selection.mcp) entries.push({ path: 'node_modules', type: 'symlink', target: imageModules })
  entries.sort((a, b) => a.path.localeCompare(b.path))
  const sha256 = bundleDigest(entries), root = runtimeBundleRoot(dataRoot, sha256)
  if (expected !== undefined && expected !== sha256) throw new Error('实例 Runtime 包与预览不一致，请重新预览')
  const verify = (directory: string) => {
    if (!lstatSync(directory).isDirectory() || verifyEntries(directory, entries).length) throw new Error('实例 Runtime 包文件或摘要不符')
  }
  if (lstatSync(root, { throwIfNoEntry: false })) verify(root)
  else if (materialize) publishBundle(root, entries, sources, verify)
  return { sha256, root }
}
