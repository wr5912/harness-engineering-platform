import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { repositoryContext } from './git-files.mts'
import { checkPluginCatalog } from './plugin-catalog.mts'
import { checkManagementHostBundle, managementHostPatch } from './management-host-bundle.mts'
import { checkEvaluationRuntime, checkProductCli, checkProfileBundleRuntime, checkResearchInspection } from './typescript-entrypoints.mts'
import { nativeManagementPackages, nativePlugins, pluginCatalogSourcePath } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { findRetiredPluginArtifacts } from '../../packages/host/hep-context/contracts/plugin-retirement.ts'
import { createBusinessRuntimePatch, type BusinessRuntimeConfig } from '../../packages/runtime/hep-business-runtime/contracts/boot.ts'

const programRoot = fileURLToPath(new URL('../../', import.meta.url))
const { read: readOptional, allFiles } = repositoryContext(programRoot, 'L', false, false)
const read = (path: string) => readOptional(path)!
const catalogPath = pluginCatalogSourcePath
const platformSupport = 'packages/tooling/hep-deploy/platform-support'
const profilePath = `${platformSupport}/profile/cordis.patch.yml`

test('产品 CLI 门禁只允许一个执行入口及原样转发', () => {
  assert.deepEqual(checkProductCli(readOptional), [])
  const replacement = (path: string, value: string) => checkProductCli(current => current === path ? Buffer.from(value) : readOptional(current))
  const entries = [
    ['packages/tooling/hep-deploy/platform-support/hep', read('packages/tooling/hep-deploy/platform-support/hep').toString().replace('set -euo pipefail', 'echo duplicated-behavior')],
    ['packages/tooling/hep-deploy/platform-support/test.sh', read('packages/tooling/hep-deploy/platform-support/test.sh').toString().replace('scripts/test/run', 'scripts/test/old')],
    ['platform/hep.mts', 'export {}'],
    ['platform/env/cli.mts', 'export {}'],
    ['apps/cli/hep.mts', read('apps/cli/hep.mts').toString().replace("join(CLI_ROOT, 'config.mts')", "join(PLATFORM_ROOT, 'env/cli.mts')")],
    ['apps/cli/hep.mts', read('apps/cli/hep.mts').toString().replace("join(CLI_ROOT, 'mcp-registry.mts')", "join(PLATFORM_ROOT, 'store/mcp-credentials-cli.mts')")],
    ['packages/tooling/hep-deploy/profile/prepare.mts', read('packages/tooling/hep-deploy/profile/prepare.mts').toString().replace('packages/tooling/hep-deploy/mcp-store-prepare.mts', 'platform/mcp-store-prepare.mts')],
    ['platform/env/manager-start.mts', 'export {}'],
    ['platform/env/manager-process.mts', 'export {}'],
    ['apps/cli/manager-process.mts', 'export {}'],
    ['platform/bootstrap/start.mts', 'export {}'],
    ['platform/bootstrap/inspection.mts', 'export {}'],
    ['platform/bootstrap/server.ts', 'export {}'],
    ['platform/bootstrap/client.ts', 'export {}'],
    ['platform/bootstrap/workspace.ts', 'export {}'],
    ['platform/business-readiness.mts', 'export {}'],
    ['packages/runtime/hep-business-runtime/adapter/managed-launch-model-policy.mts', 'export {}'],
    ['packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts', "import { runInstanceIO } from '../../apps/cli/instance-io.mts'\n\nawait runInstanceIO()"],
    ['packages/tooling/hep-deploy/platform-lifecycle.mts', read('packages/tooling/hep-deploy/platform-lifecycle.mts').toString().replace('apps/cli/manager-start.mts', 'platform/env/manager-start.mts')],
    ['packages/tooling/hep-deploy/platform-lifecycle.mts', read('packages/tooling/hep-deploy/platform-lifecycle.mts').toString().replace('./business-readiness.mts', '../../../platform/business-readiness.mts')],
    ['packages/tooling/hep-deploy/verify.mts', read('packages/tooling/hep-deploy/verify.mts').toString().replace('./business-readiness.mts', '../../../platform/business-readiness.mts')],
    ['packages/tooling/hep-deploy/package.json', read('packages/tooling/hep-deploy/package.json').toString().replace('"./business-readiness"', '"./retired-readiness"')],
    ['packages/tooling/hep-deploy/package.json', read('packages/tooling/hep-deploy/package.json').toString().replace('"./bootstrap-preflight"', '"./retired-bootstrap-preflight"')],
    ['packages/tooling/hep-deploy/package.json', read('packages/tooling/hep-deploy/package.json').toString().replace('"./bootstrap-server"', '"./retired-bootstrap-server"')],
    ['packages/tooling/hep-deploy/manager-launch.mts', read('packages/tooling/hep-deploy/manager-launch.mts').toString()
      .replace('return launchManager(plan.command, environment)', "return execRuntimeCommand(process.execPath, ['apps/cli/manager-process.mts'], environment)")],
    ['packages/tooling/hep-deploy/manager-workspace-mount.mts', read('packages/tooling/hep-deploy/manager-workspace-mount.mts').toString()
      .replace('checkManagerSkillProfile(environment.DSH_HOME)', 'void environment.DSH_HOME')],
    ['packages/tooling/hep-deploy/manager-launch.mts', read('packages/tooling/hep-deploy/manager-launch.mts').toString().replace('apps/cli/manager-initialize.mts', 'platform/bootstrap/start.mts')],
    ['apps/cli/package.json', '{"bin":{"hep":"./another"}}'],
    ['apps/cli/package.json', read('apps/cli/package.json').toString().replace('./instance-io.mts', './retired-instance.mts')],
    ['pnpm-workspace.yaml', 'packages: ['],
  ]
  for (const [path, value] of entries) assert.ok(replacement(path, value).some(issue => issue.path === path), path)
  for (const path of ['apps/cli/config.mts', 'apps/cli/instance-io.mts', 'apps/cli/manager-start.mts', 'packages/tooling/hep-deploy/manager-workspace-mount.mts',
    'apps/cli/manager-initialize.mts', 'apps/cli/mcp-registry.mts', 'packages/tooling/hep-deploy/mcp-store-prepare.mts',
    'packages/tooling/hep-deploy/business-readiness.mts', 'packages/tooling/hep-deploy/bootstrap-preflight.mts',
    'packages/tooling/hep-deploy/bootstrap/server.mts', 'packages/tooling/hep-deploy/bootstrap/client.ts',
    'packages/tooling/hep-deploy/bootstrap/workspace.ts']) {
    assert.ok(checkProductCli(current => current === path ? undefined : readOptional(current)).some(issue => issue.path === path), path)
  }
})

test('评测存储和工作区路径使用已声明的冷 CLI 入口', () => {
  assert.deepEqual(checkProductCli(readOptional), [])
  const manifest = 'apps/cli/package.json'
  for (const name of ['evaluation-io', 'paths']) {
    const descriptor = JSON.parse(read(manifest).toString())
    const source = `apps/cli/${name}.mts`
    delete descriptor.exports['./' + name]
    const missingExport = checkProductCli(path => path === manifest ? Buffer.from(JSON.stringify(descriptor)) : readOptional(path))
    assert.ok(missingExport.some(issue => issue.path === manifest && issue.message.includes(name)))
    assert.ok(checkProductCli(path => path === source ? undefined : readOptional(path)).some(issue => issue.path === source))
  }
  for (const legacy of ['packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts', 'platform/paths-cli.mts']) {
    const restored = checkProductCli(path => path === legacy ? Buffer.from('export {}\n') : readOptional(path))
    assert.ok(restored.some(issue => issue.path === legacy))
  }
  const oldPaths = 'platform/paths-cli.mts'
  const forwarder = Buffer.from("import '../apps/cli/paths.mts'\n")
  const restoredForwarder = checkProductCli(path => path === oldPaths ? forwarder : readOptional(path))
  assert.ok(restoredForwarder.some(issue => issue.path === oldPaths))
  const buildImage = 'packages/runtime/hep-business-runtime/adapter/build-image.sh'
  const oldImage = Buffer.from(read(buildImage).toString().replace('/apps/cli/paths.mts', '/platform/paths-cli.mts'))
  assert.ok(checkProductCli(path => path === buildImage ? oldImage : readOptional(path)).some(issue => issue.path === buildImage))
})

test('评测域维护命令只从产品 CLI 加载', () => {
  const old = 'packages/tooling/hep-deploy/platform-support/store/evaluation-import-cli.mts'
  const current = 'apps/cli/evaluation-maintenance.mts'
  const launcher = 'apps/cli/hep.mts'
  const inspect = (files: Map<string, Buffer | undefined>) =>
    checkProductCli(path => files.has(path) ? files.get(path) : readOptional(path))
  assert.ok(inspect(new Map([[old, Buffer.from('export {}')]])).some(issue => issue.path === old))
  assert.ok(inspect(new Map([['apps/cli/evaluation-import.mts', Buffer.from('export {}')]]))
    .some(issue => issue.path === 'apps/cli/evaluation-import.mts'))
  assert.ok(inspect(new Map([[current, undefined]])).some(issue => issue.path === current))
  const reverted = read(launcher).toString().replace("join(CLI_ROOT, 'evaluation-maintenance.mts')",
    "join(PLATFORM_ROOT, 'store/evaluation-import-cli.mts')")
  assert.ok(inspect(new Map([[launcher, Buffer.from(reverted)]])).some(issue => issue.path === launcher))
})

test('业务控制域维护命令只从产品 CLI 加载', () => {
  const old = 'packages/tooling/hep-deploy/platform-support/store/business-import-cli.mts'
  const current = 'apps/cli/business-reconcile.mts'
  const launcher = 'apps/cli/hep.mts'
  const inspect = (files: Map<string, Buffer | undefined>) =>
    checkProductCli(path => files.has(path) ? files.get(path) : readOptional(path))
  assert.ok(inspect(new Map([[old, Buffer.from('export {}')]])).some(issue => issue.path === old))
  assert.ok(inspect(new Map([['apps/cli/business-import.mts', Buffer.from('export {}')]]))
    .some(issue => issue.path === 'apps/cli/business-import.mts'))
  assert.ok(inspect(new Map([[current, undefined]])).some(issue => issue.path === current))
  const reverted = read(launcher).toString().replace("join(CLI_ROOT, 'business-reconcile.mts')",
    "join(PLATFORM_ROOT, 'store/business-import-cli.mts')")
  assert.ok(inspect(new Map([[launcher, Buffer.from(reverted)]])).some(issue => issue.path === launcher))
})

test('宿主 PostgreSQL 门禁要求部署工具出口和相邻模板，阻止恢复旧实现', () => {
  const owner = 'packages/tooling/hep-deploy'
  const manifest = `${owner}/package.json`
  for (const file of ['postgres-core.mts', 'postgres-archive.mts', 'postgres.compose.yaml', 'postgres-installation-provider.mts',
    'postgres-projections.mts', 'postgres-projection-entry.mts']) {
    const path = `${owner}/${file}`
    assert.ok(checkProductCli(current => current === path ? undefined : readOptional(current)).some(issue => issue.path === path), path)
  }
  for (const file of ['core.mts', 'backup.mts', 'core.compose.yaml', 'installation-provider.mts', 'restore-authorities.mts']) {
    const path = `packages/tooling/hep-deploy/platform-support/store/${file}`
    assert.ok(checkProductCli(current => current === path ? Buffer.from('legacy') : readOptional(current)).some(issue => issue.path === path), path)
  }
  for (const subpath of ['./postgres-core', './postgres-archive', './postgres-installation-provider', './postgres-projections']) {
    const descriptor = JSON.parse(read(manifest).toString('utf8'))
    delete descriptor.exports[subpath]
    const altered = (path: string) => path === manifest ? Buffer.from(JSON.stringify(descriptor)) : readOptional(path)
    assert.ok(checkProductCli(altered).some(issue => issue.path === manifest), subpath)
  }
})

