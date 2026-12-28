import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { verifiedBrowserArtifacts, managedBuildInputs } from './quality-browser-artifacts.mts'
import { assertAssetPath } from '../../packages/host/hep-assets/contracts/candidate-files.ts'
import { allocatePublicationScratch } from '../../packages/host/hep-context/contracts/migration-file.ts'
import type { Context } from './types.mts'

const program = fileURLToPath(new URL('../../', import.meta.url))
const managedTypeScript = /^(agents\/[a-z0-9-]+(?:\/variants\/VAR-[a-zA-Z0-9-]+)?)\/dsh-home\/profiles\/[^/]+\/harness-bundle\/plugins\//u
const sha256 = (value: Buffer | Uint8Array) => createHash('sha256').update(value).digest('hex')

type BuildReceipt = {
  schema_version: number; source_inputs_version: number; source_sha256: string; build_digest: string
  entry_path: string; output_path: string; esm_sha256: string
  source_files: { path: string; sha256: string }[]
}

function managedBuildReceipt(context: Pick<Context, 'read'>, candidate: string, entry: string, output: string, bytes: Buffer): BuildReceipt | undefined {
  const path = join(candidate, 'harness.yaml')
  const manifest = context.read(path)
  if (!manifest) return
  const harness = parse(manifest.toString('utf8')) as { asset_builds?: Record<string, BuildReceipt> } | undefined
  const receipt = harness?.asset_builds?.[entry]
  if (receipt?.schema_version === 1 && receipt.source_inputs_version === 1 && receipt.entry_path === entry
    && receipt.output_path === output && receipt.esm_sha256 === sha256(bytes)
    && Array.isArray(receipt.source_files) && receipt.source_files.length
    && /^[a-f0-9]{64}$/u.test(receipt.build_digest) && /^[a-f0-9]{64}$/u.test(receipt.source_sha256)) return receipt
}

