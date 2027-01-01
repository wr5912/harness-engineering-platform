import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { collectEntries, writeChecksums } from '../manifest.mts'
import { dockerResourceVersions } from '../docker-resources.mts'
import { retainPlatformRuntimeArchive } from '../runtime-image-archive.mts'
import { pluginCatalogSourcePath } from '../../../host/hep-context/contracts/plugin-catalog.ts'
import { currentHarnessContractPath } from '../../../host/hep-assets/contracts/business-asset-contract.ts'
import { nativeBusinessRuntimeEntry } from '../../../runtime/hep-business-runtime/contracts/boot.ts'

const hash = value => createHash('sha256').update(value).digest('hex')
export function write(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode })
  if (mode !== undefined) chmodSync(path, mode)
}
export function writeRuntimeProjection(program, managerImports = [], runtimeImports = []) {
  const library = join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib')
  const runtimeArtifact = '../' + nativeBusinessRuntimeEntry
  const runtime = join(library, runtimeArtifact)
  if (!existsSync(runtime)) write(runtime, 'export {}\n')
  write(join(library, 'business-runtime-dependencies.json'), JSON.stringify({ schemaVersion: 1,
    artifacts: [['mcp-manager.js', managerImports], [runtimeArtifact, runtimeImports]]
      .map(([artifact, imports]) => ({ artifact, imports, sha256: hash(readFileSync(join(library, artifact))) })),
  }))
}
export function copyRuntimeInspectionModules(target) {
  const fromTool = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))
  const yaml = fromTool.resolve('js-yaml/package.json')
  const esbuild = fromTool.resolve('esbuild/package.json')
  const binary = `@esbuild/${process.platform}-${process.arch}`
  for (const [name, manifest] of [
    ['semver', fromTool.resolve('semver/package.json')], ['esbuild', esbuild],
    ['js-yaml', yaml], ['argparse', createRequire(yaml).resolve('argparse/package.json')],
    [binary, createRequire(esbuild).resolve(binary + '/package.json')],
  ]) cpSync(dirname(manifest), join(target, name), { recursive: true })
}
export function writePlatformPnpmFixture(assets, version) {
  const distribution = join(assets, 'pnpm/lib/node_modules/pnpm')
  write(join(distribution, 'package.json'), JSON.stringify({ name: 'pnpm', version, bin: { pnpm: 'bin/pnpm.cjs' } }))
  write(join(distribution, 'bin/pnpm.cjs'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(version)})\n`, 0o755)
  write(join(assets, 'pnpm/bin/pnpm'), '#!/bin/sh\nexec node "$(dirname -- "$0")/../lib/node_modules/pnpm/bin/pnpm.cjs" "$@"\n', 0o755)
}
export function command(name, args, cwd) { const result = spawnSync(name, args, { cwd, encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim() }
export function exportedCompose(root) {
  // 跨架构单测只展开同一份 JavaScript 的 Compose，目标二进制另行真机验证。
  return JSON.parse(command(process.execPath, [join(root, 'runtime/dsh-dev.mjs'),
    '--standalone-root', root, 'up', '--dry-run'])).compose
}
export function elf(arch) { const bytes = Buffer.alloc(64); bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]); bytes.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18); return bytes }
export function writeDshNativePrebuildFixture(dsh, arch = process.arch === 'arm64' ? 'arm64' : 'amd64') {
  const platform = arch === 'amd64' ? 'linux-x64' : 'linux-arm64'
  const directory = join(dsh, 'native/system/packages', platform)
  const binaries = [
    { tool: 'landlock-run', kind: 'static-musl', path: 'bin/landlock-run' },
    ...['glibc', 'musl'].map(libc => ({ tool: 'flock', kind: 'node-api', libc, path: `bin/${libc}/system.node`, napi: 8 })),
  ]
  write(join(directory, 'prebuilds.json'), JSON.stringify({ platform, binaries }))
  for (const entry of binaries) write(join(directory, entry.path), elf(arch), entry.tool === 'landlock-run' ? 0o755 : 0o644)
  return directory
}
export function writeFixtureNativeHarness({ candidate, business }, profile = 'web') {
  const home = 'dsh-home', directory = `${home}/profiles/${profile}`, bundle = `${directory}/harness-bundle`
  const name = '@hep-business/alpha'
  const repository = process.env.HARNESS_BUSINESS_AGENTS_ROOT
    ?? fileURLToPath(new URL('../../../../../manager-workspace/business-agents/', import.meta.url))
  write(join(business, currentHarnessContractPath), readFileSync(join(repository, currentHarnessContractPath)))
  write(join(candidate, 'harness.yaml'), `schema_version: '3.0'
agent: {id: alpha}
loadable_assets:
  home: dsh-home
  profile: ${profile}
  preset_id: alpha-main
credential_environment_keys: [TEST_MODEL_KEY]
`)
  write(join(candidate, home, 'AGENTS.md'), '# 初版\n')
  write(join(candidate, directory, 'package.json'), JSON.stringify({ dependencies: { [name]: 'link:./harness-bundle' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', `@deepseek-ai/dsh-${profile}-app`, name] } } }))
  write(join(candidate, bundle, 'package.json'), JSON.stringify({ name, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  write(join(candidate, directory, 'cordis.patch.yml'), JSON.stringify([
    { name: 'cordis:include', config: { path: './harness-bundle/presets/alpha-main/agent.cordis.yml' } },
  ]))
  write(join(candidate, bundle, 'cordis.patch.yml'), '[]\n')
  write(join(candidate, bundle, 'presets/alpha-main/agent.cordis.yml'), JSON.stringify([
    { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'alpha-main' } },
  ]))
  return { home, directory, bundle }
}

export function fixture(t, arch = 'amd64', id = 'business:alpha', { role, taglessArchive = false, profile = 'web', legacy = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'standalone-pack-')), program = join(root, 'program'), data = join(root, 'data'), business = join(root, 'business'), resources = join(root, 'resources'), out = join(root, 'out')
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
  })
  const candidate = join(business, 'agents/alpha'), fingerprint = 'sha256:' + 'f'.repeat(64), tag = `dsh:fixture-${arch}`
  write(join(data, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: business }] }))
  write(join(business, 'manifest.yaml'), 'agents:\n- {agent_id: alpha, path: agents/alpha, status: active}\n')
  if (legacy) {
    write(join(candidate, 'harness.yaml'), `agent: {id: alpha}
loadable_assets:
  workspace: dsh/workspace
  preset_root: dsh/presets
  managed_root: dsh/managed
  preset_id: alpha-main
  profile_patch: dsh/managed/alpha.patch.yml
`)
    write(join(candidate, 'dsh/workspace/AGENTS.md'), '# 旧资产\n')
    write(join(candidate, 'dsh/presets/alpha-main/agent.cordis.yml'), '[]\n')
    write(join(candidate, 'dsh/managed/alpha.patch.yml'), '[]\n')
  } else writeFixtureNativeHarness({ candidate, business }, profile)
  write(join(candidate, '.env'), 'UNDECLARED_TEST_KEY=excluded-fixture-value\n')
  write(join(data, 'agents/other/private.md'), '其他业务资料，不应进入包')
  write(join(candidate, 'RuntimeHOME/sessions/private.jsonl'), '旧会话，不应进入包')
  command('git', ['init', '-q'], business)
  command('git', ['add', '.'], business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '原始测试资产'], business)
  if (id.includes('@')) command('git', ['tag', decodeURIComponent(id.split('@')[1])], business)
  if (!legacy) write(join(candidate, 'dsh-home/AGENTS.md'), '# 当前已保存且未提交的业务规则\n')
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ cli_version: '1.0.0' }))
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts'), `console.log(JSON.stringify(${JSON.stringify({ tag, fingerprint })}))\n`)
  symlinkSync(new URL('../../../runtime/hep-business-runtime/adapter/dsh-dev.mts', import.meta.url), join(program, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.mts'))
  for (const name of ['runtime-environment.mts', 'sdk-preset.mts', 'sdk-profile.patch.yml']) {
    copyFileSync(new URL('../../../runtime/hep-business-runtime/adapter/' + name, import.meta.url), join(program, 'packages/runtime/hep-business-runtime/adapter', name))
  }
  for (const name of ['mcp-manager.js', 'model-binding-runtime.js', 'standalone-bootstrap.js', 'standalone-plugin.js', 'standalone-bridge.js', 'standalone-connection.js', 'standalone-knowledge.js']) write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib', name), 'export {}\n')
  writeRuntimeProjection(program)
  symlinkSync(new URL('../platform-support/plugin/node_modules', import.meta.url), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  const web = ['container-webserver.mjs', 'container-web-app.mjs']
  for (const name of web) write(join(program, 'apps/web/dsh-adapter/lib', name), 'export {}\n')
  write(join(program, 'apps/web/dsh-adapter/lib/build.outputs.json'), JSON.stringify({ schemaVersion: 1, files: web }))
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/runtime-compat/index.ts'), 'export {}\n')
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/runtime-compat/package.json'), '{"type":"module"}')
  mkdirSync(join(program, 'packages/tooling/hep-deploy'), { recursive: true })
  for (const group of ['client', 'provider', 'tooling/hep-document-parser']) {
    symlinkSync(new URL(`../../../../packages/${group}`, import.meta.url), join(program, 'packages', group), 'dir')
  }
  const runtime = new URL('../../../runtime/', import.meta.url)
  for (const name of readdirSync(runtime).filter(name => name !== 'hep-business-runtime')) {
    symlinkSync(new URL(name, runtime), join(program, 'packages/runtime', name), 'dir')
  }
  const businessRuntime = new URL('hep-business-runtime/', runtime)
  for (const name of readdirSync(businessRuntime).filter(name => name !== 'adapter')) {
    symlinkSync(new URL(name, businessRuntime), join(program, 'packages/runtime/hep-business-runtime', name))
  }
  const host = new URL('../../../../packages/host/', import.meta.url)
  const context = new URL('hep-context/', host)
  const pluginCatalog = join(program, pluginCatalogSourcePath)
  mkdirSync(dirname(pluginCatalog), { recursive: true })
  for (const name of readdirSync(host).filter(name => !['hep-context', 'hep-mcp'].includes(name))) {
    symlinkSync(new URL(name, host), join(program, 'packages/host', name))
  }
  const mcp = join(program, 'packages/host/hep-mcp')
  mkdirSync(mcp)
  for (const name of ['package.json', 'src', 'contracts', 'resources']) {
    cpSync(new URL(`hep-mcp/${name}`, host), join(mcp, name), { recursive: true })
  }
  const mcpDependencies = new URL('hep-mcp/node_modules', host)
  if (existsSync(mcpDependencies)) symlinkSync(mcpDependencies, join(mcp, 'node_modules'), 'dir')
  copyFileSync(new URL('package.json', context), join(program, 'packages/host/hep-context/package.json'))
  copyFileSync(new URL(`../../../../${pluginCatalogSourcePath}`, import.meta.url), pluginCatalog)
  for (const name of readdirSync(context).filter(name => name !== 'package.json' && name !== 'resources')) {
    symlinkSync(new URL(name, context), join(program, 'packages/host/hep-context', name))
  }
  copyFileSync(new URL('../package.json', import.meta.url), join(program, 'packages/tooling/hep-deploy/package.json'))
  symlinkSync(new URL('../zip.mts', import.meta.url), join(program, 'packages/tooling/hep-deploy/zip.mts'))
  copyFileSync(new URL('../bootstrap-docker.sh', import.meta.url), join(program, 'packages/tooling/hep-deploy/bootstrap-docker.sh'))
  mkdirSync(join(program, 'packages/tooling/hep-deploy/agent/runtime'), { recursive: true })
  for (const name of ['config.README.md']) copyFileSync(new URL(`../agent/runtime/${name}`, import.meta.url), join(program, 'packages/tooling/hep-deploy/agent/runtime', name))
  const labels = { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint, ...(role ? { 'io.hep.runtime-role': role } : {}) }
  const image = join(root, 'image'), config = JSON.stringify({ architecture: arch, os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: labels } })
  const imageId = hash(config)
  write(join(image, imageId + '.json'), config)
  write(join(image, 'manifest.json'), JSON.stringify([{ Config: imageId + '.json', RepoTags: taglessArchive ? [] : [tag], Layers: [] }]))
  mkdirSync(join(resources, 'images'), { recursive: true })
  command('tar', ['-C', image, '-cf', join(resources, 'images/dsh-runtime.tar'), 'manifest.json', imageId + '.json'])
  const dockerFiles = join(root, 'docker-files')
  write(join(dockerFiles, 'docker/docker'), elf(arch), 0o755)
  write(join(dockerFiles, 'docker/dockerd'), elf(arch), 0o755)
  mkdirSync(join(resources, 'docker'), { recursive: true })
  command('tar', ['-C', dockerFiles, '-czf', join(resources, 'docker/docker-fixture.tgz'), 'docker'])
  write(join(resources, 'docker/docker-compose'), elf(arch), 0o755)
  write(join(program, '.hep/state/deploy-platform-assets', arch, 'node/bin/node'), elf(arch), 0o755)
  const hostResources = join(program, '.hep/state/docker-resources', arch)
  mkdirSync(hostResources, { recursive: true })
  copyFileSync(join(resources, 'docker/docker-fixture.tgz'), join(hostResources, `docker-${dockerResourceVersions.docker}.tgz`))
  copyFileSync(join(resources, 'docker/docker-compose'), join(hostResources, 'docker-compose'))
  const hostFiles = collectEntries(hostResources)
  write(join(hostResources, 'manifest.json'), JSON.stringify({ schemaVersion: 1, arch, version: dockerResourceVersions.docker, composeVersion: dockerResourceVersions.compose, files: hostFiles, sources: { docker: {}, compose: {} } }))
  writeChecksums(hostResources, hostFiles)
  const resourceManifest = { schemaVersion: 1, arch, createdAt: '2026-10-29T00:00:00Z', image: { tag, id: `sha256:${imageId}`, arch, fingerprint, archive: 'images/dsh-runtime.tar' }, docker: { files: collectEntries(join(resources, 'docker')) }, dependencies: [] }
  write(join(resources, 'resources.json'), JSON.stringify(resourceManifest))
  write(join(data, '.hep/state/artifacts/runtime-images/registry.json'), JSON.stringify({ schemaVersion: 1, environment: 'lab', previousByInstance: {}, selected: { ...resourceManifest.image, role } }))
  const platformArchive = retainPlatformRuntimeArchive(data, resourceManifest.image, join(resources, resourceManifest.image.archive))
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({ dependencies: {} }))
  catalog({ program })
  const beforePath = process.env.PATH, bin = join(root, 'audit-bin'), trace = join(root, 'audit-calls.jsonl')
  write(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + '\\n')
if (args[0] === 'image' && args[1] === 'inspect') {
  console.log(JSON.stringify([{ Id: ${JSON.stringify('sha256:' + imageId)}, Architecture: ${JSON.stringify(arch)},
    Os: 'linux', Config: { Labels: ${JSON.stringify(labels)} },
    RepoTags: [${JSON.stringify(tag)}] }]))
} else if (args[0] === 'run') {
  const input = fs.readFileSync(0, 'utf8')
  const contract = JSON.parse(input.match(/^const contract = (.+);$/m)[1])
  const path = ${JSON.stringify(join(program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps'))}
  const node = JSON.parse(fs.readFileSync(path + '/package.json', 'utf8')).dependencies
  const python = fs.readFileSync(path + '/requirements.txt', 'utf8')
  for (const requirement of contract.python) {
    if (!python.includes(requirement)) throw new Error('标准镜像缺少 Python 依赖 ' + requirement)
  }
  const required = JSON.parse(input.match(/^const pythonRequirements = (.+);$/m)[1])
  const pythonObservations = required.map(requirement => {
    const [name, version] = requirement.split('==')
    if (!name || !version) throw new Error('固定 ZIP 夹具只提供精确包版本')
    return { requirement, applies: true, name, specifier: '==' + version, version, matches: true }
  })
  console.log(JSON.stringify({ status: 'passed', node, pythonObservations: JSON.stringify(pythonObservations) }))
} else {
  process.exit(91)
}
`, 0o755)
  const previousModelKey = process.env.TEST_MODEL_KEY
  process.env.PATH = bin + ':' + beforePath
  process.env.TEST_MODEL_KEY = 'synthetic-fixture-value'
  t.after(() => {
    process.env.PATH = beforePath
    if (previousModelKey === undefined) delete process.env.TEST_MODEL_KEY
    else process.env.TEST_MODEL_KEY = previousModelKey
  })
  return { root, candidate, program, data, business, resources, out, id, trace, platformArchive,
    input: { programRoot: program, assetRoot: data, agentId: 'alpha', experimentId: id, arch, mode: 'online', resourcesDir: resources, out } }
}