test('构建工具门禁检查部署归属、旧路径和实际调用', () => {
  const directory = 'packages/tooling/hep-deploy/build'
  const original = 'platform/build-env.mts'
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  assert.ok(altered(original, 'export {}').some(finding => finding.path === original))
  const source = `${directory}/source-build.mts`
  assert.ok(altered(source).some(finding => finding.path === source))
  const shell = 'packages/tooling/hep-deploy/platform-support/tool-env.sh'
  const oldShell = read(shell).toString().replaceAll(`${directory}/build-env.mts`, original)
  assert.ok(altered(shell, oldShell).some(finding => finding.path === shell))
  const check = 'scripts/check/dependency-rules.mts'
  const oldCheck = read(check).toString().replace(`${directory}/pnpm-lock.mts`, original)
  assert.ok(altered(check, oldCheck).some(finding => finding.path === check))
})

test('平台与 Runtime 构建门禁检查退役入口和实际制品调用链', () => {
  const directory = 'packages/tooling/hep-deploy/build'
  const replacements = [['packages/tooling/hep-deploy/platform-support/plugin/build-runtime.mts', 'runtime-bundles'],
    ['packages/tooling/hep-deploy/platform-support/plugin/business-boundary.mts', 'business-boundary'], ['packages/tooling/hep-deploy/platform-support/plugin/build.mjs', 'platform-bundles'],
    ['packages/business-package-build.mjs', 'business-packages']]
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  for (const [retired, name] of replacements) {
    const entry = `${directory}/${name}.mts`
    const manifest = 'packages/tooling/hep-deploy/package.json'
    const descriptor = JSON.parse(read(manifest).toString())
    delete descriptor.exports[`./${name}`]
    assert.ok(altered(retired, 'export {}').some(finding => finding.path === retired))
    assert.ok(altered(entry).some(finding => finding.path === entry))
    assert.ok(altered(manifest, JSON.stringify(descriptor)).some(finding => finding.path === manifest))
    const files = 'packages/host/hep-mcp/contracts/implementation-files.ts'
    assert.ok(altered(files, read(files).toString().replace(entry, retired)).some(finding => finding.path === files))
  }
  const shell = 'packages/runtime/hep-business-runtime/adapter/build-image.sh'
  const stale = read(shell).toString().replace('--stage-context', replacements[0][0])
  assert.ok(altered(shell, stale).some(finding => finding.path === shell))
  const compiled = 'packages/tooling/hep-deploy/compiled-artifacts.mts'
  const old = read(compiled).toString().replace('platformBuildEntry(programRoot)', "join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/build.mjs')")
  assert.ok(altered(compiled, old).some(finding => finding.path === compiled))
})

test('H03 原生制品门禁检查模板、公开合同和更新输入', () => {
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  const retired = 'packages/tooling/hep-deploy/platform-support/plugin/native-mcp/package.json'
  const template = 'packages/host/hep-mcp/resources/native-manager/manifest.json'
  assert.ok(altered(retired, read(template).toString()).some(finding => finding.path === retired))
  assert.ok(altered(template).some(finding => finding.path === template))
  const manifest = 'packages/host/hep-mcp/package.json'
  const descriptor = JSON.parse(read(manifest).toString())
  delete descriptor.exports['./native-manager-artifact']
  assert.ok(altered(manifest, JSON.stringify(descriptor)).some(finding => finding.path === manifest))
  const update = 'packages/tooling/hep-deploy/update.mts'
  assert.ok(altered(update, read(update).toString().replaceAll('nativeMcpManifestSource', 'retiredManifest'))
    .some(finding => finding.path === update))
})

test('工作区扩展门禁检查部署归属、旧路径和实际调用', () => {
  const owner = 'packages/tooling/hep-deploy'
  const entry = `${owner}/extensions/entries.mts`
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  assert.ok(altered(entry).some(finding => finding.path === entry))
  for (const file of ['entries.mts', 'entries.json', 'business-module.mts', 'fixed-source.mts']) {
    const oldPath = `platform/extensions/${file}`
    assert.ok(altered(oldPath, '{}').some(finding => finding.path === oldPath), oldPath)
  }
  const manifest = `${owner}/package.json`
  const descriptor = JSON.parse(read(manifest).toString('utf8'))
  delete descriptor.exports['./workspace-extensions']
  assert.ok(altered(manifest, JSON.stringify(descriptor)).some(finding => finding.path === manifest))
  const update = `${owner}/update.mts`
  const oldRoute = read(update).toString().replace("'./extensions/entries.mts'", "'../../../platform/extensions/entries.mts'")
  assert.ok(altered(update, oldRoute).some(finding => finding.path === update))
  const oldSnapshot = read(update).toString().replace(`, '${owner}/extensions'`, '')
  assert.ok(altered(update, oldSnapshot).some(finding => finding.path === update))
})

test('跨框架样例门禁要求独立装配清单并拦截退役目录', () => {
  const legacy = 'platform/cross-framework/endpoints.mts'
  const manifest = 'examples/package.json'
  const replacement = (name: string, source?: string) => checkPluginCatalog(
    path => path === name ? source === undefined ? undefined : Buffer.from(source) : readOptional(path),
    [...new Set([...allFiles, name])],
  )
  assert.ok(replacement(legacy, 'export {}').some(finding => finding.path === legacy))
  assert.ok(replacement(manifest).some(finding => finding.path === manifest))
  const workspace = 'pnpm-workspace.yaml'
  const withoutExamples = read(workspace).toString().replace(/^  - examples\r?\n/m, '')
  assert.ok(replacement(workspace, withoutExamples).some(finding => finding.path === workspace))
})

test('实例连接器门禁核对包归属、应用入口与构建输出', () => {
  const retired = 'packages/tooling/hep-deploy/platform-support/plugin/src/agent-access/connector.ts'
  const app = 'apps/cli/agent-access-connector.mts'
  const build = 'packages/tooling/hep-deploy/build/platform-bundles.mts'
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  assert.ok(altered(retired, 'export {}').some(finding => finding.path === retired))
  assert.ok(altered(app).some(finding => finding.path === app))
  const originalOutput = read(build).toString().replace("outputPath('lib/agent-access-connector.js')", "'lib/agent-access-connector.js'")
  assert.ok(altered(build, originalOutput).some(finding => finding.path === build))
})

test('H08 离线知识门禁核对公开出口、Profile 和 Runtime 共用制品', () => {
  const manifest = 'packages/host/hep-delivery/package.json'
  const descriptor = JSON.parse(read(manifest).toString())
  delete descriptor.exports['./offline-knowledge']
  const check = (name: string, source: string) =>
    checkProductCli(path => path === name ? Buffer.from(source) : readOptional(path))
  assert.ok(check(manifest, JSON.stringify(descriptor)).some(finding => finding.path === manifest))
  const profile = 'packages/tooling/hep-deploy/profile/rendered-profile.mts'
  const old = read(profile).toString().replace('hep-delivery/offline-knowledge', 'harness-platform/offline-knowledge')
  assert.ok(check(profile, old).some(finding => finding.path === profile))
  const stage = 'packages/runtime/hep-business-runtime/adapter/stage-standalone.mts'
  const divergent = read(stage).toString().replace('knowledgeArtifact(program)', 'historicalRuntimeFiles')
  assert.ok(check(stage, divergent).some(finding => finding.path === stage))
})

test('DSH 维护门禁核对应用入口、工具声明与检查调用', () => {
  const retired = 'platform/dsh/upgrade.mts'
  const cli = 'apps/cli/dsh.mts'
  const owner = 'packages/tooling/hep-deploy'
  const altered = (path: string, source?: string) =>
    checkProductCli(file => file === path ? (source === undefined ? undefined : Buffer.from(source)) : readOptional(file))
  assert.ok(altered(retired, 'export {}').some(finding => finding.path === retired))
  assert.ok(altered(cli).some(finding => finding.path === cli))
  const manifest = `${owner}/package.json`
  const pkg = JSON.parse(read(manifest).toString())
  delete pkg.exports['./dsh-api']
  assert.ok(altered(manifest, JSON.stringify(pkg)).some(finding => finding.path === manifest))
  const build = 'packages/runtime/hep-business-runtime/adapter/build-image.sh'
  const drift = read(build).toString().replace('--stage-context', '--unlocked-context')
  assert.ok(altered(build, drift).some(finding => finding.path === build))
})

test('TypeScript 工程门禁区分共享编译选项、类型声明和平台范围', () => {
  const altered = (path: string, source?: string) => checkProductCli(file => file === path
    ? (source === undefined ? undefined : Buffer.from(source)) : readOptional(file))
  for (const path of ['packages/tooling/hep-deploy/platform-support/plugin/tsconfig.json', 'packages/tooling/hep-deploy/platform-support/plugin/src/agents/yaml.d.ts']) {
    assert.ok(altered(path, '{}').some(finding => finding.path === path))
  }
  const base = 'tsconfig.base.json'
  const shared = JSON.parse(read(base).toString())
  assert.deepEqual(altered(base, '// TypeScript 工程支持 JSONC\n' + JSON.stringify(shared)), [])
  assert.ok(altered(base, JSON.stringify({ ...shared, include: ['packages'] })).some(finding => finding.path === base))
  const yaml = 'scripts/check/types/js-yaml.d.ts'
  assert.ok(altered(yaml).some(finding => finding.path === yaml))
  const eslint = 'scripts/check/isolation-eslint.config.mts'
  const obsolete = read(eslint).toString().replace('tsconfig.platform.json', 'packages/tooling/hep-deploy/platform-support/plugin/tsconfig.json')
  assert.ok(altered(eslint, obsolete).some(finding => finding.path === eslint))
})

test('共享测试支持门禁核对旧目录、Loader 和套件登记', () => {
  const old = 'platform/testkit/obsolete.mjs'
  const loader = 'tests/support/composition-fixtures.mjs'
  const run = 'scripts/test/run'
  const oldRun = read(run).toString().replace(loader, 'platform/testkit/composition-fixtures.mjs')
  const altered = (path: string, value?: string) => checkProductCli(current => current === path
    ? (value === undefined ? undefined : Buffer.from(value)) : readOptional(current), [...allFiles, path])
  assert.ok(altered(old, 'export {}').some(finding => finding.path === old))
  assert.ok(altered(loader).some(finding => finding.path === loader))
  assert.ok(altered(run, oldRun).some(finding => finding.path === run))
  const registry = '.hep/checks.json'
  const unregistered = read(registry).toString().replace('tests/support/testkit.test.mjs', 'tests/support/other.test.mjs')
  assert.ok(altered(registry, unregistered).some(finding => finding.path === registry))
})

test('生命周期门禁检查唯一产品入口和退役实现', () => {
  const entry = 'apps/cli/platform.mts'
  const retired = 'platform/lifecycle.mts'
  const body = 'packages/tooling/hep-deploy/platform-lifecycle.mts'
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  for (const path of ['platform/test_lifecycle.mjs', 'packages/tooling/hep-deploy/platform-support/test/resilience-program.mts']) {
    assert.ok(altered(path, 'export {}').some(finding => finding.path === path))
  }
  assert.ok(altered(retired, 'export {}').some(finding => finding.path === retired))
  assert.ok(altered(entry).some(finding => finding.path === entry))
  assert.ok(altered(body).some(finding => finding.path === body))
  const launcher = 'packages/tooling/hep-deploy/platform-support/dsh-platform'
  const oldRoute = read(launcher).toString().replace(entry, retired)
  assert.ok(altered(launcher, oldRoute).some(finding => finding.path === launcher))
  const cli = 'apps/cli/hep.mts'
  const detachedRoute = read(cli).toString().replace("join(CLI_ROOT, 'platform.mts')", "join(PLATFORM_ROOT, 'lifecycle.mts')")
  assert.ok(altered(cli, detachedRoute).some(finding => finding.path === cli))
})