function placeManagedInputs(context: Pick<Context, 'root' | 'read' | 'allFiles'>, root: string, target: string, receipt: BuildReceipt) {
  const read = managedBuildInputs(context, root), expected = new Map<string, string>()
  for (const { path, sha256: digest } of receipt.source_files) {
    assertAssetPath(path)
    if (expected.has(path)) throw Error('Managed 构建输入路径重复')
    const bytes = read(path)
    if (!bytes || sha256(bytes) !== digest) throw Error('Managed 构建输入与当前检查快照不一致')
    const file = join(target, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
    expected.set(path, digest)
  }
  return expected
}

/** 只有相同检查快照的源码能重新生成完全相同的制品时，才只度量来源。 */
export async function verifiedManagedBuildArtifact(context: Pick<Context, 'root' | 'read' | 'allFiles'>, output: string, source: string, bytes?: Buffer) {
  const root = managedTypeScript.exec(source)?.[1]
  if (!root || !bytes) return false
  const entryPath = relative(root, source), outputPath = relative(root, output)
  const receipt = managedBuildReceipt(context, root, entryPath, outputPath, bytes)
  if (!receipt) return false
  const scratch = allocatePublicationScratch(program)
  try {
    const candidate = scratch.path
    const expected = placeManagedInputs(context, root, candidate, receipt)
    const { compileManagedAsset } = await import('@harness-engineering-platform/hep-engineering/asset-compiler')
    const built = await compileManagedAsset({
      program, candidate, entry: join(candidate, entryPath), output: join(candidate, outputPath),
      standardDependencyIssues: (_manifest, name) => [name],
      beforeBundle(sources) {
        if (sources.length !== expected.size || sources.some(item => expected.get(item.path) !== item.sha256)) {
          throw new Error('Managed 实际解析的输入与锁定集合不一致')
        }
        return { __WORKFLOW_BUILD_DIGEST__: JSON.stringify(receipt.build_digest),
          __WORKFLOW_SOURCE_DIGEST__: JSON.stringify(receipt.source_sha256) }
      },
    })
    return bytes.equals(built.artifact)
  } catch {
    return false
  } finally {
    scratch.close()
  }
}

const scriptLoaders = {
  '.tsx': 'tsx', '.ts': 'ts', '.jsx': 'jsx', '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.mts': 'ts', '.cts': 'ts',
} as const
type BrowserInput = { contents: Buffer; loader: typeof scriptLoaders[keyof typeof scriptLoaders] | 'dataurl' }

function browserDataLoaders(read: Context['read'], source: string, output: string) {
  const manifest = read(join(dirname(source), 'package.json'))
  if (!manifest) return
  const { scripts } = JSON.parse(manifest.toString('utf8'))
  if (typeof scripts?.build !== 'string') return
  const [tool, entry, ...flags] = scripts.build.trim().replace(/^npm run typecheck\s*&&\s*/u, '').split(/\s+/u)
  const remaining = new Set(flags)
  if (tool !== 'esbuild' || entry !== basename(source) || remaining.size !== flags.length) return
  const fixed = ['--bundle', '--platform=browser', '--format=iife', '--target=es2022', `--outfile=${basename(output)}`]
  if (!fixed.every(flag => remaining.delete(flag))) return
  const loaders = new Set<string>()
  for (const flag of remaining) {
    const data = /^--loader:(\.gif|\.webp)=dataurl$/u.exec(flag)
    if (!data) return
    loaders.add(data[1])
  }
  return loaders
}

function browserSnapshot(context: Pick<Context, 'root' | 'read' | 'allFiles'>, inputs: ReadonlyMap<string, Buffer | undefined>,
  agent: string, directory: string, output: string, dataLoaders: ReadonlySet<string>) {
  const snapshots = new Map<string, BrowserInput>()
  const inPackage = (path: string) => path !== output && path.startsWith(directory + '/')
  for (const [path, contents] of inputs) {
    const loader = scriptLoaders[extname(path) as keyof typeof scriptLoaders]
    if (inPackage(path) && contents && loader) snapshots.set(resolve(context.root, path), { contents, loader })
  }
  for (const [path, contents] of verifiedBrowserArtifacts(context, agent, directory)) {
    const loader = scriptLoaders[extname(path) as keyof typeof scriptLoaders]
    if (loader && inPackage(path) && !inputs.has(path)) snapshots.set(resolve(context.root, path), { contents, loader })
  }
  for (const path of context.allFiles) {
    if (!inPackage(path) || !dataLoaders.has(extname(path))) continue
    const contents = context.read(path)
    if (contents) snapshots.set(resolve(context.root, path), { contents, loader: 'dataurl' })
  }
  return snapshots
}

function browserModule(snapshot: ReadonlyMap<string, BrowserInput>, directory: string, name: string) {
  if (!/^\.{1,2}\//u.test(name)) return
  const path = resolve(directory, name)
  return ['', '.tsx', '.ts', '.jsx', '.js'].map(extension => path + extension).find(candidate => snapshot.has(candidate))
}

/** 浏览器制品只用当前检查纳入的源码和资源重建，同一快照仍检查所有可执行输入。 */
export async function verifiedBrowserBuildArtifact(context: Pick<Context, 'root' | 'read' | 'allFiles'>,
  output: string, inputs: ReadonlyMap<string, Buffer | undefined>) {
  if (!output.endsWith('.js')) return false
  const source = output.slice(0, -3) + '.tsx', bytes = inputs.get(output), directory = dirname(source)
  const agent = managedTypeScript.exec(source)?.[1]
  if (!agent || !bytes || !inputs.get(source)) return false
  try {
    const dataLoaders = browserDataLoaders(context.read, source, output)
    if (!dataLoaders) return false
    const configPath = join(directory, 'tsconfig.json')
    const config = context.allFiles.includes(configPath) ? context.read(configPath) : undefined
    const tsconfigRaw = config ? JSON.parse(config.toString('utf8')) : {}
    if (tsconfigRaw.extends !== undefined) return false
    const snapshot = browserSnapshot(context, inputs, agent, directory, output, dataLoaders)
    const { assetCompiler } = await import('@harness-engineering-platform/hep-engineering/asset-compiler')
    const result = await assetCompiler(program).esbuild.build({
      absWorkingDir: resolve(context.root, directory), entryPoints: [basename(source)], outfile: basename(output),
      bundle: true, platform: 'browser', format: 'iife', target: 'es2022', write: false, tsconfigRaw, logLevel: 'silent',
      plugins: [{ name: 'quality-browser-snapshot', setup(build) {
        build.onResolve({ filter: /.*/ }, args => {
          const path = args.kind === 'entry-point' ? resolve(context.root, source) : browserModule(snapshot, args.resolveDir, args.path)
          return path ? { path } : { errors: [{ text: '浏览器构建输入未纳入检查快照' }] }
        })
        build.onLoad({ filter: /.*/ }, args => {
          const file = snapshot.get(args.path)
          return file ? { ...file, resolveDir: dirname(args.path) } : { errors: [{ text: '浏览器构建输入未纳入检查快照' }] }
        })
      } }],
    })
    return result.outputFiles.length === 1 && bytes.equals(result.outputFiles[0].contents)
  } catch {
    return false
  }
}
