import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { assetCompiler, compileManagedAsset } from '@harness-engineering-platform/hep-engineering/asset-compiler'
import { readBusinessArtifactLocks } from '../../packages/tooling/hep-deploy/agent/artifact-groups.mts'
import type { Context } from './types.mts'
import { verifiedBrowserBuildArtifact, verifiedManagedBuildArtifact } from './quality-build-artifact.mts'

const program = fileURLToPath(new URL('../../', import.meta.url))
const source = 'dsh-home/profiles/web/harness-bundle/plugins/example.ts'
const target = source.replace(/\.ts$/u, '.mjs')
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

test('生成制品只在能用本次检查的 TypeScript 输入重现时免于重复度量', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-build-quality-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prefix = 'agents/zz-test-quality'
  const candidate = join(root, prefix)
  const entry = join(candidate, source), output = join(candidate, target)
  mkdirSync(dirname(entry), { recursive: true })
  const input = Buffer.from('export const name = "quality-fixture"\n')
  writeFileSync(entry, input)
  const compiled = await compileManagedAsset({ program, candidate, entry, output, standardDependencyIssues: (_pkg, name) => [name] })
  const receiptPath = join(prefix, 'harness.yaml')
  const receipt = (bytes: Uint8Array) => Buffer.from(JSON.stringify({ schema_version: '3.0',
    loadable_assets: { home: 'dsh-home', profile: 'web' }, asset_builds: {
    [source]: { schema_version: 1, source_inputs_version: 1, entry_path: source, output_path: target,
      source_sha256: digest(input), build_digest: digest(input), esm_sha256: digest(bytes), source_files: compiled.sources },
  } }))
  const actual = Buffer.from(compiled.artifact)
  const plugins = dirname(source), artifactLock = join(plugins, 'artifacts.json'), checksums = join(plugins, 'kit/SHA256SUMS')
  const lock = (checksumPath: string) => Buffer.from(JSON.stringify({
    schemaVersion: 1, groups: [{ checksums: checksumPath, files: ['resource.txt'] }],
  }))
  const checksumBytes = Buffer.from(digest(Buffer.from('fixture-resource')) + '  resource.txt\n')
  const snapshot = new Map([[join(prefix, source), input], [receiptPath, receipt(actual)],
    [join(prefix, artifactLock), lock(checksums)], [join(prefix, checksums), checksumBytes]])
  mkdirSync(dirname(join(candidate, checksums)), { recursive: true })
  writeFileSync(join(root, receiptPath), receipt(actual))
  writeFileSync(join(candidate, checksums), checksumBytes)
  const readArtifact = (path: string) => snapshot.get(join(prefix, path))
  for (const checksumPath of [`${plugins}/kit/./SHA256SUMS`, `${plugins}/kit/../kit/SHA256SUMS`, `${plugins}/kit//SHA256SUMS`]) {
    const invalidLock = lock(checksumPath)
    writeFileSync(join(candidate, artifactLock), invalidLock)
    snapshot.set(join(prefix, artifactLock), invalidLock)
    assert.throws(() => readBusinessArtifactLocks(candidate), /Harness 路径/u)
    assert.throws(() => readBusinessArtifactLocks(candidate, undefined, readArtifact), /Harness 路径/u)
  }
  writeFileSync(join(candidate, artifactLock), lock(checksums))
  snapshot.set(join(prefix, artifactLock), lock(checksums))
  assert.deepEqual(readBusinessArtifactLocks(candidate, undefined, readArtifact), readBusinessArtifactLocks(candidate))
  const read = (path: string) => snapshot.get(path)
  const context: Pick<Context, 'root' | 'read' | 'allFiles'> = { root, read, allFiles: [...snapshot.keys()] }
  const verify = (bytes: Buffer, check = context) => verifiedManagedBuildArtifact(check, join(prefix, target), join(prefix, source), bytes)
  // 暂存声明是检查输入，即使工作树随后改用了另一个 Profile。
  writeFileSync(join(root, receiptPath), JSON.stringify({ schema_version: '3.0', loadable_assets: { home: 'dsh-home', profile: 'sdk' } }))
  const workingPlugins = dirname(entry)
  const workingCopy = join(root, 'working-copy-plugins')
  renameSync(workingPlugins, workingCopy)
  symlinkSync(workingCopy, workingPlugins, 'dir')
  assert.equal(await verify(actual), true)
  assert.equal(await verify(actual, { ...context, read: path => path.endsWith('.ts') ? Buffer.from('export const name = "other"\n') : read(path) }), false)
  const changed = Buffer.concat([actual, Buffer.from('\n// 更改后的输出\n')])
  snapshot.set(receiptPath, receipt(changed))
  assert.equal(await verify(changed), false)
})

test('从检查快照复建浏览器 Bundle，源文件、资源或产物不对应时继续度量', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-browser-build-quality-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = 'agents/zz-test-quality/dsh-home/profiles/web/harness-bundle/plugins/browser'
  const browser = join(root, directory)
  mkdirSync(join(browser, 'assets'), { recursive: true })
  const browserSource = join(directory, 'client.tsx'), browserOutput = join(directory, 'client.js')
  const manifest = join(directory, 'package.json'), asset = join(directory, 'assets/icon.webp'), helper = join(directory, 'label.ts')
  const values = new Map([
    [browserSource, Buffer.from("import icon from './assets/icon.webp'\nimport { label } from './label'\nObject.assign(globalThis, { icon, label })\n")],
    [helper, Buffer.from("export const label = '例行检查'\n")],
    [asset, Buffer.from('browser-artifact-fixture')],
    [manifest, Buffer.from(JSON.stringify({ scripts: {
      build: 'npm run typecheck && esbuild client.tsx --bundle --platform=browser --format=iife --target=es2022 --loader:.webp=dataurl --outfile=client.js',
    } }))],
  ])
  for (const [path, content] of values) writeFileSync(join(root, path), content)
  const built = await assetCompiler(program).esbuild.build({ absWorkingDir: browser, entryPoints: ['client.tsx'], outfile: 'client.js',
    bundle: true, platform: 'browser', format: 'iife', target: 'es2022', loader: { '.webp': 'dataurl' }, write: false })
  const bytes = Buffer.from(built.outputFiles[0].contents)
  const context = { root, allFiles: [browserOutput, ...values.keys()], read: (path: string) => values.get(path) }
  const snapshot = new Map([[browserSource, values.get(browserSource)], [helper, values.get(helper)], [browserOutput, bytes]])
  // 构建只能消费检查快照，工作树里后来替换的文件不参与重建。
  writeFileSync(join(root, helper), "export const label = '磁盘文件'\n")
  assert.equal(await verifiedBrowserBuildArtifact(context, browserOutput, snapshot), true)
  assert.equal(await verifiedBrowserBuildArtifact(context, browserOutput, new Map([...snapshot, [browserOutput, Buffer.from('手工修改')]])), false)
  assert.equal(await verifiedBrowserBuildArtifact(context, browserOutput, new Map([...snapshot, [helper, Buffer.from('export const label = 1')]])), false)
  assert.equal(await verifiedBrowserBuildArtifact({ ...context, allFiles: context.allFiles.filter(path => path !== asset) }, browserOutput, snapshot), false)
  values.set(asset, Buffer.from('changed-image'))
  assert.equal(await verifiedBrowserBuildArtifact(context, browserOutput, snapshot), false)
})