test('部署 Profile 门禁检查退役布局、当前声明和准备调用', () => {
  const deploy = 'packages/tooling/hep-deploy'
  const directory = `${deploy}/profile`
  const retired = 'packages/tooling/hep-deploy/platform-support/profile/prepare.mts'
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  assert.ok(altered(retired, 'export {}').some(finding => finding.path === retired))
  const writer = `${directory}/applied-platform-prepare.mts`
  assert.ok(altered(writer).some(finding => finding.path === writer))
  const manifest = `${deploy}/package.json`
  const descriptor = JSON.parse(read(manifest).toString())
  delete descriptor.exports['./profile-prepare']
  assert.ok(altered(manifest, JSON.stringify(descriptor)).some(finding => finding.path === manifest))
  const lifecycle = `${deploy}/platform-lifecycle.mts`
  const launch = read(lifecycle).toString().replace(`${directory}/prepare.mts`, retired)
  assert.ok(altered(lifecycle, launch).some(finding => finding.path === lifecycle))
  const update = `${deploy}/update.mts`
  const staleSnapshot = read(update).toString().replace(`'${directory}'`, "'packages/tooling/hep-deploy/platform-support/profile'")
  assert.ok(altered(update, staleSnapshot).some(finding => finding.path === update))
})

test('建链门禁检查部署归属、旧路径和指纹输入', () => {
  const entry = 'packages/tooling/hep-deploy/profile/native-package-links.mts'
  const retired = 'packages/tooling/hep-deploy/platform-support/plugin/native-packages.mts'
  const altered = (name: string, contents?: string) =>
    checkProductCli(path => path === name ? (contents === undefined ? undefined : Buffer.from(contents)) : readOptional(path))
  assert.ok(altered(retired, 'export {}').some(finding => finding.path === retired))
  assert.ok(altered(entry).some(finding => finding.path === entry))
  const manifest = 'packages/tooling/hep-deploy/package.json'
  const descriptor = JSON.parse(read(manifest).toString())
  delete descriptor.exports['./native-package-links']
  assert.ok(altered(manifest, JSON.stringify(descriptor)).some(finding => finding.path === manifest))
  const inputs = 'packages/host/hep-mcp/contracts/implementation-files.ts'
  assert.ok(altered(inputs, read(inputs).toString().replace(entry, retired)).some(finding => finding.path === inputs))
})

test('原生 Profile 引用迁移门禁检查退役路径、部署声明和调用方', () => {
  const owner = 'packages/tooling/hep-deploy'
  const entry = 'native-profile-references.mts'
  const legacy = `platform/${entry}`
  const current = `${owner}/${entry}`
  const altered = (path: string, value?: string) =>
    checkProductCli(name => name === path ? (value === undefined ? undefined : Buffer.from(value)) : readOptional(name))
  assert.ok(altered(legacy, 'export {}').some(issue => issue.path === legacy))
  assert.ok(altered(current).some(issue => issue.path === current))
  const manifest = `${owner}/package.json`
  const descriptor = JSON.parse(read(manifest).toString())
  delete descriptor.exports['./native-profile-references']
  assert.ok(altered(manifest, JSON.stringify(descriptor)).some(issue => issue.path === manifest))
  for (const [path, target, previous] of [
    [`${owner}/profile/prepare.mts`, `../${entry}`, `../../../../${legacy}`],
    [`${owner}/manager-launch.mts`, `./${entry}`, `../../../${legacy}`],
    [`${owner}/update.mts`, current, legacy],
  ]) {
    const source = read(path).toString()
    assert.ok(source.includes(`'${target}'`), path)
    assert.ok(altered(path, source.replace(`'${target}'`, `'${previous}'`)).some(issue => issue.path === path), path)
  }
})

test('研究来源检查门禁阻止恢复旧实现和旧调用', () => {
  const caller = 'packages/host/hep-engineering/src/legacy-import-inspection.ts'
  const retired = 'packages/host/hep-compute-variants/tools/inspect_source.py'
  assert.deepEqual(checkResearchInspection(readOptional), [])
  const files = new Map([[caller, Buffer.from('execFile(HEP_PYTHON, ["inspect_source.py"])')], [retired, Buffer.from('print(1)')]])
  assert.deepEqual(checkResearchInspection(path => files.get(path) ?? readOptional(path)).map(issue => issue.path), [retired, caller])
  const retiredCli = 'packages/host/hep-compute-variants/tools/inspect-source.mts'
  const oldReader = 'packages/host/hep-compute-variants/tools/inspect-source-zip.mts'
  const restored = new Map([[retiredCli, Buffer.from('export const scan = () => {}')], [oldReader, Buffer.from('export {}')]])
  assert.deepEqual(checkResearchInspection(path => restored.get(path) ?? readOptional(path)).map(issue => issue.path), [retiredCli, oldReader])
  const rpc = 'packages/host/hep-engineering/src/index.ts'
  assert.deepEqual(checkResearchInspection(path => path === rpc ? Buffer.from("case 'legacy/inspect': return ok()") : readOptional(path))
    .map(issue => issue.path), [rpc])
  const manifest = 'packages/host/hep-engineering/package.json'
  const contract = 'packages/host/hep-engineering/contracts/source-inspection.ts'
  const undeclared = new Map([[manifest, Buffer.from('{"exports":{}}')], [contract, Buffer.from("export { runInspectionCli } from '../src/source-inspection/inspect-source.mts'")]])
  assert.deepEqual(checkResearchInspection(path => undeclared.get(path) ?? readOptional(path)).map(issue => issue.path), [manifest, contract])
})

test('H06 门禁发现运行入口缺失及 Python 回退', () => {
  const runtime = 'packages/runtime/hep-business-runtime/adapter/dsh-eval.mts'
  assert.deepEqual(checkEvaluationRuntime(readOptional, allFiles), [])
  const changed = (value?: string) => checkEvaluationRuntime(path => path === runtime
    ? (value === undefined ? undefined : Buffer.from(value)) : readOptional(path), allFiles)
  assert.ok(changed().some(issue => issue.path === runtime))
  assert.ok(changed(`spawn('python3', ['run_record.py'])`).some(issue => issue.path === runtime))
  for (const retired of ['packages/runtime/hep-business-runtime/adapter/run_record.py', 'packages/host/hep-compute-variants/tools/requirements.txt']) {
    assert.ok(checkEvaluationRuntime(path => path === retired ? Buffer.from('restored') : readOptional(path), allFiles)
      .some(issue => issue.path === retired), retired)
  }
  const implementation = 'packages/runtime/hep-business-runtime/adapter/evaluation-implementation.mts'
  const currentImplementation = read(implementation).toString()
  const withImplementation = (value: string) => checkEvaluationRuntime(path => path === implementation
    ? Buffer.from(currentImplementation + '\n' + value) : readOptional(path), allFiles)
  assert.deepEqual(withImplementation(`export const sources = ['python-dependency-probe.mts']`), [])
  assert.ok(withImplementation(`spawn('/usr/bin/python3.11', ['-c', script])`).some(issue => issue.path === implementation))
  const record = 'packages/runtime/hep-business-runtime/adapter/run-record.mts'
  const legacyCall = Buffer.from(read(record).toString().replace('evaluationIoEntry(service)', "join(service, 'packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts')"))
  assert.ok(checkEvaluationRuntime(path => path === record ? legacyCall : readOptional(path), allFiles).some(issue => issue.path === record))
})

test('Profile Bundle 门禁拒绝旧源码重入及实际装载路径回退', () => {
  const adapter = 'packages/runtime/hep-business-runtime/adapter/'
  assert.deepEqual(checkProfileBundleRuntime(readOptional), [])
  for (const name of ['profile-bundles', 'profile-bundle-load']) {
    const retired = adapter + name + '.mjs'
    const current = adapter + name + '.mts'
    const mount = adapter + 'instance-assets.ts'
    assert.ok(checkProfileBundleRuntime(path => path === retired ? Buffer.from('export {}') : readOptional(path))
      .some(issue => issue.path === retired))
    assert.ok(checkProfileBundleRuntime(path => path === current ? undefined : readOptional(path))
      .some(issue => issue.path === current))
    assert.ok(checkProfileBundleRuntime(path => path === mount
      ? Buffer.from(read(mount).toString().replace(name + '.mts', name + '.mjs')) : readOptional(path))
      .some(issue => issue.path === mount))
  }
})

function workspaceFixture() {
  const catalog = JSON.parse(read(catalogPath).toString())
  const files = new Map<string, Buffer>()
  const set = (path: string, value: unknown) => files.set(path, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)))
  const rows = [] as { id: string; name: string }[]
  const packages = {} as Record<string, string>
  for (const node of catalog.nodes) {
    delete node.ownership
    const group = node.id.startsWith('C') ? 'client' : node.id.startsWith('R') ? 'runtime' : Number(node.id.slice(1)) >= 18 ? 'provider' : 'host'
    const path = `packages/${group}/${node.name}`
    const browser = group === 'client'
    node.package = `@harness-engineering-platform/${node.name}`
    node.source = `${path}/src/${browser ? 'client.tsx' : 'index.ts'}`
    node.exportPath = browser ? './client' : '.'
    node.output = `${path}/lib/${browser ? 'client.js' : 'index.js'}`
    packages[node.package] = path
    set(`${path}/package.json`, { private: true, type: 'module', name: node.package,
      exports: { '.': { default: './lib/index.js' }, ...(browser ? { './client': './lib/client.js' } : {}),
        ...(node.id === 'H01' ? { './plugin-catalog-data': './resources/plugin-catalog.json' } : {}) },
      ...(browser ? { dsh: { client: { platform: 'web' } } } : {}) })
    set(`${path}/src/index.ts`, 'export function apply() {}')
    set(node.source, 'export function apply() {}')
    for (const name of node.privateNodeEntries ?? []) set(`${path}/src/${name}.ts`, 'export {}')
    set(`${path}/README.md`, '# 插件')
    set(`${path}/tsconfig.json`, { extends: ['../../../tsconfig.base.json', '../../../tsconfig.types.json'], include: ['src'] })
    set(`${path}/tests/index.test.mjs`, 'import nodeTest from "node:test"; nodeTest("可执行测试", () => {})')
    if (group === 'host' || group === 'provider' || node.id === 'C01') rows.push({ id: node.name, name: node.package })
  }
  catalog.packages = packages
  delete catalog.legacyNodes
  delete catalog.legacyPrivateImports
  delete catalog.legacyPackageCycles
  set(catalogPath, catalog)
  set(profilePath, [{ insert: rows }])
  set(managementHostPatch, [])
  set('packages/runtime/hep-business-runtime/adapter/sdk-profile.patch.yml', [])
  set('pnpm-workspace.yaml', { packages: ['packages/client/*', 'packages/host/*', 'packages/provider/*', 'packages/runtime/*', 'examples'] })
  set('examples/package.json', read('examples/package.json').toString())
  set('.hep/checks.json', { test_suites: { 'test-plugin': ['packages/{host,provider,client,runtime}/*/tests/**/*.test.mjs'] } })
  return { files, set, catalog, rows, read(path: string) { return files.get(path) } }
}

test('H01 插件目录须由所属包精确公开资源出口', () => {
  const fixture = workspaceFixture()
  const manifest = 'packages/host/hep-context/package.json'
  const pkg = JSON.parse(fixture.read(manifest)!.toString())
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(verify(), [])
  for (const target of [undefined, './resources/other.json', { default: './resources/plugin-catalog.json' }]) {
    fixture.set(manifest, { ...pkg, exports: { ...pkg.exports, './plugin-catalog-data': target } })
    assert.ok(verify().some(issue => issue.path === manifest && issue.message.includes('./plugin-catalog-data')))
  }
})

