import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { inspectDshInternals } from '../../dsh/boundary.mts'
import { installedBusinessBuildDirectory, restoreWorkspaceBusinessOutputs, verifyWorkspaceBusinessOutputs } from '../../business-build.mts'
import { bundlePaths } from '../../bundle-layout.mts'
import { collectEntries } from '../../manifest.mts'
import { pluginCatalogSourcePath, readProgramPluginCatalog } from '../../../../host/hep-context/contracts/plugin-catalog.ts'
import { currentHarnessContractPath } from '../../../../host/hep-assets/contracts/business-asset-contract.ts'
import { defaultAssetRoot } from '../../../../host/hep-context/contracts/paths.ts'
import { businessAgentsRoot } from '../../../../host/hep-context/contracts/workspace.ts'

const project = fileURLToPath(new URL('../../../../../', import.meta.url))
const lockPath = 'packages/runtime/hep-business-runtime/adapter/source.lock.json'
const cli = join(project, 'apps/cli/dsh.mts')
const samplePluginDirectory = 'dsh-home/profiles/web/harness-bundle/plugins'
const sampleSource = `agents/sample/${samplePluginDirectory}/hello.ts`

function testSources(t, { historicalTypeProject = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-dsh-contract-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const program = join(root, 'program'), business = join(root, 'business-agents'), native = join(root, 'upstream')
  const data = join(root, 'data')
  const write = (dir, name, contents) => {
    const file = join(dir, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
  const git = (dir, ...args) => {
    const result = spawnSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const version = '0.0.0-test.1', pnpm = 'pnpm@11.28.5'
  const upstreamLock = 'lockfileVersion: "9.0"\n'
  mkdirSync(native)
  mkdirSync(data)
  git(native, 'init', '-q')
  git(native, 'config', 'user.name', 'fixture')
  git(native, 'config', 'user.email', 'fixture@example.invalid')
  write(native, 'package.json', { version, packageManager: pnpm })
  write(native, 'pnpm-lock.yaml', upstreamLock)
  git(native, 'add', '.')
  git(native, 'commit', '-qm', '建立 DSH 合同夹具')
  git(native, 'tag', 'v' + version)
  const candidate = {
    schema_version: '1.1', repository: 'https://example.invalid/dsh.git',
    commit: git(native, 'rev-parse', 'HEAD'), tree: git(native, 'rev-parse', 'HEAD^{tree}'),
    cli_package: '@deepseek-ai/dsh', cli_version: version, package_manager: pnpm,
    pnpm_lock_sha256: createHash('sha256').update(upstreamLock).digest('hex'),
    node_base: 'node:24-bookworm-slim',
    local_image_tag: 'hep_standard_image:' + git(native, 'rev-parse', 'HEAD').slice(0, 9),
  }
  write(program, lockPath, candidate)
  write(program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json', { dependencies: {} })
  const catalog = readProgramPluginCatalog(project)
  write(program, pluginCatalogSourcePath, catalog)
  for (const directory of Object.values(catalog.packages)) {
    const path = join(directory, 'package.json')
    const { type, exports } = JSON.parse(readFileSync(join(project, path), 'utf8'))
    write(program, path, { type, exports })
  }
  const compilerOptions = { target: 'ES2023', module: 'NodeNext', skipLibCheck: true, strict: true, allowJs: true, allowImportingTsExtensions: true }
  if (historicalTypeProject) {
    write(program, 'packages/tooling/hep-deploy/platform-support/plugin/tsconfig.json', { compilerOptions, include: ['src/**/*.ts'] })
  } else {
    write(program, 'tsconfig.base.json', { compilerOptions })
    write(program, 'tsconfig.platform.json', { extends: './tsconfig.base.json', include: ['packages/tooling/hep-deploy/platform-support/plugin/src/**/*.ts'] })
  }
  symlinkSync(join(project, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  write(program, 'packages/tooling/hep-deploy/platform-support/plugin/src/index.ts', 'export const platform = true\n')
  const contractPath = join(businessAgentsRoot(defaultAssetRoot()), currentHarnessContractPath)
  write(business, currentHarnessContractPath, readFileSync(contractPath, 'utf8'))
  write(business, 'agents/sample/harness.yaml', { schema_version: '3.0', agent: { id: 'sample' },
    loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'sample' } })
  write(business, sampleSource, 'import { formatLabel } from "@deepseek-ai/dsh-contract-fixture"\nexport const label = formatLabel("item")\n')
  write(native, 'packages/fixture/labels/package.json', {
    name: '@deepseek-ai/dsh-contract-fixture', exports: { '.': { types: './index.d.ts' } },
  })
  write(native, 'packages/fixture/labels/index.d.ts', 'export function formatLabel(value: string): string\n')
  const invoke = (bound, executable, prefix, ...args) => {
    const result = spawnSync(executable, [...prefix, ...args, '--program-root', program, '--business-root', business, '--json'],
      { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...(bound ? { HARNESS_ASSET_ROOT: data, HARNESS_BUSINESS_AGENTS_ROOT: business } : {}) } })
    assert.ok(result.stdout, result.stderr)
    return { code: result.status, receipt: JSON.parse(result.stdout) }
  }
  return { root, program, business, native, version, candidate, write, git, data,
    run: invoke.bind(undefined, false, process.execPath, [cli]), runBound: invoke.bind(undefined, true, process.execPath, [cli]),
    runPlatform: invoke.bind(undefined, true, join(project, 'packages/tooling/hep-deploy/platform-support/hep'), ['dsh']) }
}

test('C-EXT-02 从锁定声明读取签名，破坏性变化定位到业务插件文件和行', t => {
  const { native, write, run } = testSources(t)
  const first = run('check', '--declarations', native)
  assert.equal(first.code, 0, JSON.stringify(first.receipt))
  write(native, 'packages/fixture/labels/index.d.ts', 'export function formatLabel(value: number): string\n')
  const broken = run('check', '--declarations', native)
  assert.equal(broken.code, 1)
  assert.equal(broken.receipt.id, 'C-EXT-02')
  const diagnostic = broken.receipt.findings.find(item => item.path.endsWith(sampleSource))
  assert.ok(diagnostic)
  assert.equal(diagnostic.line, 2)
  assert.match(diagnostic.message, /TS2345/)
})

test('C-EXT-02 拒绝旧 Harness，即使旧插件源码仍在工作区', t => {
  const { business, native, write, run } = testSources(t)
  const retiredSource = 'agents/sample/dsh/managed/hello.ts'
  write(business, retiredSource, readFileSync(join(business, sampleSource), 'utf8'))
  rmSync(join(business, sampleSource))
  write(business, 'agents/sample/harness.yaml', { schema_version: '2.0', loadable_assets: { home: 'dsh', profile: 'web' } })
  const rejected = run('check', '--declarations', native)
  assert.equal(rejected.code, 1)
  assert.match(rejected.receipt.error, /agents\/sample\/harness\.yaml 必须使用 Harness v3 和 dsh-home/)
  write(business, 'agents/sample/harness.yaml', 'fixture\n')
  const invalid = run('check', '--declarations', native)
  assert.equal(invalid.code, 1)
  assert.match(invalid.receipt.error, /Harness 运行声明必须是对象/)
})

test('hep dsh check 使用 H05 工作流 SDK 源码并定位业务签名不兼容', t => {
  const { program, business, native, write, runPlatform } = testSources(t)
  const sdk = 'packages/host/hep-engineering/src/workflow-runtime.ts'
  const source = sampleSource
  const old = 'packages/tooling/hep-deploy/platform-support/plugin/src/workflows/runtime.ts'
  assert.equal(existsSync(join(program, old)), false)
  write(business, source, 'import { defineWorkflow } from "@harness-platform/workflow-runtime"\nexport const definition = defineWorkflow({ id: "catalog" })\n')
  write(program, sdk, 'export function defineWorkflow(value: { id: string }) { return value }\n')
  const ready = runPlatform('check', '--declarations', native)
  assert.equal(ready.code, 0, JSON.stringify(ready.receipt))
  assert.equal(ready.receipt.id, 'C-EXT-02')
  assert.equal(ready.receipt.sources.platform, 2)
  write(program, sdk, 'export function defineWorkflow(value: { id: number }) { return value }\n')
  const incompatible = runPlatform('check', '--declarations', native)
  assert.equal(incompatible.code, 1)
  assert.ok(incompatible.receipt.findings.some(item => item.path === join(business, source) && item.line === 2 && /TS2322/.test(item.message)))
})

test('C-EXT-02 从指定程序根识别包目录并拒绝不一致的源码入口', t => {
  const { program, native, write, run } = testSources(t)
  const path = 'packages/host/hep-mcp/package.json'
  const valid = run('check', '--declarations', native)
  assert.equal(valid.code, 0, JSON.stringify(valid.receipt))
  const manifest = JSON.parse(readFileSync(join(program, path), 'utf8'))
  manifest.exports['./mcp-configuration-scope'] = './contracts/other.ts'
  write(program, path, manifest)
  const result = run('check', '--declarations', native)
  assert.equal(result.code, 1)
  assert.match(result.receipt.error, /缺少唯一的业务构建公开源码：@harness-engineering-platform\/hep-mcp\/mcp-configuration-scope/)
})

test('C-EXT-02 平台适配器使用依赖声明并检查可空值', t => {
  const { program, native, write, run } = testSources(t, { historicalTypeProject: true })
  const manifestPath = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
  const manifest = JSON.parse(readFileSync(join(program, manifestPath), 'utf8'))
  const dependency = join(project, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/kysely')
  manifest.dependencies = { kysely: JSON.parse(readFileSync(join(dependency, 'package.json'), 'utf8')).version }
  write(program, manifestPath, manifest)
  const packageRoot = 'packages/host/hep-persistence-postgres'
  const modules = join(program, packageRoot, 'node_modules')
  mkdirSync(modules)
  symlinkSync(dependency, join(modules, 'kysely'))
  write(program, join(packageRoot, 'contracts/type-fixture.ts'), [
    'import { createRequire } from "node:module"',
    'const { sql } = createRequire(import.meta.url)("kysely") as typeof import("kysely")',
    'type Database = Parameters<ReturnType<typeof sql>["execute"]>[0]',
    'type Read = <T>(query: () => Promise<T>) => Promise<T>',
    'export async function row(db: Database, read: Read, id: unknown): Promise<{ id?: string }> {',
    '  if (id !== undefined && typeof id !== "string") throw Error("invalid id")',
    '  const { rows } = await read(() => sql<{ id?: string }>`select ${id} as id`.execute(db))',
    '  return rows[0] ?? { id }',
    '}',
  ].join('\n'))
  const adapter = 'apps/web/dsh-adapter/src/type-fixture.ts'
  const entry = `export { row } from "../../../../${packageRoot}/contracts/type-fixture.ts"\n`
  write(program, adapter, entry)
  const ready = run('check', '--declarations', native)
  assert.equal(ready.code, 0, JSON.stringify(ready.receipt))
  write(program, adapter, entry + 'export const invalid: string = undefined\n')
  const invalid = run('check', '--declarations', native)
  assert.equal(invalid.code, 1)
  assert.ok(invalid.receipt.findings.some(item => item.path === adapter && item.line === 2 && /TS2322/.test(item.message)))
})

test('C-EXT-02 当前程序根缺少聚合 TypeScript 工程时给出诊断', t => {
  const { program, native, write, run } = testSources(t, { historicalTypeProject: true })
  write(program, 'tsconfig.base.json', { compilerOptions: {} })
  const result = run('check', '--declarations', native)
  assert.equal(result.code, 1)
  assert.ok(result.receipt.findings.some(item => /TS5083.*tsconfig\.platform\.json/.test(item.message)))
})

test('C-EXT-02 使用工作区核验的业务导出及平台框架合同', t => {
  const { program, business, native, data, write, runBound } = testSources(t)
  const packagePath = `${samplePluginDirectory}/labels`
  const path = `agents/sample/${packagePath}`, module = 'export const label = "sample"\n'
  write(business, join(path, 'package.json'), { exports: { './label': './label.mjs' } })
  write(business, join(path, 'label.mjs'), module)
  write(data, 'workspace.json', { extensions: [{ imports: { '@hep-extension/inspection-report': {
    source: 'business:sample', package: packagePath, export: './label',
    sha256: createHash('sha256').update(module).digest('hex'),
  } } }] })
  write(program, 'packages/tooling/hep-deploy/platform-support/plugin/src/mcp/formatter.ts', 'export function format(value: string): string { return value }\n')
  write(program, 'packages/tooling/hep-deploy/platform-support/plugin/src/index.ts', 'import { label } from "@hep-extension/inspection-report"\nimport { format } from "@harness-platform/mcp/formatter"\nexport const value = format(label)\n')
  const check = () => runBound('check', '--declarations', native)
  const compatible = check()
  assert.equal(compatible.code, 0, JSON.stringify(compatible.receipt))
  write(program, 'packages/tooling/hep-deploy/platform-support/plugin/src/mcp/formatter.ts', 'export function format(value: number): number { return value }\n')
  const incompatible = check()
  assert.equal(incompatible.code, 1)
  assert.ok(incompatible.receipt.findings.some(item => item.path.endsWith('src/index.ts') && item.line === 3 && /TS2345/.test(item.message)))
  write(business, join(path, 'label.mjs'), 'export const label = 42\n')
  const altered = check()
  assert.equal(altered.code, 1)
  assert.ok(altered.receipt.findings.some(item => item.path.endsWith('src/index.ts') && item.line === 1 && /TS2307/.test(item.message)))
})

test('C-EXT-02 从当前业务回执装载声明并保留真实源码诊断', t => {
  const { root, business, native, version, data, write, git, runBound } = testSources(t)
  const plugin = `agents/sample/${samplePluginDirectory}/label`
  const declaration = 'lib/label.d.ts'
  const outputs = ['lib/label.js', declaration]
  const inputs = ['package.json', 'package-lock.json', 'src']
  write(business, '.gitignore', 'lib/\n')
  write(business, join(plugin, 'package.json'), { name: 'fixture-label', scripts: { build: 'node build.mjs' }, hep: { build: { inputs, outputs } } })
  write(business, join(plugin, 'package-lock.json'), { lockfileVersion: 3 })
  const source = join(plugin, 'src/index.ts')
  write(business, source, 'import { text } from "../lib/label.js"\nimport { formatLabel } from "@deepseek-ai/dsh-contract-fixture"\nexport const label = formatLabel(text)\n')
  git(business, 'init', '-q')
  git(business, 'config', 'user.name', 'fixture')
  git(business, 'config', 'user.email', 'fixture@example.invalid')
  git(business, 'add', '.')
  git(business, 'commit', '-qm', '固定业务插件夹具')
  const commit = git(business, 'rev-parse', 'HEAD')

  const check = () => runBound('check', '--declarations', native)
  const missing = check()
  assert.equal(missing.code, 1)
  assert.ok(missing.receipt.findings.some(item => /业务插件构建产物尚未准备/.test(item.message)))

  const media = join(root, 'media')
  for (const path of ['agents/sample/harness.yaml', source, ...inputs.slice(0, 2).map(file => join(plugin, file))]) {
    write(media, join(bundlePaths.business, path), readFileSync(join(business, path), 'utf8'))
  }
  const text = 'export declare const text: string\n'
  write(media, join(bundlePaths.business, plugin, declaration), text)
  write(media, join(bundlePaths.business, plugin, outputs[0]), 'export const text = "sample"\n')
  const manifest = { workspace: { repositories: [{ name: 'business' }] }, files: collectEntries(media) }
  restoreWorkspaceBusinessOutputs(data, commit, verifyWorkspaceBusinessOutputs(media, manifest))
  assert.equal(existsSync(join(business, plugin, 'lib')), false)
  const ready = check()
  assert.equal(ready.code, 0, JSON.stringify(ready.receipt))
  assert.equal(existsSync(join(business, plugin, 'lib')), false)

  const stale = 'export declare const text: number\n'
  write(business, join(plugin, declaration), stale)
  write(business, join(plugin, outputs[0]), 'export const text = 1\n')
  const shadowed = check()
  assert.equal(shadowed.code, 0, JSON.stringify(shadowed.receipt))
  assert.equal(readFileSync(join(business, plugin, declaration), 'utf8'), stale)
  assert.equal(git(business, 'status', '--porcelain'), '')

  write(native, 'packages/fixture/labels/index.d.ts', 'export function formatLabel(value: boolean): string\n')
  const upgrade = runBound('upgrade', '--to', 'v' + version, '--source', native, '--declarations', native, '--dry-run')
  assert.equal(upgrade.code, 1)
  const finding = upgrade.receipt.api.findings.find(item => item.path === join(business, source))
  assert.equal(finding?.line, 3)
  assert.match(finding.message, /TS2345/)
  write(native, 'packages/fixture/labels/index.d.ts', 'export function formatLabel(value: string): string\n')

  const cache = join(data, installedBusinessBuildDirectory)
  const entry = join(cache, readdirSync(cache)[0], 'files', declaration)
  writeFileSync(entry, stale)
  const damaged = check()
  assert.equal(damaged.code, 1)
  assert.ok(damaged.receipt.findings.some(item => /业务插件构建缓存校验失败/.test(item.message)))
  writeFileSync(entry, text)
  git(business, 'commit', '--allow-empty', '-qm', '仅变化来源提交')
  const mismatched = check()
  assert.equal(mismatched.code, 1)
  assert.ok(mismatched.receipt.findings.some(item => /业务插件构建产物尚未准备/.test(item.message)))
})

test('C-EXT-01 拦截非公开导入、闭包解析和哈希 CSS 类名', () => {
  const source = [
    'import { value } from "@deepseek-ai/dsh-foo/src/internal.ts"',
    'const value = createRequire(resolveRuntimeRequire("@deepseek-ai/dsh-foo").resolve("@deepseek-ai/dsh-foo"))',
    'const css = ".AbCd12_heroRow { color: inherit; }"',
    'import { apply } from "@deepseek-ai/dsh-foo/client"',
  ].join('\n')
  assert.deepEqual(inspectDshInternals('example.ts', source).map(item => item.line), [1, 2, 3])
})

test('C-EXT-02 拒绝候选源码中的未发布私有包，即使仓库内有声明导出', t => {
  const { native, write, run } = testSources(t)
  write(native, 'packages/fixture/labels/package.json', {
    name: '@deepseek-ai/dsh-contract-fixture', private: true, exports: { '.': { types: './index.d.ts' } },
  })
  write(native, 'packages/fixture/public/package.json', {
    name: '@deepseek-ai/dsh-public-fixture', exports: { '.': { types: './index.d.ts' } },
  })
  write(native, 'packages/fixture/public/index.d.ts', 'export const title: string\n')
  const result = run('check', '--declarations', native)
  assert.equal(result.code, 1)
  assert.ok(result.receipt.findings.some(item => item.path.endsWith(sampleSource) && item.message.includes('缺少锁定版公开类型声明')))
})

test('Runtime 构建仅核对平台 API，业务诊断由完整候选检查阻断', async t => {
  for (const brokenPlatform of [false, true]) {
    await t.test(brokenPlatform ? '平台接口不兼容时不调用 Docker' : '业务接口诊断保留在联合检查中', t => {
      verifyRuntimeApiPreflight(t, brokenPlatform)
    })
  }
})

function verifyRuntimeApiPreflight(t, brokenPlatform) {
  const { root, program, business, native, write, run } = testSources(t)
  write(native, 'packages/fixture/labels/index.d.ts', 'export function formatLabel(value: number): string\n')
  const platformSource = 'packages/tooling/hep-deploy/platform-support/plugin/src/index.ts'
  if (brokenPlatform) write(program, platformSource, readFileSync(join(business, sampleSource), 'utf8'))
  const combined = run('check', '--declarations', native)
  assert.equal(combined.code, 1)
  assert.equal(combined.receipt.id, 'C-EXT-02')
  assert.ok(combined.receipt.findings.some(item => item.path.endsWith(sampleSource) && /TS2345/.test(item.message)))
  const build = 'packages/runtime/hep-business-runtime/adapter/build-image.sh'
  copyFileSync(join(project, build), join(program, build))
  mkdirSync(join(program, 'apps/cli'), { recursive: true })
  symlinkSync(cli, join(program, 'apps/cli/dsh.mts'))
  write(program, 'packages/tooling/hep-deploy/platform-support/tool-env.sh', [
    'export HEP_APT_MIRROR=test HEP_NPM_REGISTRY=test HEP_PIP_INDEX_URL=test',
    'hep_command_storage() {',
    '  mkdir -p -- "$1/.tmp/work"',
    '  TMPDIR="$(mktemp -d -- "$1/.tmp/work/test-image-preflight-XXXXXX")"',
    '  export TMPDIR',
    '}',
    '',
  ].join('\n'))
  write(program, 'scripts/check/runner.mts', `import assert from 'node:assert/strict'
assert.deepEqual(process.argv.slice(-4), ['--point', 'B', '--id', 'C-DEP-07'])
`)
  const docker = join(root, 'bin/docker')
  write(root, 'bin/docker', '#!/usr/bin/env bash\nprintf touched > "$HEP_DOCKER_TEST_MARKER"\nexit 99\n')
  chmodSync(docker, 0o755)
  const marker = join(root, 'docker.called')
  const result = spawnSync('bash', [join(program, build), '--declarations', native], { encoding: 'utf8', timeout: 30000, env: {
    ...process.env, PATH: `${dirname(docker)}:${process.env.PATH}`, HEP_DOCKER_TEST_MARKER: marker,
    HEP_NODE: process.execPath, HEP_PYTHON: process.execPath, HEP_PNPM: 'fixture',
    HARNESS_BUSINESS_AGENTS_ROOT: business,
  } })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /DSH-RUNTIME-API/)
  assert.ok(!result.stderr.includes(sampleSource))
  if (brokenPlatform) {
    assert.ok(result.stderr.includes(platformSource))
    assert.match(result.stderr, /"line": 2/)
    assert.ok(!existsSync(marker))
  } else {
    assert.match(result.stderr, /docker buildx version 失败/)
    assert.ok(existsSync(marker))
  }
}

test('标签预演记录完整候选身份，回滚校验来源后只写锁', t => {
  const { candidate, root, program, native, version, write, git, run } = testSources(t)
  const tag = 'dsh-v' + version
  git(native, 'tag', tag)
  const previous = { ...candidate, commit: 'a'.repeat(40), tree: 'b'.repeat(40), local_image_tag: 'hep_standard_image:aaaaaaaaa' }
  write(program, lockPath, previous)
  const planned = run('upgrade', '--to', tag, '--source', native, '--declarations', native, '--dry-run')
  assert.equal(planned.code, 0, JSON.stringify(planned.receipt))
  assert.deepEqual(planned.receipt.previous, previous)
  assert.deepEqual(planned.receipt.candidate, candidate)
  assert.equal(planned.receipt.phases.find(item => item.id === 'image').state, 'pending')
  assert.deepEqual(JSON.parse(readFileSync(join(program, lockPath))), previous)
  const stagedPath = join(root, 'candidate-lock.json')
  const staged = run('upgrade', '--to', 'v' + version, '--source', native, '--declarations', native, '--stage-lock', stagedPath)
  assert.equal(staged.code, 0, JSON.stringify(staged.receipt))
  assert.deepEqual(JSON.parse(readFileSync(stagedPath)), candidate)
  assert.deepEqual(JSON.parse(readFileSync(join(program, lockPath))), previous)
  const receipt = join(root, 'report.json')
  write(root, 'report.json', planned.receipt)
  assert.equal(run('rollback', '--from', receipt).code, 1)
  write(program, lockPath, candidate)
  assert.equal(run('rollback', '--from', receipt).receipt.applied, false)
  assert.deepEqual(JSON.parse(readFileSync(join(program, lockPath))), candidate)
  const restored = run('rollback', '--from', receipt, '--apply')
  assert.equal(restored.code, 0, JSON.stringify(restored.receipt))
  assert.equal(restored.receipt.applied, true)
  assert.deepEqual(JSON.parse(readFileSync(join(program, lockPath))), previous)
})
