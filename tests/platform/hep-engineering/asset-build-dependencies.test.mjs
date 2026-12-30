import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { platformPluginTypeSources } from '@harness-engineering-platform/hep-context/plugin-catalog'
import { syncBusinessArtifacts } from '@harness-engineering-platform/hep-deploy/agent-artifacts'
import { standardNodeModulesRoot } from '@harness-engineering-platform/hep-deploy/standard-dependencies'
import { overrideProgramRoot } from '../../support/testkit.mts'
import { writeNativeHarnessFixture } from '../../support/business-workspace.mjs'

const programRoot = fileURLToPath(new URL('../../../', import.meta.url))
const pluginRoot = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
const pluginManifest = join(pluginRoot, 'package.json')
const pluginRequire = createRequire(pluginManifest)
const { build } = pluginRequire('esbuild')
const { dump, load } = pluginRequire('js-yaml')
process.env.HARNESS_PROGRAM_ROOT = programRoot
const sourceEntries = platformPluginTypeSources(programRoot)
const engineering = '@harness-engineering-platform/hep-engineering'
const assetSource = '@harness-engineering-platform/hep-assets/source'
const assetBuildSources = Object.fromEntries(['asset-build', 'asset-compiler', 'asset-dependencies'].map(name => {
  const specifier = `${engineering}/${name}`
  return [specifier, sourceEntries[specifier][0]]
}))
assetBuildSources[assetSource] = sourceEntries[assetSource][0]
const built = mkdtempSync(join(tmpdir(), 'asset-build-module-'))
await build({ stdin: { contents: `
  import { createAssetBuildHandler as build, inspectAssetBuild as inspect, assetBuildReviewEvidence as evidence } from '@harness-engineering-platform/hep-engineering/asset-build'
  import { resolvePreparedAssetDependencies } from '@harness-engineering-platform/hep-engineering/asset-dependencies'
  import { standardDependencies } from '@harness-engineering-platform/hep-deploy/standard-dependencies'
  export { compileManagedAsset } from '@harness-engineering-platform/hep-engineering/asset-compiler'
  export * from '@harness-engineering-platform/hep-engineering/asset-dependencies'
  export { businessSource } from '@harness-engineering-platform/hep-assets/source'
  export { candidateDigest } from '@harness-engineering-platform/hep-assets/candidate-files'
  export { assertRuntimeCandidateOrigin } from '@harness-engineering-platform/hep-assets/harness-runtime'
  export const createAssetBuildHandler = root => build(root, standardDependencies)
  export const inspectAssetBuild = (root, id, entry) => inspect(root, id, resolvePreparedAssetDependencies, entry)
  export const assetBuildReviewEvidence = (root, id) => evidence(root, id, resolvePreparedAssetDependencies)
`, resolveDir: pluginRoot, loader: 'ts' }, outfile: join(built, 'module.mjs'), bundle: true, platform: 'node', format: 'esm', alias: assetBuildSources }).catch(error => {
  rmSync(built, { recursive: true, force: true })
  throw error
})
const { createAssetBuildHandler, inspectAssetBuild, assetBuildReviewEvidence, compileManagedAsset, createAssetDependenciesHandler, resolvePreparedAssetDependencies, assetCommand, businessSource, candidateDigest, assertRuntimeCandidateOrigin } = await import(`file://${join(built, 'module.mjs')}`)
test.after(() => rmSync(built, { recursive: true, force: true }))
test('依赖命令区分超时、输出超限、终止信号与退出码，不回传安装器原文', async () => {
  assert.equal(await assetCommand(process.execPath, ['-e', "console.log('ready')"], {}), 'ready')
  for (const [script, timeout, reason] of [
    ['setInterval(()=>{},1000)', 100, /超时（0\.1 秒）/],
    ["process.stdout.write('x'.repeat(5*1024*1024))", 5000, /输出超过 4 MiB 上限/],
    ["process.kill(process.pid,'SIGTERM')", 5000, /进程被 SIGTERM 终止/],
    ["console.error('private-installer-output');process.exit(7)", 5000, /退出码 7/],
  ]) await assert.rejects(assetCommand(process.execPath, ['-e', script], { timeout }), error => {
    assert.equal(error.code, 'dependency_pending'); assert.match(error.message, reason)
    assert.doesNotMatch(error.message, /unknown|private-installer-output/); return true
  })
})
const id = 'business:alpha', base = 'agents/alpha', entry = 'dsh-home/profiles/web/harness-bundle/plugins/plugin/index.ts'
const write = (root, path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value) }
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'asset-build-')), root = join(directory, 'business'), data = join(directory, 'data')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  write(data, 'config/repositories.json', JSON.stringify({ repositories: [{ id: 'business-agents', path: root }] }))
  write(root, 'manifest.yaml', 'agents:\n- {agent_id: alpha, path: agents/alpha, status: active}\n')
  writeNativeHarnessFixture(root, join(root, base), 'alpha', { name: 'Alpha' })
  const declaration = `${base}/harness.yaml`
  const harness = load(readFileSync(join(root, declaration), 'utf8'))
  harness.agent.notes = '保留原合同'
  harness.project_workspace = { path: 'project' }
  write(root, declaration, dump(harness))
  write(root, `${base}/project/README.md`, '遵循输入规则。\n')
  write(root, `${base}/${entry}`, "export const name='alpha'; export const inject=[]; export function apply(ctx:any){ctx.value=1}\n")
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], { cwd: root, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim()
  }
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid')
  git('add', '.'); git('commit', '-m', 'business fixture')
  return { root, data, git, candidate: join(root, base), change: () => load(readFileSync(join(root, `${base}/harness.yaml`), 'utf8')) }
}
test('受控构建绑定业务合同，缺少构建字段时阻止写入，兼容合同的制品可重新装载', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  const provider = process.env.HARNESS_BUSINESS_AGENTS_ROOT
    ?? join(programRoot, '../manager-workspace/business-agents')
  const contractPath = 'contract/asset-contract.v3.schema.json'
  const schema = readFileSync(join(provider, contractPath), 'utf8')
  write(f.root, contractPath, schema)
  const request = { experiment_id: id, entry_path: entry }
  const preview = await handler('preview', request)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.equal(preview.value.asset_contract_sha256, createHash('sha256').update(schema).digest('hex'))
  const confirmed = { ...request, expected_candidate_sha256: preview.value.candidate_sha256,
    expected_preview_sha256: preview.value.preview_sha256 }
  const older = JSON.parse(schema)
  older.$id = older.$id.replace(/\/\d+\.\d+\.\d+\//, '/3.1.0/')
  delete older.$defs.harness.properties.asset_builds
  write(f.root, contractPath, JSON.stringify(older))
  const rejected = await handler('build', confirmed)
  assert.equal(rejected.ok, false, JSON.stringify(rejected))
  assert.match(rejected.error.message, /3\.1\.0.*asset_builds/)
  assert.equal(f.change().asset_builds, undefined)
  assert.equal(existsSync(join(f.candidate, entry.replace('.ts', '.mjs'))), false)
  write(f.root, contractPath, schema)
  const built = await handler('build', confirmed)
  assert.equal(built.ok, true, JSON.stringify(built))
  assert.equal(f.change().asset_builds[entry].esm_sha256, built.value.esm_sha256)
  assert.equal(businessSource(f.data, id).source_id, id)
})
test('资产构建在写入前拒绝没有当前合同的旧业务工作树', async t => {
  const f = fixture(t)
  const declaration = `${base}/harness.yaml`
  write(f.root, declaration, dump({ ...f.change(), schema_version: '1.0' }))
  rmSync(join(f.root, 'contract/asset-contract.v3.schema.json'))
  const before = candidateDigest(f.candidate)
  const handler = createAssetBuildHandler(f.data)
  for (const action of ['preview', 'build']) {
    const result = await handler(action, { experiment_id: id, entry_path: entry })
    assert.equal(result.error?.code, 'invalid_asset')
    assert.match(result.error?.message ?? '', /旧装载合同已退役/)
  }
  assert.equal(candidateDigest(f.candidate), before)
  assert.equal(existsSync(join(f.candidate, entry.replace('.ts', '.mjs'))), false)
})
test('业务Harness构建不执行模块或package scripts，保留DSH原生共享模块引用', async t => {
  const f = fixture(t), marker = join(f.root, 'executed'), handler = createAssetBuildHandler(f.data)
  write(f.root, `${base}/${entry}`, `import {writeFileSync} from 'node:fs'; import {Context} from '@deepseek-ai/cordis'; writeFileSync(${JSON.stringify(marker)},'bad'); export const name='alpha'; export const inject=[]; export function apply(ctx:Context){return {ctx,Context}}\n`)
  write(f.root, `${base}/package.json`, JSON.stringify({ scripts: { build: `touch ${marker}` } }))
  const digest = candidateDigest(f.candidate), preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview)); assert.equal(existsSync(marker), false)
  assert.equal(existsSync(join(f.candidate, entry.replace('.ts', '.mjs'))), false)
  const result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: digest, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(existsSync(marker), false)
  const output = readFileSync(join(f.candidate, result.value.output_path), 'utf8')
  assert.match(output, /@deepseek-ai\/cordis/); assert.doesNotMatch(output, /class Context/)
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, true)
  const evidence = assetBuildReviewEvidence(f.data, id)
  assert.equal(evidence.generated.length, 1)
  assert.equal(evidence.generated[0].sha256, result.value.esm_sha256)
  assert.ok(evidence.sources.some(item => item.origin === 'candidate' && item.path === entry && item.content.includes('writeFileSync')))
  assert.ok(evidence.sources.some(item => item.origin === 'platform' && item.path === 'packages/host/hep-context/contracts/dsh-runtime.ts'))
  assert.equal(existsSync(marker), false)
  assert.equal(f.change().agent.notes, '保留原合同'); assert.equal(f.change().compute_variant_build, undefined)
  write(f.root, `${base}/${entry}`, 'export const value=2\n')
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, false)
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])
})
test('固定 Harness 审读使用该 Git 版本声明的制品输入', async t => {
  const f = fixture(t)
  const helper = 'dsh-home/profiles/web/harness-bundle/plugins/plugin/shared.mjs', checksums = 'dsh-home/profiles/web/harness-bundle/plugins/plugin/SHA256SUMS'
  const content = 'export const shared = 42\n', sha256 = createHash('sha256').update(content).digest('hex')
  write(f.root, '.gitignore', `/${base}/${helper}\n`)
  write(f.candidate, helper, content)
  write(f.candidate, helper.replace('.mjs', '.d.mts'), 'export const shared: number\n')
  write(f.candidate, checksums, `${sha256}  shared.mjs\n`)
  write(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/artifacts.json', JSON.stringify({ schemaVersion: 1, groups: [{ checksums, files: ['shared.mjs'] }] }))
  write(f.candidate, entry, "import { shared } from './shared.mjs'; export const value = shared\n")
  const handler = createAssetBuildHandler(f.data), request = { experiment_id: id, entry_path: entry }
  const preview = await handler('preview', request)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const built = await handler('build', { ...request, expected_candidate_sha256: preview.value.candidate_sha256,
    expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(built.ok, true, JSON.stringify(built))
  const [{ target }] = syncBusinessArtifacts(f.data, id, 'publish')
  f.git('add', '.'); f.git('commit', '-m', 'lock managed input')
  const fixed = `${id}@${f.git('rev-parse', 'HEAD')}`
  const source = businessSource(f.data, fixed)
  const snapshot = join(source.repository_root, source.asset_root)
  const evidence = assetBuildReviewEvidence(f.data, fixed)
  assert.deepEqual(evidence.sources.find(item => item.path === helper), { origin: 'candidate', path: helper, sha256, content })
  assert.equal(evidence.generated.length, 1)
  assert.equal(evidence.candidate_sha256, candidateDigest(snapshot))
  assert.equal(existsSync(join(snapshot, helper)), false)
  assert.equal(inspectAssetBuild(f.data, fixed, entry).verified, true)

  rmSync(target)
  assert.deepEqual(assetBuildReviewEvidence(f.data, fixed).generated, [])
  writeFileSync(target, 'export const shared = 99\n')
  assert.equal(inspectAssetBuild(f.data, fixed, entry).verified, false)
  assert.deepEqual(assetBuildReviewEvidence(f.data, fixed).generated, [])
})
test('受控构建的预览和制品字节与调用目录无关', t => {
  const f = fixture(t)
  const request = { experiment_id: id, entry_path: entry }
  const from = (cwd, method, body) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
      const [url, root, method, request] = process.argv.slice(1)
      const { createAssetBuildHandler } = await import(url)
      console.log(JSON.stringify(await createAssetBuildHandler(root)(method, JSON.parse(request))))
    `, `file://${join(built, 'module.mjs')}`, f.data, method, JSON.stringify(body)],
    { cwd, encoding: 'utf8', timeout: 30_000 })
    assert.equal(run.status, 0, run.error?.message ?? run.stderr)
    const result = JSON.parse(run.stdout)
    assert.equal(result.ok, true, run.stdout)
    return result.value
  }
  const first = from(f.root, 'preview', request)
  const second = from(f.data, 'preview', request)
  assert.equal(first.build_digest, second.build_digest)
  assert.equal(first.esm_sha256, second.esm_sha256)
  assert.equal(first.preview_sha256, second.preview_sha256)
  const result = from(f.data, 'build', { ...request, expected_candidate_sha256: first.candidate_sha256,
    expected_preview_sha256: first.preview_sha256 })
  const output = readFileSync(join(f.candidate, result.output_path), 'utf8')
  assert.equal(createHash('sha256').update(output).digest('hex'), first.esm_sha256)
  assert.ok(!output.includes(f.root) && !output.includes(f.data))
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, true)
})
test('审读分类复用实际构建核验，陈旧制品、依赖与回执回退全文', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  write(f.root, `${base}/${entry}`, readFileSync(join(f.candidate, entry), 'utf8') + `/*${'x'.repeat(16_384)}*/\n`)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/handwritten.mjs`, 'export const handwritten=true\n')
  const preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result))
  const before = candidateDigest(f.candidate), output = join(f.candidate, result.value.output_path), artifact = readFileSync(output)
  const changePath = join(f.root, `${base}/harness.yaml`), change = readFileSync(changePath, 'utf8')
  const evidence = assetBuildReviewEvidence(f.data, id)
  assert.equal(evidence.candidate_sha256, before)
  assert.deepEqual(evidence.generated.map(item => item.path), [result.value.output_path])
  assert.equal(candidateDigest(f.candidate), before)
  assert.ok(Buffer.byteLength(JSON.stringify(evidence)) > 4096)
  const sourceHook = 'data:text/javascript,' + encodeURIComponent(`
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
const sources = ${JSON.stringify(assetBuildSources)}
registerHooks({ resolve(specifier, context, nextResolve) {
  return nextResolve(Object.hasOwn(sources, specifier) ? pathToFileURL(sources[specifier]).href : specifier, context)
} })
`)
  const delayedReader = `
import select, subprocess, sys
with subprocess.Popen(sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.PIPE, pipesize=4096) as child:
    if not select.select([child.stdout], [], [], 15)[0]:
        child.kill()
    else:
        try:
            child.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
    output, errors = child.communicate(timeout=10)
sys.stdout.buffer.write(output)
sys.stderr.buffer.write(errors)
sys.exit(child.returncode)
`
  const bridge = spawnSync(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || 'python3', ['-c', delayedReader,
    process.execPath, '--experimental-transform-types', '--import', sourceHook, join(process.env.HARNESS_PROGRAM_ROOT, 'packages/runtime/hep-business-runtime/adapter/harness-runtime.mts'),
    '--build-evidence', f.data, id], { encoding: 'utf8', env: process.env, timeout: 30_000 })
  assert.equal(bridge.status, 0, bridge.stderr)
  assert.deepEqual(JSON.parse(bridge.stdout), evidence)
  for (const mutation of ['esm', 'compiler', 'platform', 'build-digest', 'entry', 'runtime-imports']) {
    const changed = load(change)
    const receipt = changed.asset_builds[entry]
    if (mutation === 'esm') writeFileSync(output, 'export const changed=true\n')
    if (mutation === 'compiler') receipt.compiler.typescript = 'stale'
    if (mutation === 'platform') receipt.platform_sources[0].sha256 = 'a'.repeat(64)
    if (mutation === 'build-digest') receipt.build_digest = 'a'.repeat(64)
    if (mutation === 'entry') receipt.source_files = []
    if (mutation === 'runtime-imports') receipt.runtime_imports = ['unprepared-business-module']
    writeFileSync(changePath, dump(changed, { lineWidth: -1, noRefs: true }))
    assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [], mutation)
    writeFileSync(output, artifact)
    writeFileSync(changePath, change)
    rmSync(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json'), { force: true })
  }
  assert.equal(candidateDigest(f.candidate), before)
  const legacy = load(change), receipt = legacy.asset_builds[entry]
  const keys = ['schema_version', 'entry_path', 'output_path', 'compiler', 'dependencies_sha256', 'source_files', 'source_sha256', 'platform_sources', 'platform_sources_sha256']
  const digestInputs = inputKeys => createHash('sha256').update(JSON.stringify(Object.fromEntries(inputKeys.map(key => [key, receipt[key]])))).digest('hex')
  receipt.compiler.platform_lock_sha256 = 'a'.repeat(64)
  receipt.build_digest = digestInputs([...keys, 'source_inputs_version'])
  writeFileSync(changePath, dump(legacy))
  assert.deepEqual(inspectAssetBuild(f.data, id, entry).reasons, ['编译器或平台依赖锁已变化'])
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])
  receipt.compiler = result.value.compiler
  delete receipt.source_inputs_version
  receipt.build_digest = digestInputs(keys)
  writeFileSync(changePath, dump(legacy))
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, false)
  assert.ok(inspectAssetBuild(f.data, id, entry).reasons.some(reason => reason.includes('完整记录实际输入')))
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])
  const noReceipt = load(change); delete noReceipt.asset_builds
  writeFileSync(changePath, dump(noReceipt))
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])
})
test('仅使用原生模块的入口不被其他插件未准备的依赖阻塞', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/other/package.json`, '{"dependencies":{"unprepared":"1.0.0"}}')
  write(f.root, `${base}/${entry}`, "import {hasSpillNotice} from '@deepseek-ai/dsh-spill-policy/notice'; export function apply(text:string){return hasSpillNotice(text)}\n")
  assert.equal(resolvePreparedAssetDependencies(f.data, id).status, 'pending')
  const preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.dependencies_sha256, null)
  const artifact = join(f.candidate, result.value.output_path)
  assert.match(readFileSync(artifact, 'utf8'), /\/opt\/dsh\/packages\/spill\/spill-policy\/package.json/)
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', `const {apply}=await import(${JSON.stringify(new URL(artifact, 'file:').href)});if(apply('result')!==false)throw new Error('native notice mismatch')`], {
    env: { ...process.env, HARNESS_DSH_ENTRY: pluginManifest }, encoding: 'utf8',
  })
  assert.equal(loaded.status, 0, loaded.stderr)
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, true)
  assert.equal(assetBuildReviewEvidence(f.data, id).generated.length, 1)
  write(f.root, `${base}/${entry}`, "import {value} from 'unprepared'; export function apply(){return value}\n")
  assert.equal((await handler('preview', { experiment_id: id, entry_path: entry })).ok, false)
})
test('完整构建输入包含声明文件背后的实际JS和JSON，不执行源码', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data), marker = join(f.root, 'source-executed')
  const helperSource = `\uFEFFimport {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'bad'); export const business=42\n`
  write(f.root, `${base}/support/helper.mjs`, helperSource)
  write(f.root, `${base}/support/helper.d.mts`, 'export declare const business:number\n')
  write(f.root, `${base}/support/data.json`, '{"route":"bulk"}\n')
  const support = relative(dirname(entry), 'support')
  write(f.root, `${base}/${entry}`, `import {business} from '${support}/helper.mjs'; import data from '${support}/data.json'; export function apply(){return {business,data}}\n`)
  const preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.equal(preview.value.source_inputs_version, 1)
  for (const path of [entry, 'support/helper.mjs', 'support/helper.d.mts', 'support/data.json']) assert.ok(preview.value.source_files.some(item => item.path === path), path)
  const result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(existsSync(marker), false)
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, true)
  const helperEvidence = assetBuildReviewEvidence(f.data, id).sources.find(item => item.path === 'support/helper.mjs')
  assert.equal(helperEvidence.content, helperSource)
  assert.equal(createHash('sha256').update(helperEvidence.content).digest('hex'), helperEvidence.sha256)
  write(f.root, `${base}/support/helper.mjs`, 'export const business=99\n')
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, false)
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])
})
test('编译首次发现凭据输入即拒绝，不生成会在全文审读中泄露正文的制品', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/.env.json`, '{"test":"fixture-only"}\n')
  write(f.root, `${base}/${entry}`, "import data from './.env.json'; export function apply(){return data}\n")
  const preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, false, JSON.stringify(preview))
  assert.equal(preview.error.code, 'invalid_request')
  assert.match(preview.error.message, /不能读取凭据文件/)
  assert.doesNotMatch(JSON.stringify(preview), /fixture-only/)
  const result = await handler('build', { experiment_id: id, entry_path: entry })
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(existsSync(join(f.candidate, entry.replace('.ts', '.mjs'))), false)
  assert.equal(f.change().asset_builds, undefined)
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, false)
  const evidence = assetBuildReviewEvidence(f.data, id)
  assert.deepEqual(evidence.generated, [])
  assert.deepEqual(evidence.sources, [])
  assert.equal(evidence.candidate_sha256, candidateDigest(f.candidate))
  assert.doesNotMatch(JSON.stringify({ harness_review: evidence }), /fixture-only/)
})
test('类型错误、外部源码导入和陈旧CAS不能落盘', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  write(f.root, `${base}/${entry}`, 'const value:number="bad"; export {value}\n')
  assert.equal((await handler('preview', { experiment_id: id, entry_path: entry })).error.code, 'build_failed')
  write(f.root, `${base}/${entry}`, "export const name='alpha'; export function apply(){}\n")
  const digest = candidateDigest(f.candidate), preview = await handler('preview', { experiment_id: id, entry_path: entry })
  write(f.root, `${base}/${entry}`, 'export function apply(){return 2}\n')
  assert.equal((await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: digest, expected_preview_sha256: preview.value.preview_sha256 })).error.code, 'conflict')
  assert.equal(existsSync(join(f.candidate, entry.replace('.ts', '.mjs'))), false)
  write(f.root, 'outside.ts', 'export const secret=1\n')
  write(f.root, `${base}/${entry}`, `export {secret} from ${JSON.stringify(join(f.root, 'outside.ts'))}\n`)
  assert.equal((await handler('preview', { experiment_id: id, entry_path: entry })).ok, false)
})
test('旧 SDK 回执可按原字节复验，新编译拒绝旧目录中的源码', async t => {
  const f = fixture(t), originalProgram = process.env.HARNESS_PROGRAM_ROOT, program = join(dirname(f.data), 'program')
  const historicalPaths = [
    'platform/plugin/src/evaluation/model-attempts.ts',
    'platform/plugin/src/workflows/code-only-route.ts',
    'platform/plugin/src/workflows/fixed-composition.ts',
    'platform/plugin/src/workflows/graph.ts',
    'platform/plugin/src/workflows/model-roles.ts',
    'platform/plugin/src/workflows/runtime.ts',
    'runtime/adapters/dsh-web/src/resolve-runtime.ts',
  ]
  const resolver = 'packages/host/hep-context/contracts/dsh-runtime.ts'
  for (const path of ['packages/tooling/hep-deploy/platform-support/plugin/package.json', 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml',
    'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json', 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package-lock.json',
    resolver]) write(program, path, readFileSync(join(originalProgram, path)))
  const frozenSources = JSON.parse(readFileSync(join(originalProgram,
    'packages/host/hep-engineering/resources/historical-workflow-sources.json'), 'utf8'))
  assert.equal(frozenSources.schemaVersion, 1)
  assert.deepEqual(frozenSources.files.map(file => file.path), historicalPaths)
  for (const file of frozenSources.files) write(program, file.path, file.content)
  symlinkSync(join(originalProgram, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  t.after(overrideProgramRoot(program))

  const digest = value => createHash('sha256').update(value).digest('hex')
  const row = path => ({ path, sha256: digest(readFileSync(join(program, path))) })
  const historical = historicalPaths.map(row)
  // 源清单摘要取自旧 H05 编译器在隔离环境的实际产出。
  assert.equal(digest(JSON.stringify(historical)), 'ab511c699cc9bb6aa3de0029454f10244416db198315c9e36e821b41d014dc81')
  assert.equal(digest(JSON.stringify(historical)), frozenSources.platformSourcesSha256)
  const handler = createAssetBuildHandler(f.data), request = { experiment_id: id, entry_path: entry }
  const preview = await handler('preview', request)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.deepEqual(preview.value.platform_sources, [row(resolver)])
  const result = await handler('build', { ...request, expected_candidate_sha256: preview.value.candidate_sha256,
    expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result))
  const change = f.change()
  const { build_digest: _build, esm_sha256, runtime_imports, ...inputs } = change.asset_builds[entry]
  const writeReceipt = (platform_sources, compiler = inputs.compiler) => {
    const recorded = { ...inputs, compiler, platform_sources, platform_sources_sha256: digest(JSON.stringify(platform_sources)) }
    change.asset_builds[entry] = { ...recorded, runtime_imports, esm_sha256, build_digest: digest(JSON.stringify(recorded)) }
    write(f.root, `${base}/harness.yaml`, dump(change, { lineWidth: -1, noRefs: true }))
  }
  writeReceipt(historical)
  const verified = inspectAssetBuild(f.data, id, entry)
  assert.equal(verified.verified, true, JSON.stringify(verified.reasons))
  assert.deepEqual(verified.receipts[0].platform_sources, historical)
  const evidence = assetBuildReviewEvidence(f.data, id)
  assert.deepEqual(evidence.sources.filter(item => item.origin === 'platform').map(({ path, content }) => ({ path, sha256: digest(content) })), historical)

  for (const path of historicalPaths) rmSync(join(program, path))
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, false)
  assert.deepEqual(assetBuildReviewEvidence(f.data, id), evidence)
  const currentPreview = await handler('preview', request)
  assert.equal(currentPreview.ok, true, JSON.stringify(currentPreview))
  assert.deepEqual(currentPreview.value.platform_sources, [row(resolver)])
  writeReceipt(currentPreview.value.platform_sources, frozenSources.compiler)
  assert.deepEqual(inspectAssetBuild(f.data, id, entry).reasons, ['编译器或平台依赖锁已变化'])
  const frozenBuild = assetBuildReviewEvidence(f.data, id)
  assert.equal(frozenBuild.generated.length, 1)
  assert.deepEqual(frozenBuild.generated[0].build.compiler, frozenSources.compiler)
  writeReceipt(currentPreview.value.platform_sources, { ...frozenSources.compiler, standard_lock_sha256: '0'.repeat(64) })
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])
  const [first, ...rest] = historical
  writeReceipt([{ ...first, sha256: '0'.repeat(64) }, ...rest])
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])

  const extra = 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows/fixture-extra.ts'
  write(program, extra, 'export const value = 1; export type Fixture = number\n')
  writeReceipt([...historical, row(extra)])
  assert.deepEqual(inspectAssetBuild(f.data, id, entry).reasons, ['共享运行器已变化'])
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])

  const output = join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/plugin/blocked.mjs')
  for (const [legacyWorkflow, source] of [
    [false, `export {value} from ${JSON.stringify(join(program, extra))}\n`],
    [true, `export type {Fixture} from ${JSON.stringify(join(program, extra))}; export const name='alpha'; export const inject=[]; export function apply(){}\n`],
    [false, `/// <reference path=${JSON.stringify(join(program, extra))} />\nexport const value = 1\n`],
  ]) {
    write(f.root, `${base}/${entry}`, source)
    await assert.rejects(compileManagedAsset({ program, candidate: f.candidate, entry: join(f.candidate, entry), output,
      legacyWorkflow, standardDependencyIssues: () => [] }), { code: 'invalid_request' })
    assert.equal(existsSync(output), false)
  }
})
test('旧工作流编译模式使用当前 SDK 并保留 DSH 插件导出校验', async t => {
  const f = fixture(t), originalProgram = process.env.HARNESS_PROGRAM_ROOT, program = join(dirname(f.data), 'program')
  for (const path of [
    'packages/tooling/hep-deploy/platform-support/plugin/package.json', 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml',
    'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json', 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package-lock.json',
    'packages/host/hep-engineering/src/workflow-runtime.ts', 'packages/host/hep-engineering/src/workflow-model-roles.ts',
    'packages/host/hep-mcp/contracts/workflow-sequence.ts', 'packages/host/hep-mcp/contracts/fixed-composition.ts',
    'packages/host/hep-evaluation/package.json', 'packages/host/hep-evaluation/contracts/model-attempt.ts',
    'packages/host/hep-evaluation/contracts/model-attempts.ts', 'packages/host/hep-evaluation/contracts/workflow-model-route.ts',
    'packages/host/hep-context/contracts/dsh-runtime.ts',
  ]) write(program, path, readFileSync(join(originalProgram, path)))
  symlinkSync(join(originalProgram, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  const scope = join(program, 'node_modules/@harness-engineering-platform')
  mkdirSync(scope, { recursive: true })
  symlinkSync(join(program, 'packages/host/hep-evaluation'), join(scope, 'hep-evaluation'), 'dir')
  assert.equal(existsSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows')), false)

  const source = join(f.candidate, entry)
  const output = join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/plugin/legacy.mjs')
  const input = { program, candidate: f.candidate, entry: source, output, legacyWorkflow: true, standardDependencyIssues: () => [] }
  write(f.root, `${base}/${entry}`, "import {defineWorkflow} from '@harness-platform/workflow-runtime'; export const name='alpha'; export const inject=[]; export function apply(){return typeof defineWorkflow}\n")
  const result = await compileManagedAsset(input)
  assert.ok(result.platform_sources.some(item => item.path === 'packages/host/hep-engineering/src/workflow-runtime.ts'))
  assert.ok(!result.platform_sources.some(item => item.path.startsWith('packages/tooling/hep-deploy/platform-support/plugin/src/workflows/')))
  writeFileSync(output, result.artifact)
  const plugin = await import(`file://${output}`)
  assert.equal(plugin.apply(), 'function')
  write(f.root, `${base}/${entry}`, 'export function apply(){}\n')
  await assert.rejects(compileManagedAsset(input), { code: 'build_failed', message: /必须导出 DSH 插件的 name、inject 和 apply/ })
})
test('业务Harness生成制品复用原生Cordis、消息工厂与工具输出校验，workflow SDK保留真实执行摘要', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  const marker = join(f.root, 'source-script-ran')
  write(f.root, `${base}/package.json`, JSON.stringify({ scripts: { build: `touch ${marker}` } }))
  write(f.root, `${base}/${entry}`, "import {Context} from '@deepseek-ai/cordis'; import {createUserMessage} from '@deepseek-ai/dsh-llm'; import {validateJsonSchemaValue,ToolOutputError} from '@deepseek-ai/dsh-tools'; export const name='alpha'; export const inject=[]; export function apply(){return {Context,createUserMessage,validateJsonSchemaValue,ToolOutputError}}; export function message(text:string){return createUserMessage({content:[{type:'text',text}],source:{kind:'user'}})}; export function output(value:unknown){const violations=validateJsonSchemaValue({type:'object',properties:{quantity:{type:'integer'}},required:['quantity'],additionalProperties:false},value);if(violations.length)throw new ToolOutputError('guarded',violations);return value}\n")
  let preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  let result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result))
  const plugin = await import(`file://${join(f.candidate, result.value.output_path)}`)
  // 编译制品按实际 Runtime 共享模块；隔离检出的依赖目录不代表被选中的 Runtime。
  const nativeRequire = createRequire(process.env.HARNESS_DSH_ENTRY || pluginRequire.resolve('@deepseek-ai/dsh-api-session-controller'))
  const { Context } = await import(new URL(nativeRequire.resolve('@deepseek-ai/cordis'), 'file:').href)
  const { createUserMessage } = await import(new URL(nativeRequire.resolve('@deepseek-ai/dsh-llm'), 'file:').href)
  const { validateJsonSchemaValue, ToolOutputError } = await import(new URL(nativeRequire.resolve('@deepseek-ai/dsh-tools'), 'file:').href)
  assert.deepEqual(plugin.apply(), { Context, createUserMessage, validateJsonSchemaValue, ToolOutputError })
  const message = plugin.message('来自真实原生工厂')
  assert.equal(message.role, 'user'); assert.equal(typeof message.id, 'string'); assert.ok(message.id)
  assert.deepEqual(message.content, [{ type: 'text', text: '来自真实原生工厂' }])
  assert.equal(Object.isFrozen(message), true); assert.equal(Object.isFrozen(message.content[0]), true)
  assert.deepEqual(plugin.output({ quantity: 12 }), { quantity: 12 })
  assert.throws(() => plugin.output({ quantity: 'wrong' }), error => error instanceof ToolOutputError && error.violations.length > 0)
  assert.equal(existsSync(marker), false)
  write(f.root, `${base}/${entry}`, "import {defineWorkflow,registerWorkflowTool,runWorkflow} from '@harness-platform/workflow-runtime'; export const name='graph'; export const inject=['tools','llm']; export function apply(ctx:any){registerWorkflowTool(ctx,defineWorkflow({id:'route',toolName:'route',description:'route',inputSchema:{type:'object'},async run(c){const state=await runWorkflow(c,[{id:'select',async run(){return c.input.quantity>=10?'bulk':'regular'}}]);return {route:state.select}}}))}\n")
  preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result))
  const workflowContracts = [
    [null, 'packages/host/hep-engineering/src/workflow-runtime.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows/runtime.ts'],
    ['@harness-engineering-platform/hep-mcp/workflow-sequence', 'packages/host/hep-mcp/contracts/workflow-sequence.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows/graph.ts'],
    ['@harness-engineering-platform/hep-mcp/fixed-composition', 'packages/host/hep-mcp/contracts/fixed-composition.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows/fixed-composition.ts'],
    ['@harness-engineering-platform/hep-evaluation/model-attempts', 'packages/host/hep-evaluation/contracts/model-attempts.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/evaluation/model-attempts.ts'],
    ['@harness-engineering-platform/hep-evaluation/workflow-model-route', 'packages/host/hep-evaluation/contracts/workflow-model-route.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows/code-only-route.ts'],
    [null, 'packages/host/hep-engineering/src/workflow-model-roles.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows/model-roles.ts'],
  ]
  const program = process.env.HARNESS_PROGRAM_ROOT
  const legacyResolver = 'apps/web/dsh-adapter/src/resolve-runtime.ts'
  for (const [specifier, path, legacy] of workflowContracts) {
    if (specifier) assert.equal(pluginRequire.resolve(specifier), join(program, path))
    const sha256 = createHash('sha256').update(readFileSync(join(program, path))).digest('hex')
    assert.deepEqual(result.value.platform_sources.filter(item => item.path === path), [{ path, sha256 }])
    assert.ok(!result.value.platform_sources.some(item => item.path === legacy))
  }
  assert.ok(result.value.platform_sources.some(item => item.path === 'packages/host/hep-context/contracts/dsh-runtime.ts'))
  assert.ok(!result.value.platform_sources.some(item => item.path === legacyResolver))
  const graph = await import(`file://${join(f.candidate, result.value.output_path)}?graph`)
  let tool; graph.apply({ tools: { register(value) { tool = value } } })
  const response = await tool.execute({ quantity: 10 }, { signal: new AbortController().signal, callId: 'actual', token: Symbol(), agent: { session: { id: 'session' } } })
  assert.equal(response.ok, true); assert.equal(response.result.route, 'bulk')
  assert.equal(response.graph_execution.build_digest, result.value.build_digest)
  assert.equal(response.graph_execution.esm_sha256, result.value.esm_sha256)
  const inspected = inspectAssetBuild(f.data, id)
  assert.equal(inspected.verified, true, JSON.stringify(inspected.reasons))
  const internalImports = [join(program, legacyResolver), ...workflowContracts.flatMap(([specifier, path, legacy]) =>
    [...(specifier ? [specifier] : []), join(program, path), join(program, legacy)])]
  for (const specifier of internalImports) {
    write(f.root, `${base}/${entry}`, `import ${JSON.stringify(specifier)}\nexport const name = 'blocked'\n`)
    const rejected = await handler('preview', { experiment_id: id, entry_path: entry })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.error.code, 'invalid_request', JSON.stringify({ specifier, message: rejected.error.message }))
    assert.match(rejected.error.message, /不能直接导入平台工作流内部实现/)
  }
})
const runtimeDependencies = JSON.parse(readFileSync(join(process.env.HARNESS_PROGRAM_ROOT, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json'), 'utf8')).dependencies
const pythonLock = readFileSync(join(process.env.HARNESS_PROGRAM_ROOT, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/requirements.txt'), 'utf8').trim()
function dependencyHandler(f) {
  const calls = [], handler = createAssetDependenciesHandler(f.data, { command: async (...args) => { calls.push(args); throw new Error('不得调用安装器') } })
  return { calls, handler }
}
test('业务Harness无附加依赖时直接ready，不运行安装器或生成宿主挂载', async t => {
  const f = fixture(t), { calls, handler } = dependencyHandler(f), before = candidateDigest(f.candidate)
  const result = await handler({ experiment_id: id })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.experiment_id, id); assert.equal(result.value.status, 'ready')
  assert.deepEqual(result.value.mounts, []); assert.deepEqual(result.value.environment, {})
  assert.deepEqual(calls, []); assert.equal(candidateDigest(f.candidate), before)
  assert.equal(existsSync(join(f.data, '.hep/state/asset-dependencies')), false)
})
test('标准Runtime内兼容Node声明ready，保留原锁和scripts而不执行', async t => {
  const f = fixture(t), marker = join(f.root, 'install-script-ran')
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, JSON.stringify({ dependencies: { zod: runtimeDependencies.zod }, optionalDependencies: { ws: runtimeDependencies.ws }, peerDependencies: { 'native-peer': '1.0.0' }, peerDependenciesMeta: { 'native-peer': { optional: true } }, scripts: { install: `touch ${marker}` } }))
  const lock = '{"lockfileVersion":3,"packages":{}}\n'
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package-lock.json`, lock)
  const { calls, handler } = dependencyHandler(f), before = candidateDigest(f.candidate)
  const result = await handler({ experiment_id: id, expected_candidate_sha256: before })
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.value.status, 'ready')
  assert.match(result.value.receipt.declarations_sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(result.value.mounts, []); assert.deepEqual(result.value.environment, {})
  assert.equal(readFileSync(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/plugin/package-lock.json'), 'utf8'), lock)
  assert.equal(candidateDigest(f.candidate), before); assert.equal(existsSync(marker), false); assert.deepEqual(calls, [])
})
test('标准Runtime未包含或版本不兼容的Node依赖保持pending，不下载或重写声明', async t => {
  const f = fixture(t), { calls, handler } = dependencyHandler(f)
  for (const dependencies of [{ 'missing-runtime-module': '1.0.0' }, { zod: '999.0.0' }]) {
    write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, JSON.stringify({ dependencies }))
    const before = candidateDigest(f.candidate), result = await handler({ experiment_id: id })
    assert.equal(result.ok, false); assert.equal(result.error.code, 'dependency_pending')
    assert.match(result.error.message, /标准 Runtime 镜像尚未包含兼容依赖/)
    assert.match(result.error.message, new RegExp(Object.keys(dependencies)[0]))
    assert.equal(candidateDigest(f.candidate), before)
    assert.equal(existsSync(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/plugin/node_modules')), false)
    assert.equal(existsSync(join(f.candidate, 'dsh-home/profiles/web/harness-bundle/plugins/plugin/package-lock.json')), false)
  }
  assert.deepEqual(calls, [])
})
test('原生业务插件的可选依赖缺失交由插件装载处理，项目依赖仍是前置条件', t => {
  const f = fixture(t)
  const plugin = `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`
  const dependencies = { 'missing-runtime-module': '1.0.0' }
  write(f.root, plugin, JSON.stringify({ hep: { required: false }, dependencies }))
  assert.equal(resolvePreparedAssetDependencies(f.data, id).status, 'ready')
  write(f.root, plugin, JSON.stringify({ hep: { required: true }, dependencies }))
  assert.match(resolvePreparedAssetDependencies(f.data, id).reasons.join('\n'), /plugins\/plugin.*missing-runtime-module/)
  write(f.root, plugin, JSON.stringify({ hep: { required: false }, dependencies }))
  write(f.root, `${base}/project/package.json`, JSON.stringify({ hep: { required: false }, dependencies }))
  assert.match(resolvePreparedAssetDependencies(f.data, id).reasons.join('\n'), /project\/package.json.*missing-runtime-module/)
})
test('Managed和Workspace声明共用标准Runtime依赖锁，各自缺口明确定位', async t => {
  const f = fixture(t)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/package.json`, JSON.stringify({ dependencies: { zod: runtimeDependencies.zod } }))
  write(f.root, `${base}/project/package.json`, JSON.stringify({ dependencies: { ws: runtimeDependencies.ws } }))
  const ready = resolvePreparedAssetDependencies(f.data, id)
  assert.equal(ready.status, 'ready', JSON.stringify(ready)); assert.deepEqual(ready.mounts, [])
  write(f.root, `${base}/project/package.json`, '{"dependencies":{"missing-runtime-module":"1.0.0"}}')
  const pending = resolvePreparedAssetDependencies(f.data, id)
  assert.equal(pending.status, 'pending'); assert.match(pending.reasons.join('\n'), /project\/package.json/)
})
test('原生 Harness Bundle 与项目目录共享 Runtime 核对并忽略 DSH 原生链接', t => {
  const f = fixture(t), profile = 'dsh-home/profiles/web', bundle = profile + '/harness-bundle'
  const readyHarness = readFileSync(join(f.candidate, 'harness.yaml'), 'utf8')
  write(f.candidate, 'harness.yaml', dump({ ...load(readyHarness), schema_version: '2.0' }))
  f.git('add', '--', `${base}/harness.yaml`)
  f.git('commit', '-m', '冻结退役测试来源')
  const retiredCommit = f.git('rev-parse', 'HEAD')
  writeNativeHarnessFixture(f.root, f.candidate, 'alpha')
  write(f.root, `${base}/harness.yaml`, "schema_version: '3.0'\nagent: {id: alpha}\nloadable_assets: {home: dsh-home, profile: web, preset_id: alpha}\nproject_workspace: {path: project}\n")
  write(f.root, `${base}/${profile}/package.json`, '{"dependencies":{"@hep-business/local":"link:./harness-bundle","@deepseek-ai/dsh-web-app":"0.4.0-rc.1"}}')
  write(f.root, `${base}/${bundle}/plugins/native/package.json`, JSON.stringify({
    dependencies: { zod: runtimeDependencies.zod }, peerDependencies: { '@deepseek-ai/dsh-agent': '0.4.0-rc.1' },
  }))
  write(f.root, `${base}/project/package.json`, '{"dependencies":{"missing-runtime-module":"1.0.0"}}')
  const blocked = resolvePreparedAssetDependencies(f.data, id)
  assert.equal(blocked.status, 'pending', JSON.stringify(blocked))
  assert.match(blocked.reasons.join('\n'), /project\/package.json.*missing-runtime-module/)
  write(f.root, `${base}/project/package.json`, JSON.stringify({ dependencies: { ws: runtimeDependencies.ws } }))
  const ready = resolvePreparedAssetDependencies(f.data, id)
  assert.equal(ready.status, 'ready', JSON.stringify(ready))
  assert.deepEqual(ready.mounts, [])
  assert.deepEqual(ready.environment, {})
  assert.match(ready.receipt.declarations_sha256, /^[a-f0-9]{64}$/)
  const retired = resolvePreparedAssetDependencies(f.data, `${id}@${retiredCommit}`)
  assert.equal(retired.status, 'pending')
  assert.match(retired.reasons.join('\n'), /旧装载合同已退役/)
})

test('依赖核对只接受当前资产摘要，拒绝过时请求且不保留安装门闩', async t => {
  const f = fixture(t), { calls, handler } = dependencyHandler(f), before = candidateDigest(f.candidate)
  assert.equal((await handler({ experiment_id: id, expected_candidate_sha256: before })).ok, true)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, JSON.stringify({ dependencies: { zod: runtimeDependencies.zod } }))
  const changed = candidateDigest(f.candidate), conflict = await handler({ experiment_id: id, expected_candidate_sha256: before })
  assert.equal(conflict.ok, false); assert.equal(conflict.error.code, 'conflict')
  assert.equal(candidateDigest(f.candidate), changed)
  assert.equal((await handler({ experiment_id: id, expected_candidate_sha256: changed })).ok, true)
  assert.deepEqual(calls, [])
})
test('取消依赖核对返回aborted，后续正常请求仍可继续且从不执行安装器', async t => {
  const f = fixture(t), { calls, handler } = dependencyHandler(f), cancelled = new AbortController()
  cancelled.abort()
  const result = await handler({ experiment_id: id }, cancelled.signal)
  assert.equal(result.ok, false); assert.equal(result.error.code, 'aborted')
  assert.equal((await handler({ experiment_id: id }, new AbortController().signal)).ok, true)
  assert.deepEqual(calls, [])
})
test('Python静态声明和现有hash锁由标准Runtime核对，不产生wheel或PYTHONPATH', async t => {
  const f = fixture(t), { calls, handler } = dependencyHandler(f), declaration = 'dsh-home/profiles/web/harness-bundle/plugins/python/requirements.txt'
  write(f.root, `${base}/${declaration}`, pythonLock.split(' --hash=')[0] + '\n')
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/python/requirements.lock.txt`, pythonLock + '\n')
  const before = candidateDigest(f.candidate), ready = await handler({ experiment_id: id })
  assert.equal(ready.ok, true, JSON.stringify(ready)); assert.equal(ready.value.status, 'ready')
  assert.deepEqual(ready.value.mounts, []); assert.deepEqual(ready.value.environment, {})
  assert.equal(candidateDigest(f.candidate), before)
  write(f.root, `${base}/${declaration}`, 'missing-runtime-package==1.0.0\n')
  const pending = await handler({ experiment_id: id })
  assert.equal(pending.ok, false); assert.equal(pending.error.code, 'dependency_pending')
  assert.match(pending.error.message, /missing-runtime-package/)
  assert.deepEqual(calls, [])
})
test('Python项目只读取静态dependencies，本地安装来源保持pending且不执行构建后端', async t => {
  const f = fixture(t), { calls, handler } = dependencyHandler(f)
  const requirement = pythonLock.split(' --hash=')[0], marker = join(f.root, 'backend-ran')
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/python/pyproject.toml`, `[project]\nname="python-tool"\nversion="1.0.0"\ndependencies = ["${requirement}"]\n[build-system]\nbuild-backend="must-not-execute"\n`)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/python/backend.py`, `open(${JSON.stringify(marker)},'w').write('bad')\n`)
  assert.equal((await handler({ experiment_id: id })).ok, true)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/python/pyproject.toml`, '[project]\ndependencies = ["quote-tool @ file:///untrusted/project"]\n')
  const pending = await handler({ experiment_id: id })
  assert.equal(pending.ok, false); assert.match(pending.error.message, /Python 依赖/)
  assert.equal(existsSync(marker), false); assert.deepEqual(calls, [])
})
test('Git tag固定依赖来源，当前dirty声明不会污染所选历史Harness', async t => {
  const f = fixture(t)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, JSON.stringify({ dependencies: { zod: runtimeDependencies.zod } }))
  f.git('add', '.'); f.git('commit', '-m', 'standard dependencies'); f.git('tag', 'release/v1')
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, '{"dependencies":{"missing-runtime-module":"1.0.0"}}')
  assert.equal(resolvePreparedAssetDependencies(f.data, id).status, 'pending')
  const fixed = resolvePreparedAssetDependencies(f.data, 'business:alpha@release%2Fv1')
  assert.equal(fixed.status, 'ready', JSON.stringify(fixed)); assert.deepEqual(fixed.mounts, [])
})
test('模型投影只提供 Agent 和已验目录时，按固定变体核对依赖并拒绝错绑', t => {
  const f = fixture(t), draft = 'business:alpha/variants/VAR-deps'
  const temp = join(dirname(f.root), 'source')
  cpSync(f.candidate, temp, { recursive: true })
  const directory = join(f.candidate, 'variants/VAR-deps')
  cpSync(temp, directory, { recursive: true })
  f.git('add', '.')
  f.git('commit', '-m', 'freeze variant dependency contract')
  const sha = f.git('rev-parse', 'HEAD')
  const source = businessSource(f.data, draft + '@' + sha)
  const fixed = join(source.repository_root, source.asset_root)
  write(f.root, `${base}/variants/VAR-deps/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, '{"dependencies":{"missing-runtime-module":"1.0.0"}}')
  const selected = { path: fixed, assertOrigin: assertRuntimeCandidateOrigin }
  assert.equal(resolvePreparedAssetDependencies(f.data, id, {}, selected).status, 'ready')
  assert.equal(resolvePreparedAssetDependencies(f.data, id, {}, { ...selected, path: directory }).status, 'pending')
  assert.equal(resolvePreparedAssetDependencies(f.data, 'business:alpha/variants/VAR-other', {}, selected).status, 'pending')
  const unverified = resolvePreparedAssetDependencies(f.data, id, {}, { path: fixed })
  assert.equal(unverified.status, 'pending')
  assert.match(unverified.reasons.join('；'), /候选|Candidate/)
})
test('构建回执只保存业务Harness，固定Git tag可检查但不能写入', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  const preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.candidate_sha256, candidateDigest(f.candidate))
  assert.equal(f.change().asset_builds[entry].candidate_sha256, undefined, '回执不保存包含其自身的整体摘要')
  assert.equal(existsSync(join(f.data, 'evolution')), false)
  f.git('add', '.'); f.git('commit', '-m', 'built Harness'); f.git('tag', 'built/v1')
  const selector = 'business:alpha@built%2Fv1', source = businessSource(f.data, selector)
  const fixedCandidate = join(source.repository_root, base), before = candidateDigest(fixedCandidate)
  assert.equal(inspectAssetBuild(f.data, selector, entry).verified, true)
  const fixedPreview = await handler('preview', { experiment_id: selector, entry_path: entry })
  assert.equal(fixedPreview.ok, true, JSON.stringify(fixedPreview))
  const refused = await handler('build', { experiment_id: selector, entry_path: entry, expected_candidate_sha256: fixedPreview.value.candidate_sha256, expected_preview_sha256: fixedPreview.value.preview_sha256 })
  assert.equal(refused.ok, false); assert.match(refused.error.message, /只读/)
  assert.equal(candidateDigest(fixedCandidate), before)
  assert.equal((await handler('preview', { experiment_id: 'EXP-alpha-001-r123456abcdef', entry_path: entry })).error.code, 'invalid_request')
})
test('真实标准镜像zod依赖从准备资源编译和装载，声明变化后回执失效', async t => {
  const f = fixture(t), handler = createAssetBuildHandler(f.data)
  const modules = standardNodeModulesRoot(process.env.HARNESS_PROGRAM_ROOT, process.arch === 'arm64' ? 'arm64' : 'amd64')
  assert.equal(JSON.parse(readFileSync(join(modules, 'zod/package.json'), 'utf8')).version, runtimeDependencies.zod)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, JSON.stringify({ dependencies: { zod: runtimeDependencies.zod } }))
  write(f.root, `${base}/${entry}`, "import {z} from 'zod'; export function apply(value:unknown){return z.string().parse(value)}\n")
  assert.equal(resolvePreparedAssetDependencies(f.data, id).status, 'ready')
  const preview = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.ok(preview.value.source_files.some(item => item.path === 'dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json'))
  assert.match(preview.value.compiler.standard_lock_sha256, /^[a-f0-9]{64}$/)
  const result = await handler('build', { experiment_id: id, entry_path: entry, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: preview.value.preview_sha256 })
  assert.equal(result.ok, true, JSON.stringify(result))
  const plugin = await import(`file://${join(f.candidate, result.value.output_path)}`)
  assert.equal(plugin.apply('fixture'), 'fixture'); assert.throws(() => plugin.apply(7))
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, true)
  write(f.root, `${base}/${entry}`, "import {z} from 'zod'; export const value:string=z.number().parse(1)\n")
  const typeError = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(typeError.ok, false); assert.equal(typeError.error.code, 'build_failed')
  assert.match(typeError.error.message, /TypeScript 检查失败/)
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, '{"dependencies":{"zod":"999.0.0"}}')
  assert.equal(inspectAssetBuild(f.data, id, entry).verified, false)
  assert.deepEqual(assetBuildReviewEvidence(f.data, id).generated, [])
  const incompatible = await handler('preview', { experiment_id: id, entry_path: entry })
  assert.equal(incompatible.ok, false); assert.equal(incompatible.error.code, 'dependency_pending')
})
test('标准编译资源缺失或错版明确pending，不回退平台自身不同版本（隔离资源夹具）', async t => {
  const f = fixture(t), originalProgram = process.env.HARNESS_PROGRAM_ROOT, program = join(dirname(f.data), 'program')
  for (const path of ['packages/tooling/hep-deploy/platform-support/plugin/package.json', 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml', 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json', 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package-lock.json']) {
    write(program, path, readFileSync(join(originalProgram, path)))
  }
  symlinkSync(join(originalProgram, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  t.after(overrideProgramRoot(program))
  write(f.root, `${base}/dsh-home/profiles/web/harness-bundle/plugins/plugin/package.json`, JSON.stringify({ dependencies: { zod: runtimeDependencies.zod } }))
  write(f.root, `${base}/${entry}`, "import {z} from 'zod'; export function apply(value:unknown){return z.string().parse(value)}\n")
  const handler = createAssetBuildHandler(f.data)
  for (const actual of [undefined, '999.0.0']) {
    if (actual) write(program, '.hep/toolchain/installed/standard-node/node_modules/zod/package.json', JSON.stringify({ name: 'zod', version: actual }))
    const result = await handler('preview', { experiment_id: id, entry_path: entry })
    assert.equal(result.ok, false); assert.equal(result.error.code, 'dependency_pending', JSON.stringify(result))
    assert.match(result.error.message, actual ? /实际 999.0.0/ : /未准备/)
    assert.match(result.error.message, /release-prepare/)
    assert.equal(existsSync(join(f.candidate, entry.replace('.ts', '.mjs'))), false)
  }
})