test('当前插件目录不依赖旧入口，兼容路径仅允许指向 H01 资源的相对链接', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'hep-catalog-location-'))
  execFileSync('git', ['-C', scratch.path, 'init', '--quiet'])
  const fixture = workspaceFixture()
  const historical = 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'
  const link = join(scratch.path, historical), source = join(scratch.path, catalogPath)
  mkdirSync(dirname(source), { recursive: true })
  mkdirSync(dirname(link), { recursive: true })
  const catalog = fixture.read(catalogPath)!
  writeFileSync(source, catalog)
  const contexts = (['L', 'B'] as const).map(point => repositoryContext(scratch.path, point, false, false))
  const verify = (context: ReturnType<typeof repositoryContext>) => checkPluginCatalog(path =>
    path === historical || path === catalogPath ? context.read(path) : fixture.read(path), [...fixture.files.keys()], context.root)
  for (const context of contexts) assert.deepEqual(verify(context), [])

  writeFileSync(link, catalog)
  for (const context of contexts) assert.deepEqual(verify(context).map(issue => issue.path), [historical])
  unlinkSync(link)
  symlinkSync(source, link)
  for (const context of contexts) {
    assert.equal(context.read(historical), undefined)
    assert.deepEqual(verify(context).map(issue => issue.path), [historical])
  }
  unlinkSync(link)
  symlinkSync(posix.relative(posix.dirname(historical), catalogPath), link)
  for (const context of contexts) {
    assert.equal(context.read(historical), undefined)
    assert.deepEqual(verify(context), [])
  }
  unlinkSync(source)
  for (const context of contexts) assert.deepEqual(verify(context).map(issue => issue.path), [catalogPath])
})

test('当前 Runtime 源码不能导入旧插件目录', () => {
  const fixture = workspaceFixture()
  const path = 'packages/runtime/hep-business-runtime/adapter/standalone/bootstrap.mts'
  const former = posix.relative(posix.dirname(path), `${platformSupport}/plugin/catalog.json`)
  fixture.set(path, `import catalog from "${former}" with { type: "json" }; export { catalog }`)
  assert.ok(checkPluginCatalog(fixture.read, [...fixture.files.keys()]).some(issue =>
    issue.path === path && issue.message.includes('@harness-engineering-platform/hep-context/plugin-catalog-data')))
})

test('独立包类型工程须保有包内检查范围', () => {
  const fixture = workspaceFixture()
  const path = 'packages/host/hep-context/tsconfig.json'
  const parents = ['../../../tsconfig.base.json', '../../../tsconfig.types.json']
  const findings = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()]).filter(item => item.path === path)
  fixture.set(path, '// TypeScript 工程支持 JSONC\n' + JSON.stringify({ extends: parents, include: ['src'] }))
  assert.deepEqual(findings(), [])
  fixture.set(path, { extends: parents })
  assert.equal(findings().length, 1)
  fixture.set(path, { extends: '../../../tsconfig.platform.json', include: ['src'] })
  assert.equal(findings().length, 1)
})

test('公开冷合同使用所属 TypeScript 工程的真实根文件', t => {
  const fixture = workspaceFixture()
  const scratch = mkdtempDisposableSync(join(tmpdir(), 'hep-type-project-'))
  t.after(() => scratch.remove())
  const directory = 'packages/host/hep-feedback'
  const manifestPath = directory + '/package.json'
  const contract = directory + '/contracts/record.ts'
  const config = directory + '/tsconfig.json'
  const manifest = JSON.parse(fixture.read(manifestPath)!.toString())
  manifest.exports['./record'] = './contracts/record.ts'
  fixture.set(manifestPath, manifest)
  fixture.set(contract, 'export interface FeedbackRecord {}')
  for (const path of [directory + '/src/index.ts', contract, config]) {
    const target = join(scratch.path, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, fixture.read(path)!)
  }
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()], scratch.path)
  writeFileSync(join(scratch.path, config), JSON.stringify({ include: ['src'] }))
  assert.deepEqual(verify().map(issue => issue.path), [config])
  writeFileSync(join(scratch.path, config), JSON.stringify({ include: ['src', 'contracts'], exclude: ['contracts/record.ts'] }))
  assert.deepEqual(verify().map(issue => issue.path), [config])
  writeFileSync(join(scratch.path, config), JSON.stringify({ include: ['src', 'contracts'] }))
  assert.deepEqual(verify(), [])
})

test('存储和部署入口禁止直接执行原始 PostgreSQL 操作，保留公开转发和依赖传递', () => {
  const fixture = workspaceFixture()
  const store = 'packages/tooling/hep-deploy/platform-support/store/probe.mts', deploy = 'packages/tooling/hep-deploy/probe.mts'
  const h14 = 'packages/host/hep-persistence-postgres'
  const manifest = JSON.parse(fixture.read(h14 + '/package.json')!.toString())
  manifest.exports['./postgres-store'] = './contracts/postgres-store.ts'
  fixture.set(h14 + '/package.json', manifest)
  fixture.set(h14 + '/contracts/postgres-store.ts', 'export {}')
  fixture.set(store, [
    'import { createStore as open, withReadStore, sql as query, databaseUrlFile } from "@harness-engineering-platform/hep-persistence-postgres/postgres-store"',
    'export { createStore, sql } from "@harness-engineering-platform/hep-persistence-postgres/postgres-store"',
    'forwardToH14({ open, query, withReadStore }); databaseUrlFile()',
    'function local(open) { return open() }',
    'export const schema = typeof query === "function"',
    'open()',
    'withReadStore("file", run)',
    'query`select 1`',
  ].join('\n'))
  fixture.set(deploy, [
    'import * as pg from "@harness-engineering-platform/hep-persistence-postgres/postgres-store"',
    'import { sql } from "../../host/hep-persistence-postgres/contracts/postgres-store.ts"',
    'const address = new URL("../../../packages/tooling/hep-deploy/platform-support/store/store.mts", import.meta.url)',
    'function local(pg) { return pg.sql.raw("local") }',
    'pg.sql.raw("select 1")',
    'pg.createStore()',
    'sql`select 2`',
    'pg.sql`select 3`',
    'await import(address.href)',
  ].join('\n'))
  fixture.set('packages/tooling/hep-deploy/platform-support/store/test/probe.mjs', 'import { sql } from "../store.mts"; sql`select 1`')
  fixture.set('platform/other/probe.mts', 'import { sql } from "@harness-engineering-platform/hep-persistence-postgres/postgres-store"; sql`select 1`')
  const issues = checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(issues.map(({ path, line }) => [path, line]), [
    [store, 6], [store, 7], [store, 8], [deploy, 5], [deploy, 6], [deploy, 7], [deploy, 8],
  ])
  assert.ok(issues.every(({ message }) => message.includes('H14')))
})

test('当前源码不得直接导入仅供旧制品的存储、实例和 MCP 转发', () => {
  const fixture = workspaceFixture()
  fixture.set(`${platformSupport}/workflow-probe.mts`, 'export { api } from "./plugin/src/mcp/action-api.ts"')
  fixture.set(`${platformSupport}/diagnostic-probe.mts`, 'await import("./plugin/src/mcp/controlled-diagnostic-proposal.ts")')
  fixture.set(`${platformSupport}/inspection-probe.mts`, 'export { tools } from "./plugin/src/mcp/inspection/index.ts"')
  fixture.set(`${platformSupport}/status-probe.mts`, 'await import("./store/store.mts")')
  fixture.set(`${platformSupport}/instance-probe.mts`, 'export { saveInstance } from "./store/instances.mts"')
  fixture.set(`${platformSupport}/mcp-probe.mts`, 'export { saveMcpRegistry } from "./store/mcp-credentials.mts"')
  fixture.set(`${platformSupport}/pool-probe.mts`, 'export { withReadStore } from "./store/read-pool.mts"')
  fixture.set(`${platformSupport}/feedback-probe.mts`, 'export { createFeedbackStore } from "./store/feedback.mts"')
  fixture.set(`${platformSupport}/authority-probe.mts`, 'export { reconcileBusinessAuthority } from "./store/business-control.mts"')
  const storeImportCases = ['business-permission-audit', 'native-schedule', 'external-invocations', 'external-management',
    'evaluation-registration', 'evaluation']
    .map(name => [`${platformSupport}/${name}-probe.mts`, `await import("./store/${name}.mts")`])
  for (const [path, source] of storeImportCases) fixture.set(path, source)
  fixture.set(`${platformSupport}/training-probe.mts`, 'export { trainingRequestRepository } from "./store/compute-training.mts"')
  fixture.set(`${platformSupport}/receipts-probe.mts`, 'export { instanceOperationRepository } from "./store/instance-operations.mts"')
  fixture.set(`${platformSupport}/legacy-selector.mts`, 'await import(pathToFileURL(join(program, "packages/tooling/hep-deploy/platform-support/store/instances.mts")).href)')
  const issues = checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(issues.map(({ path }) => path), [`${platformSupport}/workflow-probe.mts`, `${platformSupport}/diagnostic-probe.mts`, `${platformSupport}/inspection-probe.mts`,
    `${platformSupport}/status-probe.mts`, `${platformSupport}/instance-probe.mts`, `${platformSupport}/mcp-probe.mts`,
    `${platformSupport}/pool-probe.mts`, `${platformSupport}/feedback-probe.mts`, `${platformSupport}/authority-probe.mts`,
    ...storeImportCases.map(([path]) => path),
    `${platformSupport}/training-probe.mts`, `${platformSupport}/receipts-probe.mts`])
  assert.ok(issues.every(({ message }) => message.includes('仅供旧制品兼容')))
})

test('PostgreSQL 镜像来源锁只能登记在部署工具包', () => {
  const fixture = workspaceFixture()
  const current = 'packages/tooling/hep-deploy/postgres-image.lock.json'
  const historical = 'packages/tooling/hep-deploy/platform-support/store/postgres-image.lock.json'
  fixture.set('packages/tooling/hep-deploy/postgres-image.mts', 'export {}')
  fixture.set(historical, '{}')
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(verify().map(({ path }) => path), [historical, current])
  fixture.set(current, '{}')
  assert.deepEqual(verify().map(({ path }) => path), [historical])
  fixture.files.delete(historical)
  assert.deepEqual(verify(), [])
})

test('包目录门禁阻断生产依赖回边及恢复循环登记', () => {
  const fixture = workspaceFixture()
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  const [branding, context, assets] = ['hep-branding', 'hep-context', 'hep-assets']
  const dependency = (from: string, field: string, to: string) => {
    const path = `packages/host/${from}/package.json`
    const manifest = JSON.parse(fixture.read(path)!.toString())
    manifest[field] = { ['@harness-engineering-platform/' + to]: 'workspace:*' }
    fixture.set(path, manifest)
    return path
  }

  dependency(branding, 'dependencies', context)
  dependency(context, 'peerDependencies', assets)
  dependency(assets, 'devDependencies', branding)
  assert.deepEqual(verify(), [])

  const backEdge = dependency(assets, 'optionalDependencies', branding)
  const cycleFindings = verify()
  assert.equal(cycleFindings.length, 3)
  assert.ok(cycleFindings.some(issue => issue.path === backEdge && issue.message.includes('hep-assets → hep-branding')))

  fixture.catalog.legacyPackageCycles = {
    reason: '试图把新增回边登记成存量',
    expires: new Date().toISOString().slice(0, 10),
    edges: { [branding]: [context], [context]: [assets], [assets]: [branding] },
  }
  fixture.set(catalogPath, fixture.catalog)
  const withRegistration = verify()
  assert.equal(withRegistration.filter(issue => issue.path !== catalogPath).length, 3)
  assert.ok(withRegistration.some(issue => issue.path === catalogPath && issue.message.includes('legacyPackageCycles')))

  const manifest = JSON.parse(fixture.read(backEdge)!.toString())
  delete manifest.optionalDependencies
  fixture.set(backEdge, manifest)
  assert.deepEqual(verify().map(issue => issue.path), [catalogPath])
  delete fixture.catalog.legacyPackageCycles
  fixture.set(catalogPath, fixture.catalog)
  assert.deepEqual(verify(), [])
})

