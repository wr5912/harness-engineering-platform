import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { THREAT_SOURCE_IMPORT } from '../../../../extensions/business-module.mts'
import { readBusinessFixedSource, readFixedSource, verifyFixedImplementation, writeFixedImplementation } from '../../../../extensions/fixed-source.mts'

declare const __THREAT_SOURCE_MANIFEST_SHA256__: string
declare const __THREAT_SOURCE_MANIFEST_BYTES__: number
export type ThreatSource = { root: string; catalog: string; bridgeModule: string; commit: string; digest: string }

export function defaultThreatStateRoot(assetRoot: string) {
  if (existsSync(join(assetRoot, 'workspace.json'))) return join(assetRoot, 'mcp', '.local')
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'harness-platform', 'threat', createHash('sha256').update(assetRoot).digest('hex').slice(0, 16))
}

export async function ensureThreatSource(assetRoot: string, opts: { stateRoot?: string } = {}) {
  const source = await loadThreatSource(assetRoot, opts.stateRoot ?? defaultThreatStateRoot(assetRoot))
  return { ...source, directory: source.root }
}

function selectedSource(assetRoot: string) {
  if (typeof __THREAT_SOURCE_MANIFEST_SHA256__ === 'undefined') return readBusinessFixedSource(assetRoot, THREAT_SOURCE_IMPORT)
  const file = fileURLToPath(new URL('./fixed-source/source.json', import.meta.url))
  return readFixedSource(file, { sha256: __THREAT_SOURCE_MANIFEST_SHA256__, bytes: __THREAT_SOURCE_MANIFEST_BYTES__ })
}

export function threatSourceEntrypoints(source: ReturnType<typeof readFixedSource>) {
  const { root, catalog, bridge } = source.manifest.entrypoints
  if (!root || !catalog || !bridge || !catalog.startsWith(root + '/') || !source.files.has(bridge)
    || source.files.has(root) || source.files.has(catalog)) throw new Error('固定研判源码缺少算法目录、目录表或桥接入口')
  return { root, catalog, bridge }
}

async function directoryModes(root: string, mode: number) {
  await chmod(root, mode)
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) await directoryModes(join(root, entry.name), mode)
  }
}

async function createCache(cache: string, source: ReturnType<typeof selectedSource>) {
  await mkdir(dirname(cache), { recursive: true })
  const temporary = `${cache}.${randomUUID()}.tmp`
  await mkdir(temporary)
  try {
    await writeFixedImplementation(join(temporary, 'implementation'), source.files, 0o444)
    await writeFile(join(temporary, 'source.json'), JSON.stringify({ digest: source.manifest.digest }), { mode: 0o444 })
    await directoryModes(temporary, 0o555)
    try { await rename(temporary, cache) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  } catch (cause) { throw new Error('threat_source_unavailable', { cause }) }
  finally {
    if (existsSync(temporary)) {
      await directoryModes(temporary, 0o700)
      await rm(temporary, { recursive: true })
    }
  }
}

export async function loadThreatSource(assetRoot: string, stateRoot: string): Promise<ThreatSource> {
  let source: ReturnType<typeof selectedSource>
  let entrypoints: ReturnType<typeof threatSourceEntrypoints>
  try {
    source = selectedSource(assetRoot)
    entrypoints = threatSourceEntrypoints(source)
  } catch (cause) { throw new Error('threat_source_integrity_failed', { cause }) }
  const { commit, digest } = source.manifest
  const { root, catalog, bridge } = entrypoints
  const cache = join(stateRoot, 'cache', 'source', `${commit}-${digest.slice(0, 16)}`)
  const existing = await lstat(cache).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== 'ENOENT') throw new Error('threat_source_integrity_failed', { cause })
  })
  if (!existing) await createCache(cache, source)
  const implementation = join(cache, 'implementation'), marker = join(cache, 'source.json')
  try {
    if (!(await lstat(cache)).isDirectory() || !(await lstat(marker)).isFile()) throw new Error('source_path')
    const metadata = JSON.parse(await readFile(marker, 'utf8'))
    if (metadata.digest !== digest) throw new Error('source_digest')
    verifyFixedImplementation(implementation, source.manifest)
  } catch (cause) { throw new Error('threat_source_integrity_failed', { cause }) }
  return { root: join(implementation, root), catalog: join(implementation, catalog), bridgeModule: join(implementation, bridge), commit, digest }
}