export function writeLockedDshPeers(t, program, dependencies) {
  const runtime = join(program, '.hep/toolchain/installed/dsh')
  const version = '1.0.0', packageManager = 'pnpm@11.28.5', pnpmLock = 'lockfileVersion: 9.0\n'
  write(join(runtime, 'pnpm-lock.yaml'), pnpmLock)
  write(join(runtime, 'package.json'), JSON.stringify({ version, packageManager }))
  write(join(runtime, 'apps/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', dependencies }))
  for (const [name, peerVersion] of Object.entries(dependencies)) {
    write(join(runtime, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: peerVersion }))
  }
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({
    commit: 'a'.repeat(40), tree: 'b'.repeat(40), cli_version: version, repository: 'https://example.invalid/dsh.git',
    package_manager: packageManager, pnpm_lock_sha256: hash(pnpmLock),
  }))
  const declarations = process.env.HEP_DSH_DECLARATIONS_ROOT
  process.env.HEP_DSH_DECLARATIONS_ROOT = runtime
  t.after(() => {
    if (declarations === undefined) delete process.env.HEP_DSH_DECLARATIONS_ROOT
    else process.env.HEP_DSH_DECLARATIONS_ROOT = declarations
  })
}

export function catalog(f, dependencies = {}, python = '') {
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json'), JSON.stringify({ dependencies }))
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies }, ...Object.fromEntries(Object.entries(dependencies).map(([name, version]) => ['node_modules/' + name, { version, integrity: 'sha512-fixture' }])) } }))
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/requirements.txt'), python)
}
export function exportRecord(f, result) {
  return JSON.parse(readFileSync(join(f.data, '.hep/state/artifacts/agent-deployments', result.manifest.package.name + '.export.json'), 'utf8'))
}