test('正式节点的生产声明拒绝恢复平台聚合包', () => {
  const fixture = workspaceFixture()
  const dependency = '@harness-engineering-platform/harness-platform'
  const path = 'packages/host/hep-feedback/package.json'
  const manifest = JSON.parse(fixture.read(path)!.toString())
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(verify(), [])
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    fixture.set(path, { ...manifest, [field]: { [dependency]: '0.1.0' } })
    assert.ok(verify().some(issue => issue.path === path && issue.message.includes('聚合包')), field)
  }
})

test('独立节点包只通过声明的公开入口访问其他包', () => {
  const fixture = workspaceFixture()
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(verify(), [])
  const path = 'packages/host/hep-branding/src/index.ts'
  function assertSourceIssue(message: string) {
    assert.ok(verify().some(issue => issue.path === path && issue.message.includes(message)))
  }
  fixture.set(path, 'export { apply } from "../../hep-assets/src/index.ts"')
  assertSourceIssue('私有')
  fixture.set(path, 'export { apply } from "@harness-engineering-platform/hep-assets"')
  assertSourceIssue('依赖')
  const manifest = 'packages/host/hep-branding/package.json'
  const pkg = JSON.parse(fixture.read(manifest)!.toString())
  pkg.dependencies = { '@harness-engineering-platform/hep-assets': 'workspace:*', '@harness-engineering-platform/hep-unmapped': 'workspace:*' }
  fixture.set(manifest, pkg)
  assert.deepEqual(verify(), [])
  fixture.set(path, 'import "@harness-engineering-platform/hep-unmapped"')
  assertSourceIssue('包映射')
  fixture.set(path, 'export { apply } from "@harness-engineering-platform/hep-assets/src/index.ts"')
  assertSourceIssue('公开出口')
})

test('在编译前公开读取的合同使用同名物理源码入口', () => {
  const fixture = workspaceFixture()
  const directory = 'packages/host/hep-mcp'
  const manifest = directory + '/package.json'
  const pkg = JSON.parse(fixture.read(manifest)!.toString())
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  pkg.exports['./test-contract'] = './contracts/test-contract.ts'
  fixture.set(manifest, pkg)
  assert.ok(verify().some(issue => issue.path === manifest))
  fixture.set(directory + '/contracts/test-contract.ts', 'export const fixture = true')
  assert.deepEqual(verify(), [])
  pkg.exports['./test-contract'] = { import: './contracts/test-contract.ts' }
  fixture.set(manifest, pkg)
  assert.ok(verify().some(issue => issue.path === manifest))
  pkg.exports['./test-contract'] = './contracts/other.ts'
  fixture.set(directory + '/contracts/other.ts', 'export const fixture = true')
  fixture.set(manifest, pkg)
  assert.ok(verify().some(issue => issue.path === manifest))
})

test('宿主公开冷合同须声明直接依赖并通过公开出口读取', () => {
  const fixture = workspaceFixture()
  const mcp = 'packages/host/hep-mcp', context = 'packages/host/hep-context'
  const manifest = mcp + '/package.json', source = mcp + '/contracts/platform-links.ts'
  const mcpPackage = JSON.parse(fixture.read(manifest)!.toString())
  const contextPackage = JSON.parse(fixture.read(context + '/package.json')!.toString())
  mcpPackage.exports['./platform-links'] = './contracts/platform-links.ts'
  contextPackage.exports['./platform-entry'] = './contracts/platform-entry.ts'
  fixture.set(manifest, mcpPackage)
  fixture.set(context + '/package.json', contextPackage)
  fixture.set(context + '/contracts/platform-entry.ts', 'export const entry = true')
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  const issue = (message: string) => verify().some(item => item.path === source && item.line === 1 && item.message.includes(message))

  fixture.set(source, `export { entry } from "${contextPackage.name}/platform-entry"`)
  assert.ok(issue('显式依赖声明'))
  mcpPackage.dependencies = { [contextPackage.name]: 'workspace:*' }
  fixture.set(manifest, mcpPackage)
  assert.deepEqual(verify(), [])
  fixture.set(source, 'export { entry } from "../../hep-context/contracts/platform-entry.ts"')
  assert.deepEqual(verify(), [])
  fixture.set(context + '/contracts/private-entry.ts', 'export const entry = true')
  fixture.set(source, 'export { entry } from "../../hep-context/contracts/private-entry.ts"')
  assert.ok(issue('包外私有实现'))

  const raw = 'platform/paths.mts'
  fixture.set(raw, 'export const entry = true')
  fixture.set(source, 'export { entry } from "../../../../platform/paths.mts"')
  assert.ok(issue('包外私有实现'))
  fixture.catalog.legacyPrivateImports = { [source]: [raw] }
  fixture.set(catalogPath, fixture.catalog)
  assert.deepEqual(verify(), [])
  fixture.files.delete(raw)
  assert.ok(issue('包外私有实现'))
  assert.ok(verify().some(item => item.path === catalogPath && item.message.includes(`失效的旧私有依赖 ${source} → ${raw}`)))
  fixture.set(raw, 'export const entry = true')
  fixture.set(source, 'export { entry } from "../../hep-context/contracts/platform-entry.ts"')
  assert.ok(verify().some(item => item.path === catalogPath && item.message.includes(`失效的旧私有依赖 ${source} → ${raw}`)))
  const privateTarget = context + '/contracts/private-entry.ts'
  fixture.catalog.legacyPrivateImports = { [source]: [privateTarget] }
  fixture.set(catalogPath, fixture.catalog)
  fixture.set(source, 'export { entry } from "../../hep-context/contracts/private-entry.ts"')
  assert.ok(issue('包外私有实现'))
})

test('冷启动合同的跨包文件入口须公开且声明依赖', () => {
  const fixture = workspaceFixture()
  const host = 'packages/runtime/hep-business-runtime'
  const control = 'packages/runtime/hep-business-control-client'
  const manifest = host + '/package.json'
  const source = host + '/contracts/boot.ts'
  const check = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  const hostPackage = JSON.parse(fixture.read(manifest)!.toString())
  const controlPackage = JSON.parse(fixture.read(control + '/package.json')!.toString())
  hostPackage.exports['./boot'] = './contracts/boot.ts'
  controlPackage.exports['./binding'] = './contracts/binding.ts'
  fixture.set(control + '/package.json', controlPackage)
  fixture.set(control + '/contracts/binding.ts', 'export const fixture = true')
  fixture.set(source, "export { fixture } from '../../hep-business-control-client/contracts/binding.ts'")
  fixture.set(manifest, hostPackage)
  assert.ok(check().some(issue => issue.path === source && issue.message.includes('私有')))
  hostPackage.dependencies = { [controlPackage.name]: 'workspace:*' }
  fixture.set(manifest, hostPackage)
  assert.deepEqual(check(), [])
  delete controlPackage.exports['./binding']
  fixture.set(control + '/package.json', controlPackage)
  assert.ok(check().some(issue => issue.path === source && issue.message.includes('私有')))
})

test('产品应用只通过声明的插件公开入口访问包', () => {
  const fixture = workspaceFixture()
  const path = 'apps/cli/hep.mts'
  const name = '@harness-engineering-platform/hep-evaluation'
  const manifest = 'apps/cli/package.json'
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  fixture.set(manifest, { name: '@harness-engineering-platform/cli' })
  fixture.set(path, `import '${name}'`)
  assert.ok(verify().some(issue => issue.path === path && issue.message.includes('依赖')))
  fixture.set(manifest, { name: '@harness-engineering-platform/cli', dependencies: { [name]: 'workspace:*' } })
  assert.deepEqual(verify(), [])
  fixture.set(path, "import '../../packages/host/hep-evaluation/src/index.ts'")
  assert.ok(verify().some(issue => issue.path === path && issue.message.includes('私有')))
})

test('产品应用的冷入口只允许指向已声明依赖的公开源码文件', () => {
  const path = 'apps/cli/manager-start.mts'
  const manifest = 'apps/cli/package.json'
  const app = JSON.parse(read(manifest).toString())
  const verify = (overrides: Map<string, Buffer>) => checkPluginCatalog(file => overrides.get(file) ?? readOptional(file), allFiles)
  assert.deepEqual(verify(new Map()), [])
  delete app.dependencies['@harness-engineering-platform/hep-deploy']
  assert.ok(verify(new Map([[manifest, Buffer.from(JSON.stringify(app))]])).some(issue => issue.path === path && issue.message.includes('私有')))
  const privateSource = read(path).toString().replace('../../packages/tooling/hep-deploy/manager-launch.mts', '../../packages/tooling/hep-deploy/platform-support/bootstrap/start.mts')
  assert.ok(verify(new Map([[path, Buffer.from(privateSource)]])).some(issue => issue.path === path && issue.message.includes('私有')))
})

test('独立节点包校验宿主装载、工作区目录及测试文件', () => {
  const fixture = workspaceFixture()
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  fixture.set(profilePath, [{ insert: [...fixture.rows, fixture.rows.find(row => row.id === 'hep-platform-client')] }])
  assert.ok(verify().some(issue => issue.path === profilePath && issue.message.includes('C01')))
  fixture.set(profilePath, [{ insert: fixture.rows.map(row => row.id === 'hep-platform-client' ? { ...row, disabled: true } : row) }])
  assert.ok(verify().some(issue => issue.path === profilePath && issue.message.includes('C01')))
  fixture.files.delete('packages/client/hep-platform-client/tests/index.test.mjs')
  assert.ok(verify().some(issue => issue.path.startsWith('packages/client/hep-platform-client') && issue.message.includes('测试')))
  fixture.set('packages/client/package.json', { name: '@harness-engineering-platform/client' })
  assert.ok(verify().some(issue => issue.path === 'packages/client/package.json'))
  fixture.set('packages/host/hep-composition-runtime/package.json', { name: '@harness-engineering-platform/hep-composition-runtime' })
  assert.ok(verify().some(issue => issue.path === 'packages/host/hep-composition-runtime/package.json'))
  fixture.set('pnpm-workspace.yaml', { packages: ['packages/host/*'] })
  assert.ok(verify().some(issue => issue.path === 'pnpm-workspace.yaml'))
})

test('原生 Node 插件入口禁止默认导出覆盖命名 apply', () => {
  const fixture = workspaceFixture()
  const entry = fixture.catalog.nodes.find(node => node.id === 'H03')!.source
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  fixture.set(entry, 'export function apply() {}; export default apply')
  assert.ok(verify().some(issue => issue.path === entry && issue.message.includes('命名 apply')))
  fixture.set(entry, 'function mount() {}; export { mount as apply, mount as default }')
  assert.ok(verify().some(issue => issue.path === entry && issue.message.includes('命名 apply')))
  fixture.set(entry, 'export default class Service {}; export * from "./hooks.ts"')
  const hooks = entry.replace(/index\.ts$/, 'hooks.ts')
  fixture.set(hooks, 'const mount = () => {}; export { mount as apply }; export * from "./index.ts"')
  assert.ok(verify().some(issue => issue.path === entry && issue.message.includes('命名 apply')))
  const manifest = entry.replace(/src\/index\.ts$/, 'package.json')
  const branding = '@harness-engineering-platform/hep-branding'
  const config = JSON.parse(fixture.read(manifest)!.toString())
  fixture.set(manifest, { ...config, dependencies: { [branding]: 'workspace:*' } })
  fixture.set(entry, `export default class Service {}; export * from "${branding}"`)
  assert.ok(verify().some(issue => issue.path === entry && issue.message.includes('命名 apply')))
  fixture.set(hooks, 'export * from "./index.ts"')
  fixture.set(entry, 'export default class Service { static apply() {} }; export type { Hook as apply }; type Hook = () => void; export * from "./hooks.ts"')
  const browser = fixture.catalog.nodes.find(node => node.id === 'C01')!.source
  fixture.set(browser, 'export function apply() {}; export default apply')
  assert.deepEqual(verify(), [])
})

test('离线工具须由 workspace 实际发现并声明现存的 TypeScript 公开源码', () => {
  const fixture = workspaceFixture()
  const name = '@harness-engineering-platform/hep-deploy'
  const directory = 'packages/tooling/hep-deploy', manifest = `${directory}/package.json`, workspace = 'pnpm-workspace.yaml'
  const entry = './agent/pack.mts', source = `${directory}/agent/pack.mts`
  const packageConfig = { name, private: true, type: 'module', exports: { './agent-pack': entry, './package.json': './package.json' } }
  const workspaceConfig = JSON.parse(fixture.read(workspace)!.toString())
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  fixture.catalog.packages[name] = directory
  fixture.set(catalogPath, fixture.catalog)
  fixture.set(manifest, packageConfig)
  fixture.set(source, 'export function pack() {}')
  assert.ok(verify().some(issue => issue.path === workspace && issue.message.includes(directory)))

  fixture.set(workspace, { packages: [...workspaceConfig.packages, 'packages/tooling/*', '!packages/tooling/hep-deploy'] })
  assert.ok(verify().some(issue => issue.path === workspace && issue.message.includes(directory)))
  fixture.set(workspace, { packages: [...workspaceConfig.packages, 'packages/tooling/*'] })
  assert.deepEqual(verify(), [])
  fixture.set(workspace, { packages: [...workspaceConfig.packages, './packages/tooling/hep-deploy/'] })
  assert.deepEqual(verify(), [])

  fixture.files.delete(source)
  assert.ok(verify().some(issue => issue.path === manifest && issue.message.includes('./agent-pack')))
  fixture.set(source, 'export function pack() {}')
  fixture.set(manifest, { ...packageConfig, exports: { './agent-pack': { import: entry } } })
  assert.ok(verify().some(issue => issue.path === manifest && issue.message.includes('./agent-pack')))
  fixture.set(manifest, { ...packageConfig, dsh: {} })
  assert.ok(verify().some(issue => issue.path === manifest && issue.message.includes('ESM')))
  fixture.set(manifest, packageConfig)
  const retired = 'platform/deploy/pack.mts', consumer = 'platform/revived-deployment.mts'
  fixture.set(retired, 'export {}')
  fixture.set(consumer, 'import "./deploy/pack.mts"')
  assert.ok(verify().some(issue => issue.path === retired && issue.message.includes('退役')))
  assert.ok(verify().some(issue => issue.path === consumer && issue.message.includes('退役')))
})

test('独立节点不能沿用原包过渡登记，浏览器和测试须接入实际装配', () => {
  const fixture = workspaceFixture()
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  fixture.catalog.legacyNodes = ['H13']
  fixture.set(catalogPath, fixture.catalog)
  assert.ok(verify().some(issue => issue.path === catalogPath && issue.message.includes('已退出原包')))
  delete fixture.catalog.legacyNodes
  fixture.set(catalogPath, fixture.catalog)
  const manifest = 'packages/client/hep-platform-client/package.json'
  const pkg = JSON.parse(fixture.read(manifest)!.toString())
  pkg.exports['./client'] = './lib/index.js'
  fixture.set(manifest, pkg)
  assert.ok(verify().some(issue => issue.path === manifest && issue.message.includes('浏览器入口')))
  fixture.set('.hep/checks.json', { test_suites: { 'test-plugin': [] } })
  assert.equal(verify().filter(issue => issue.path.endsWith('/tests')).length, 25)
})

test('聚合包不得通过旧出口、别名或 main 恢复已退役的插件', () => {
  const manifest = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
  const input = JSON.parse(read(manifest).toString())
  const verify = (pkg: unknown) => checkPluginCatalog(path => path === manifest
    ? Buffer.from(JSON.stringify(pkg)) : readOptional(path), allFiles).filter(issue => issue.path === manifest)
  assert.deepEqual(verify(input), [])
  const findings = verify({ ...input, main: 'lib/index.js', exports: {
    ...input.exports, '.': './lib/index.js', './mcp': './lib/support-mcp-services.js', './offline-knowledge': './lib/standalone-knowledge.js',
    './alternate': { import: './lib/support-host-context.js', require: { default: './lib/client.js' } },
    './compat-*': './lib/*.js',
  } })
  for (const entry of ['main', '出口 . ', '出口 ./mcp ', '出口 ./offline-knowledge ', '出口 ./alternate ', '出口 ./compat-* ']) {
    assert.ok(findings.some(issue => issue.message.includes(entry)), JSON.stringify(findings))
  }
})

test('兼容源码集合由退役源码派生，允许多个公开来源和独立别名', () => {
  const fixture = workspaceFixture()
  const manifest = 'packages/tooling/hep-deploy/platform-support/plugin/package.json', name = '@harness-engineering-platform/harness-platform'
  const h03 = 'packages/host/hep-mcp', h04 = 'packages/host/hep-business-control'
  const loader = './runtime-mcp-client', workspace = './mcp-workspace', access = './business-mcp-access'
  const future = './future-bridge'
  const compatibilitySources = {
    [loader]: [{ from: '@harness-engineering-platform/hep-mcp/native-client-loader', exports: ['loadMcpClientRuntime'] }],
    [workspace]: [{ from: '@harness-engineering-platform/hep-mcp/mcp-configuration-scope',
      exports: ['platformMcpConfigurationScope', 'readPlatformMcpSharedToken'] }],
    [access]: [{ from: '@harness-engineering-platform/hep-business-control/mcp-access', exports: ['createMcpAccess'] }],
    [future]: [
      { from: '@harness-engineering-platform/hep-mcp/native-client-loader', exports: ['loadMcpClientRuntime as load'] },
      { from: '@harness-engineering-platform/hep-business-control/mcp-access', exports: ['createMcpAccess as connect'] },
    ],
  }
  const exports = Object.fromEntries(Object.keys(compatibilitySources).map(key => [key, `./lib/support-${key.slice(2)}.js`]))
  const baseline = { name, exports, compatibilitySources }
  const owners = [
    [h03, './native-client-loader', './contracts/native-client-loader.ts', 'contracts/native-client-loader.ts'],
    [h03, './mcp-configuration-scope', './contracts/mcp-configuration-scope.ts', 'contracts/mcp-configuration-scope.ts'],
    [h04, './mcp-access', './lib/mcp-access.js', 'src/mcp-access.ts'],
  ]
  for (const [directory, key, target, source] of owners) {
    const file = directory + '/package.json', pkg = JSON.parse(fixture.read(file)!.toString())
    fixture.set(file, { ...pkg, exports: { ...pkg.exports, [key]: target } })
    fixture.set(`${directory}/${source}`, 'export {}')
  }
  fixture.catalog.packages[name] = 'packages/tooling/hep-deploy/platform-support/plugin'
  fixture.catalog.nodes.find((item: { id: string }) => item.id === 'H03').ownership = {
    retiredSources: [loader, workspace, future, './fully-retired'].map(key => `packages/tooling/hep-deploy/platform-support/plugin/src/support/${key.slice(2)}.ts`),
    retiredAggregateExports: { './former-alias': './lib/support-fully-retired.js' },
  }
  fixture.catalog.nodes.find((item: { id: string }) => item.id === 'H04').ownership = {
    retiredSources: ['packages/tooling/hep-deploy/platform-support/plugin/src/support/business-mcp-access.ts'], retiredAggregateExports: {},
  }
  fixture.set(catalogPath, fixture.catalog)
  const verify = (aggregate: unknown = baseline) => {
    fixture.set(manifest, aggregate)
    return checkPluginCatalog(fixture.read, [...fixture.files.keys()]).filter(issue => issue.path === manifest)
  }
  assert.deepEqual(verify(), [])
  const [forward] = compatibilitySources[loader]
  for (const value of [undefined, [], forward,
    [{ ...forward, from: `${name}/runtime-mcp-client` }],
    [{ ...forward, from: '@harness-engineering-platform/hep-mcp/src/native-client-loader.ts' }],
    [{ ...forward, from: '@harness-engineering-platform/hep-mcp/unregistered' }],
    [{ ...forward, exports: ['*'] }],
    [{ ...forward, exports: ['loadMcpClientRuntime as'] }],
    [{ ...forward, exports: ['loadMcpClientRuntime', 'anotherExport as loadMcpClientRuntime'] }],
  ]) {
    assert.ok(verify({ ...baseline, compatibilitySources: { ...compatibilitySources, [loader]: value } })
      .some(issue => issue.message.includes(loader)))
  }
  const duplicate = [compatibilitySources[future][0], { ...compatibilitySources[future][1], exports: ['createMcpAccess as load'] }]
  assert.ok(verify({ ...baseline, compatibilitySources: { ...compatibilitySources, [future]: duplicate } })
    .some(issue => issue.message.includes('重复导出目标')))
  assert.ok(verify({ ...baseline, compatibilitySources: { ...compatibilitySources, [loader]: [forward, { ...forward, exports: ['other'] }] } })
    .some(issue => issue.message.includes('重复声明同一公开子出口')))
  assert.ok(verify({ ...baseline, compatibilitySources: { ...compatibilitySources, './unexpected': compatibilitySources[access] } })
    .some(issue => issue.message.includes('./unexpected')))
  assert.ok(verify({ ...baseline, exports: { ...exports, [access]: './lib/alternate.js' } })
    .some(issue => issue.message.includes('原制品入口')))
  fixture.files.delete(`${h04}/src/mcp-access.ts`)
  assert.ok(verify().some(issue => issue.message.includes('缺少可用的所属包公开源码出口')))

  const h03Manifest = h03 + '/package.json', pkg = JSON.parse(fixture.read(h03Manifest)!.toString())
  delete pkg.exports['./mcp-configuration-scope']
  pkg.exports['./native-client-loader'] = './src/native-client-loader.ts'
  fixture.set(`${h03}/src/native-client-loader.ts`, 'export {}')
  fixture.set(h03Manifest, pkg)
  assert.ok(verify().some(issue => issue.message.includes('hep-mcp/mcp-configuration-scope')))
  assert.ok(verify().some(issue => issue.message.includes('hep-mcp/native-client-loader')))
})

test('前三项聚合兼容保持已发布的具名转发表面', () => {
  const { compatibilitySources } = JSON.parse(read('packages/tooling/hep-deploy/platform-support/plugin/package.json').toString())
  assert.deepEqual(compatibilitySources['./runtime-mcp-client'], [
    { from: '@harness-engineering-platform/hep-mcp/native-client-loader', exports: ['loadMcpClientRuntime'] },
  ])
  assert.deepEqual(compatibilitySources['./mcp-workspace'], [
    { from: '@harness-engineering-platform/hep-mcp/mcp-configuration-scope', exports: ['platformMcpConfigurationScope', 'readPlatformMcpSharedToken'] },
  ])
  assert.deepEqual(compatibilitySources['./business-mcp-access'], [
    { from: '@harness-engineering-platform/hep-business-control/mcp-access', exports: ['createMcpAccess'] },
  ])
})

test('已迁移的兼容源码不能以旧路径符号链接恢复', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'hep-retired-compatibility-source-'))
  const fixture = workspaceFixture()
  const source = 'packages/tooling/hep-deploy/platform-support/plugin/src/support/runtime-mcp-client.ts'
  fixture.catalog.nodes.find((node: { id: string }) => node.id === 'H03').ownership = {
    retiredSources: [source], retiredAggregateExports: {},
  }
  fixture.set(catalogPath, fixture.catalog)
  const link = join(scratch.path, source)
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync('./unavailable.ts', link)
  assert.equal(fixture.read(source), undefined)
  const findings = checkPluginCatalog(fixture.read, [...fixture.files.keys()], scratch.path)
  assert.ok(findings.some(issue => issue.path === source && issue.message.includes('H03 已迁移')))
})

test('当前源码禁止依赖为旧制品保留的聚合', () => {
  const fixture = workspaceFixture()
  const imports = [
    'host-context', 'asset-foundation', 'evaluation-foundation', 'managed-rpc', 'agent-management', 'business-control-services',
    'mcp-workspace', 'runtime-mcp-client', 'composition-assets', 'business-mcp-access',
  ].flatMap(name => [
    [`packages/host/hep-mcp/src/legacy-${name}.mts`, `@harness-engineering-platform/harness-platform/${name}`],
    [`apps/cli/legacy-${name}.mts`, `../../packages/tooling/hep-deploy/platform-support/plugin/src/support/${name}.ts`],
    [`${platformSupport}/bootstrap/legacy-${name}.mts`, `../plugin/lib/support-${name}.js`],
  ])
  for (const [path, specifier] of imports) fixture.set(path, `import '${specifier}'`)
  const findings = checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  for (const [path] of imports) {
    assert.ok(findings.some(issue => issue.path === path && issue.message.includes('仅供旧制品兼容')), path)
  }
})

test('目录校验阻断重新加入已退役的聚合、分模式 Provider 及检查源码', () => {
  const fixture = workspaceFixture()
  const paths = ['packages/tooling/hep-deploy/platform-support/plugin/src/client.tsx', 'packages/tooling/hep-deploy/platform-support/plugin/src/plugins/identity-http.ts',
    'packages/tooling/hep-deploy/platform-support/plugin/business/runtime.ts', 'platform/check/runner.mts']
  for (const path of paths) fixture.set(path, 'export {}')
  const findings = checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  for (const path of paths) assert.ok(findings.some(issue => issue.path === path && issue.message.includes('退役')), path)
})

test('管理 Profile 拒绝已退役 Provider 的停用覆盖和插入', () => {
  const fixture = workspaceFixture()
  fixture.set(profilePath, [{ insert: fixture.rows }, { id: 'hep-identity-local', disabled: true }])
  fixture.set(managementHostPatch, [{ insert: [{ id: 'hep-policy-http', name: '@fixture/provider', disabled: true }] }])
  const findings = checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.ok(findings.some(issue => issue.path === profilePath && issue.message.includes('已退役 Provider Loader hep-identity-local')))
  assert.ok(findings.some(issue => issue.path === managementHostPatch && issue.message.includes('已退役 Provider Loader hep-policy-http')))
})

test('管理 Host Bundle 门禁拦截层级顺序漂移、双入口和后置模型覆盖', () => {
  assert.deepEqual(checkManagementHostBundle({ root: programRoot, read: readOptional }), [])
  const manifest = 'packages/tooling/hep-deploy/platform-support/profile/package.json'
  const legacy = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
  const selection = JSON.parse(read(manifest).toString()).dsh.profile.bundles
  const override = (file: string, value: string | undefined) => {
    const bytes = value === undefined ? undefined : Buffer.from(value)
    return checkManagementHostBundle({ root: programRoot, read: path => path === file ? bytes : readOptional(path) })
  }
  for (const bundles of [selection.toReversed(), [...selection, selection.at(-1)], [...selection, '@harness-engineering-platform/harness-platform']]) {
    assert.ok(override(manifest, JSON.stringify({ dsh: { profile: { bundles } } })).some(issue => issue.path === manifest))
  }
  for (const [file, value] of [
    [managementHostPatch, undefined],
    [managementHostPatch, read(managementHostPatch).toString() + '\n- id: agent-default-model\n'],
    [profilePath, read(profilePath).toString() + '\n- id: llm-deepseek\n'],
    ['packages/tooling/hep-deploy/platform-support/plugin/cordis.patch.yml', '[]\n'],
    [legacy, JSON.stringify({ dsh: { bundle: { patch: './cordis.patch.yml' } } })],
  ] as const) assert.ok(override(file, value).some(issue => issue.path === file), file)
})

test('管理 Host Bundle 的历史兼容入口只接受指向同一源的相对符号链接', () => {
  using scratch = mkdtempDisposableSync(join(tmpdir(), 'hep-check-management-host-'))
  const legacy = 'packages/tooling/hep-deploy/platform-support/plugin/management-host.patch.yml', retired = 'packages/tooling/hep-deploy/platform-support/plugin/cordis.patch.yml'
  const link = join(scratch.path, legacy), target = posix.relative(posix.dirname(legacy), managementHostPatch)
  mkdirSync(dirname(link), { recursive: true })
  const findings = () => checkManagementHostBundle({ root: scratch.path, read: readOptional })
  assert.ok(findings().some(issue => issue.path === legacy))
  writeFileSync(link, target)
  assert.ok(findings().some(issue => issue.path === legacy))
  unlinkSync(link)
  symlinkSync('./cordis.patch.yml', link)
  assert.ok(findings().some(issue => issue.path === legacy))
  unlinkSync(link)
  symlinkSync(target, link)
  assert.deepEqual(findings(), [])
  symlinkSync(target, join(scratch.path, retired))
  assert.ok(findings().some(issue => issue.path === retired))
})

test('平台源码通过精确存量登记收口反向私有引用，节点迁移后不再接受该登记', () => {
  const fixture = workspaceFixture()
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  const caller = 'packages/tooling/hep-deploy/platform-support/plugin/src/support/existing-fixture.ts'
  const target = 'packages/host/hep-assets/src/index.ts'
  const relativeTarget = posix.relative(posix.dirname(caller), target)
  const importedType = `export type { AssetOperations } from "${relativeTarget}"`
  fixture.set(caller, importedType)
  assert.ok(verify().some(issue => issue.path === caller && issue.message.includes('私有')))

  fixture.catalog.legacyPrivateImports = { [caller]: [target] }
  fixture.set(catalogPath, fixture.catalog)
  assert.deepEqual(verify(), [])

  const anotherCaller = 'packages/tooling/hep-deploy/platform-support/plugin/src/support/legacy-asset.ts'
  fixture.set(anotherCaller, importedType)
  assert.ok(verify().some(issue => issue.path === anotherCaller && issue.message.includes('私有')))
  fixture.files.delete(anotherCaller)

  fixture.set(caller, 'export type { AssetOperations } from "@harness-engineering-platform/hep-assets"')
  assert.ok(verify().some(issue => issue.path === catalogPath && issue.message.includes('失效')))
  fixture.set(caller, importedType)

  fixture.catalog.nodes.find((node: { id: string }) => node.id === 'H02').ownership = {
    retiredSources: ['packages/tooling/hep-deploy/platform-support/plugin/src/agents/asset-operations.ts'],
    retiredAggregateExports: { './assets-services': './lib/support-assets-services.js' },
  }
  fixture.set(catalogPath, fixture.catalog)
  assert.ok(verify().some(issue => issue.path === caller && issue.message.includes('私有')))

  delete fixture.catalog.legacyPrivateImports
  fixture.set(catalogPath, fixture.catalog)
  fixture.set(caller, 'export type { AssetOperations } from "@harness-engineering-platform/hep-assets"')
  assert.deepEqual(verify(), [])

  fixture.set(caller, 'export type { AssetOperations } from "@harness-engineering-platform/hep-assets/src/index.ts"')
  assert.ok(verify().some(issue => issue.path === caller && issue.message.includes('公开出口')))
  const assetsManifest = 'packages/host/hep-assets/package.json'
  const packageDeclaration = JSON.parse(fixture.read(assetsManifest)!.toString())
  packageDeclaration.exports['./source'] = './lib/source.js'
  fixture.set(assetsManifest, packageDeclaration)
  fixture.set(caller, 'export type { AssetOperations } from "@harness-engineering-platform/hep-assets/source"')
  assert.deepEqual(verify(), [])

  packageDeclaration.exports['./source'] = { types: './src/source.ts', import: './lib/source.js' }
  fixture.set(assetsManifest, packageDeclaration)
  assert.ok(verify().some(issue => issue.path === caller && issue.message.includes('私有')))
})

test('已迁移节点的旧实现和专用出口不能通过改名或条件导出恢复', () => {
  const fixture = workspaceFixture()
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  const path = 'packages/tooling/hep-deploy/platform-support/plugin/src/agents/asset-operations.ts'
  const manifest = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
  fixture.catalog.nodes.find((node: { id: string }) => node.id === 'H02').ownership = {
    retiredSources: [path], retiredAggregateExports: { './assets-services': './lib/support-assets-services.js' },
  }
  fixture.set(catalogPath, fixture.catalog)
  fixture.set(path, 'export {}')
  fixture.set(manifest, {
    name: '@harness-engineering-platform/harness-platform',
    exports: { './assets-services': './lib/renamed.js', './alternate': { import: './lib/support-assets-services.js' },
      './hidden-*': './lib/support-*.js' },
  })
  const findings = verify()
  assert.ok(findings.some(issue => issue.path === path && issue.message.includes('H02')))
  for (const key of ['./assets-services', './alternate', './hidden-*']) {
    assert.ok(findings.some(issue => issue.path === manifest && issue.message.includes('H02') && issue.message.includes(key)), key)
  }
  fixture.files.delete(path)
  fixture.files.delete(manifest)
  assert.deepEqual(verify(), [])

  const legacyConsumer = 'packages/tooling/hep-deploy/platform-support/plugin/src/support/renamed.ts'
  fixture.set(legacyConsumer, 'export * from "../agents/asset-operations.ts"')
  assert.ok(verify().some(issue => issue.path === legacyConsumer && issue.message.includes('退役')))
  fixture.set(legacyConsumer, 'export * from "@harness-engineering-platform/harness-platform/assets-services"')
  assert.ok(verify().some(issue => issue.path === legacyConsumer && issue.message.includes('退役')))
})

test('已登记的测试不能直接装载退役源码或聚合出口', () => {
  const fixture = workspaceFixture()
  const testFile = 'packages/tooling/hep-deploy/platform-support/plugin/test/retired-owner.test.mjs'
  fixture.catalog.nodes.find((node: { id: string }) => node.id === 'H02').ownership = {
    retiredSources: ['packages/tooling/hep-deploy/platform-support/plugin/src/agents/asset-operations.ts'],
    retiredAggregateExports: { './assets-services': './lib/support-assets-services.js' },
  }
  fixture.set(catalogPath, fixture.catalog)
  const checks = JSON.parse(fixture.read('.hep/checks.json')!.toString())
  checks.test_suites['test-unit'] = ['packages/tooling/hep-deploy/platform-support/plugin/test/*.test.mjs']
  fixture.set('.hep/checks.json', checks)
  const lines = [
    'import "../src/agents/asset-operations.ts"',
    'await import("@harness-engineering-platform/harness-platform/assets-services")',
  ]
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()]).filter(issue => issue.path === testFile)
  fixture.set(testFile, lines.join('\n'))
  assert.deepEqual(verify().map(issue => issue.line), [1, 2])
  fixture.set(testFile, `export const historicalFixture = ${JSON.stringify(lines.join('\n'))}`)
  assert.deepEqual(verify(), [])
})

test('H01 禁止恢复后台任务的旧聚合转发', () => {
  const retired = 'packages/tooling/hep-deploy/platform-support/plugin/src/background.ts'
  const source = Buffer.from("export * from '@harness-engineering-platform/hep-context/background'")
  const findings = checkPluginCatalog(path => path === retired ? source : readOptional(path), [...new Set([...allFiles, retired])])
  assert.ok(findings.some(finding => finding.path === retired && finding.message.includes('H01')))
})

test('H09 禁止恢复聚合目录里的 SDK Worker 回归', () => {
  const retired = 'packages/tooling/hep-deploy/platform-support/plugin/test/sdk-operations.test.mjs'
  const findings = checkPluginCatalog(path => path === retired ? Buffer.from('import "node:test"') : readOptional(path), [...allFiles, retired])
  assert.ok(findings.some(finding => finding.path === retired && finding.message.includes('H09')))
})

for (const [node, domain, previous, published] of [
  ['H02', '业务身份', 'business-identity.ts', 'hep-assets/business-identity'],
  ['H04', '业务控制合同', 'business-control/contracts.ts', 'hep-business-control/contract'],
]) {
  test(`${node} 禁止恢复${domain}旧转发及其生产引用`, () => {
    const retired = `packages/tooling/hep-deploy/platform-support/plugin/src/${previous}`
    const consumer = `${platformSupport}/contract-probe.mts`
    const overrides = new Map([
      [retired, Buffer.from(`export * from '@harness-engineering-platform/${published}'`)],
      [consumer, Buffer.from(`export * from './plugin/src/${previous}'`)],
    ])
    const findings = checkPluginCatalog(path => overrides.get(path) ?? readOptional(path), [...new Set([...allFiles, ...overrides.keys()])])
    for (const path of overrides.keys()) assert.ok(findings.some(finding => finding.path === path && finding.message.includes(node)), path)
  })
}

test('H07 当前目录禁止恢复旧实例源码、聚合入口及其遗留制品', () => {
  const retiredSources = ['instances/index.ts', 'instances/operations.ts', 'instances/state.ts', 'support/instances-services.ts', 'models/runtime.ts', 'models/binding-runtime.ts']
    .map(path => `packages/tooling/hep-deploy/platform-support/plugin/src/${path}`)
  const aggregatePath = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
  const artifact = 'lib/support-instances-services.js'
  const consumer = 'packages/tooling/hep-deploy/platform-support/plugin/src/support/instance-legacy-fixture.ts'
  const manifest = JSON.parse(read(aggregatePath).toString())
  manifest.exports['./instances-services'] = './lib/renamed.js'
  manifest.exports['./legacy-instance'] = { import: './' + artifact }

  const overrides = new Map(retiredSources.map(path => [path, Buffer.from('export {}')]))
  overrides.set(aggregatePath, Buffer.from(JSON.stringify(manifest)))
  overrides.set(consumer, Buffer.from('export * from "@harness-engineering-platform/harness-platform/instances-services"'))

  const findings = checkPluginCatalog(path => overrides.get(path) ?? readOptional(path), [...new Set([...allFiles, ...overrides.keys()])])
  for (const path of [...retiredSources, consumer]) {
    assert.ok(findings.some(issue => issue.path === path && issue.message.includes('H07')), path)
  }
  for (const entry of ['./instances-services', './legacy-instance']) {
    assert.ok(findings.some(issue => issue.path === aggregatePath && issue.message.includes('H07') && issue.message.includes(entry)), entry)
  }
  assert.deepEqual(findRetiredPluginArtifacts(path => path === artifact, programRoot), [artifact])
})

test('H08 Worker 由目录装配，公开导出和退役制品引用均被阻断', () => {
  const fixture = workspaceFixture()
  const directory = 'packages/host/hep-delivery', worker = `${directory}/src/worker.ts`, manifest = `${directory}/package.json`
  const aggregate = 'packages/tooling/hep-deploy/platform-support/plugin/package.json', consumer = 'packages/tooling/hep-deploy/h08-fixture.mts'
  const h08 = fixture.catalog.nodes.find(node => node.id === 'H08')
  h08.ownership = { retiredSources: [], retiredAggregateExports: {}, retiredAggregateArtifacts: ['./lib/agent-deployment-worker.js'] }
  fixture.set(catalogPath, fixture.catalog)
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(verify(), [])

  fixture.files.delete(worker)
  assert.ok(verify().some(issue => issue.path === worker && issue.message.includes('缺少私有 Node 制品源码')))
  fixture.set(worker, 'export {}')
  const pkg = JSON.parse(fixture.read(manifest)!.toString())
  pkg.exports['./worker'] = { import: './lib/worker.js' }
  fixture.set(manifest, pkg)
  fixture.set(aggregate, { exports: { './old-worker': './lib/agent-deployment-worker.js' } })
  fixture.set(consumer, 'import "../../../packages/tooling/hep-deploy/platform-support/plugin/lib/agent-deployment-worker.js"')
  const issues = verify()
  assert.ok(issues.some(issue => issue.path === manifest && issue.message.includes('不得公开导出')))
  assert.ok(issues.some(issue => issue.path === aggregate && issue.message.includes('H08') && issue.message.includes('退役')))
  assert.ok(issues.some(issue => issue.path === consumer && issue.message.includes('H08') && issue.message.includes('退役')))
})

test('R03 证据实现进入私有制品清单，保留公开合同和原生角色边界', () => {
  const directory = 'packages/runtime/hep-business-feedback'
  const source = `${directory}/src/evidence.ts`, output = `${directory}/lib/evidence.js`
  const node = nativePlugins(programRoot).find(item => item.id === 'R03')!
  assert.deepEqual(node.privateEntries, [{ source, output, stagedOutput: `native-${output}` }])
  assert.equal(node.artifacts.filter(item => item.output === output).length, 1)
  assert.deepEqual(node.sourceContracts.find(item => item.key === './evidence'), {
    key: './evidence', source: `${directory}/contracts/evidence.ts`,
  })
  assert.ok(nativeManagementPackages(programRoot).every(item => item.id !== 'R03'))

  const fixture = workspaceFixture()
  const manifest = `${directory}/package.json`
  const pkg = JSON.parse(fixture.read(manifest)!.toString())
  pkg.exports['./evidence'] = './contracts/evidence.ts'
  fixture.set(`${directory}/contracts/evidence.ts`, 'export {}')
  fixture.set(manifest, pkg)
  const verify = () => checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  assert.deepEqual(verify(), [])

  fixture.files.delete(source)
  assert.ok(verify().some(issue => issue.path === source && issue.message.includes('缺少私有 Node 制品源码')))
  fixture.set(source, 'export {}')
  pkg.exports['./internal-evidence'] = { default: './lib/evidence.js' }
  fixture.set(manifest, pkg)
  assert.ok(verify().some(issue => issue.path === manifest && issue.message.includes('不得公开导出')))

  for (const id of ['R01', 'R02', 'C02']) {
    fixture.catalog.nodes.find((item: { id: string }) => item.id === id).privateNodeEntries = ['evidence']
  }
  fixture.set(catalogPath, fixture.catalog)
  const findings = verify()
  for (const id of ['R01', 'R02', 'C02']) {
    assert.ok(findings.some(issue => issue.path === catalogPath && issue.message.includes(`${id} 的私有 Node 制品`)))
  }
})

test('H08 阻止恢复独立启动的旧聚合源码', () => {
  const retired = ['bootstrap', 'bridge', 'config', 'connection', 'plugin'].map(name => `packages/tooling/hep-deploy/platform-support/plugin/src/standalone/${name}.ts`)
  const overrides = new Map(retired.map(path => [path, Buffer.from('export {}')]))
  const results = checkPluginCatalog(path => overrides.get(path) ?? readOptional(path), [...new Set([...allFiles, ...retired])])
  for (const path of retired) assert.ok(results.some(issue => issue.path === path && issue.message.includes('H08')), path)
})

test('管理 Profile、候选节点和包 exports 的漂移均阻断目录校验', () => {
  assert.deepEqual(checkPluginCatalog(readOptional, allFiles), [])
  const { nodes, packages } = JSON.parse(read(catalogPath).toString())
  const assets = nodes.find((node: { id: string }) => node.id === 'H02')
  const assetsEntry = assets.package + (assets.exportPath === '.' ? '' : assets.exportPath.slice(1))
  const original = read(profilePath).toString()
  for (const changed of [
    original.replace('    - id: hep-assets', '    - id: hep-wrong'),
    original + "\n- insert:\n    - id: hep-composition-runtime\n      name: candidate\n",
    original.replace(assetsEntry, assetsEntry + '/incorrect'),
  ]) assert.ok(checkPluginCatalog(path => path === profilePath ? Buffer.from(changed) : readOptional(path), allFiles)
    .some(issue => issue.path === profilePath))
  const client = nodes.find((node: { id: string }) => node.id === 'C02')
  const manifest = packages[client.package] + '/package.json'
  const pkg = JSON.parse(read(manifest).toString())
  delete pkg.exports['./client']
  assert.ok(checkPluginCatalog(path => path === manifest ? Buffer.from(JSON.stringify(pkg)) : readOptional(path), allFiles)
    .some(issue => issue.path === manifest && issue.message.includes('C02')))
})

test('公开子出口的目录检查和制品准备使用同一个运行目标', () => {
  const fixture = workspaceFixture()
  const directory = 'packages/host/hep-engineering'
  const manifest = directory + '/package.json'
  const pkg = JSON.parse(fixture.read(manifest)!.toString())
  const source = directory + '/src/asset-compiler.ts'
  fixture.set(source, 'export function compile() {}')
  const verify = (value: object) => {
    fixture.set(manifest, { ...pkg, exports: { ...pkg.exports, './asset-compiler': value } })
    return checkPluginCatalog(fixture.read, [...fixture.files.keys()])
  }
  assert.deepEqual(verify({ types: './lib/types/asset-compiler.d.ts', default: './lib/asset-compiler.js' }), [])
  assert.ok(verify({ default: './lib/another.js', import: './lib/asset-compiler.js' })
    .some(issue => issue.path === manifest && issue.message.includes('./asset-compiler')))
})

test('目录校验核对正式产品名、浏览器声明与 SDK 基础 Profile', () => {
  const sdk = 'packages/runtime/hep-business-runtime/adapter/sdk-profile.patch.yml'
  const { nodes, packages } = JSON.parse(read(catalogPath).toString())
  const client = nodes.find((node: { id: string }) => node.id === 'C02')
  const runtime = nodes.find((node: { id: string }) => node.id === 'R01')
  const pkg = packages[client.package] + '/package.json'
  const manifest = JSON.parse(read(pkg).toString())
  manifest.dsh.client.platform = 'other'
  const runtimeEntry = runtime.package + (runtime.exportPath === '.' ? '' : runtime.exportPath.slice(1))
  const cases = [
    [catalogPath, read(catalogPath).toString().replace('"4.3"', '"4.1"')],
    [catalogPath, read(catalogPath).toString().replace('Harness工程平台', '部署显示名')],
    [pkg, JSON.stringify(manifest)],
    [sdk, read(sdk).toString() + `\n- insert:\n    - id: custom-web\n      name: "${runtimeEntry}"\n`],
    [sdk, read(sdk).toString() + '\n- id: hep-business-feedback\n  disabled: false\n'],
  ]
  for (const [file, content] of cases) {
    assert.ok(checkPluginCatalog(path => path === file ? Buffer.from(content) : readOptional(path), allFiles)
      .some(issue => issue.path === file), file)
  }
})

test('Web 启动器生成的 Loader 配置按控制绑定、反馈开关选择实际发布入口', () => {
  const base: BusinessRuntimeConfig = {
    assetRoot: '/assets', stateRoot: '/state', coordinatorOrigin: 'http://localhost',
    binding: { workspaceId: 'test', instanceId: 'instance', agentId: 'agent', runtimeGeneration: '1', sourceDigest: 'sha256:' + 'a'.repeat(64) },
  }
  const { nodes } = JSON.parse(read(catalogPath).toString()) as {
    nodes: { id: string; name: string; package: string; output: string }[]
  }
  const hostEntry = '/published/business/packages/hep-business-runtime/lib/index.js'
  for (const toolControl of [false, true]) for (const feedbackMode of [false, true]) {
    const rows = createBusinessRuntimePatch({ ...base, toolControl, feedbackMode }, hostEntry) as {
      insert?: { id: string; name: string }[]
    }[]
    const actual = rows.flatMap(row => row.insert ?? []).filter(entry => entry.id.startsWith('hep-'))
    const expected = nodes.filter(node => node.id === 'R01' || node.id === 'R02' && (toolControl || feedbackMode)
      || (node.id === 'R03' || node.id === 'C02') && feedbackMode).map(node => ({
        id: node.name, name: '/published/business/packages/' + node.name + '/lib/index.js',
      }))
    assert.deepEqual(actual.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)),
      expected.sort((a, b) => a.id.localeCompare(b.id)))
  }
})
