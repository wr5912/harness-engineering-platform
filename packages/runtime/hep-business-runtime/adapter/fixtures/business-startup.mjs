import { chmodSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mcpRuntimeCatalogPath } from '../../../../host/hep-mcp/contracts/runtime-catalog.ts'
import { overrideProgramRoot } from '../../../../../tests/support/testkit.mts'
import { collectEntries, sha256Text } from '@harness-engineering-platform/hep-deploy/manifest'
import { runtimeBundleRoot } from '../runtime-bundle.mts'

const require = createRequire(new URL('../../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
export const yaml = require('js-yaml')

function writeArtifact(root, name, content = '') {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  chmodSync(path, 0o644)
}

export function buildNativeRuntimeFixture(root) {
  const files = {
    'hep-business-runtime': ['index'],
    'hep-business-control-client': ['index', 'core', 'contracts', 'dsh-adapter'],
    'hep-business-feedback': ['index', 'evidence', 'path'],
    'hep-business-feedback-client': ['index', 'client'],
  }
  for (const [name, modules] of Object.entries(files)) {
    const prefix = 'business/packages/' + name
    writeArtifact(root, prefix + '/package.json', JSON.stringify({ name }))
    for (const module of modules) writeArtifact(root, prefix + '/lib/' + module + '.js', 'export {}\n')
  }
  writeArtifact(root, 'business/runtime-layout.json', '{"schemaVersion":1,"layout":"independent-packages"}\n')
}

export function fixedLegacyRuntime(fixture) {
  const staged = mkdtempSync(join(fixture.root, 'old-runtime-'))
  const modules = { host: ['runtime'], control: ['contracts', 'core', 'dsh-adapter', 'runtime'], feedback: ['client', 'runtime'] }
  for (const [domain, names] of Object.entries(modules)) {
    writeArtifact(staged, `business/${domain}/package.json`, '{}')
    for (const name of names) writeArtifact(staged, `business/${domain}/dist/${name}.js`, 'export {}\n')
  }
  for (const file of ['business/package.json', 'business/mcp-manager.js', 'lib/mcp-manager.js']) writeArtifact(staged, file)
  symlinkSync('/opt/dsh-standalone/dependencies/node_modules', join(staged, 'node_modules'))
  const entries = collectEntries(staged)
  const digest = sha256Text(JSON.stringify(entries.map(entry => [entry.type, entry.path, entry.sha256 ?? entry.target, entry.mode ?? null])))
  const target = runtimeBundleRoot(fixture.config.assetRoot, digest)
  mkdirSync(dirname(target), { recursive: true })
  renameSync(staged, target)
  return { digest, root: target }
}

export function businessFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'business-startup-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  t.after(overrideProgramRoot(root))
  const pluginRoot = join(root, 'plugin'), assetRoot = join(root, 'data'), managed = join(root, 'managed')
  mkdirSync(join(pluginRoot, 'lib'), { recursive: true }); mkdirSync(join(assetRoot, 'config'), { recursive: true }); mkdirSync(managed)
  buildNativeRuntimeFixture(pluginRoot)
  writeFileSync(join(pluginRoot, 'lib/mcp-manager.js'), '')
  for (const name of ['package.json', 'mcp-manager.js']) writeFileSync(join(pluginRoot, 'business', name), name === 'package.json' ? '{}' : '')
  writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true }))
  const projection = mcpRuntimeCatalogPath(assetRoot)
  mkdirSync(dirname(projection), { recursive: true })
  writeFileSync(projection, JSON.stringify({ schemaVersion: 'runtime', publicationAuth: { bearerToken: 'fixture-token' },
    servers: [{ id: 'soc', enabled: true, url: 'http://host.docker.internal:53101/mcp', tools: { mode: 'all', names: [] } }], groups: [] }))
  const secret = join(root, 'business-secret'); writeFileSync(secret, 'a'.repeat(32))
  const file = join(root, 'launch.json'), config = { assetRoot, pluginRoot, sharedSecretFile: secret, coordinatorOrigin: 'http://host.docker.internal:53190' }
  writeFileSync(file, JSON.stringify(config))
  writeFileSync(join(managed, 'web-profile.package.json'), '{}')
  writeFileSync(join(managed, 'web-profile.seed.patch.yml'), yaml.dump([{ insert: [{ id: 'mcp-session-manager', name: 'file:///opt/dsh-managed/mcp-manager/index.mjs',
    config: { servers: [{ id: 'soc', url: 'http://host.docker.internal:53101/mcp' }], groups: [] } }] }]))
  const input = { name: 'business-test', agentId: 'soc', workspaceId: 'workspace-test', sourceDigest: 'sha256:' + 'f'.repeat(64), runtimeGeneration: 'generation-test',
    port: 53191, profileManifest: join(managed, 'web-profile.package.json'), basePath: '/assistant/',
    compose: yaml.dump({ services: { 'home-init': { network_mode: 'none' }, dsh: { image: 'standard-image', network_mode: 'host',
      command: ['--patch', 'managed.patch.yml', '--no-open', '--host', '127.0.0.1', '--port', '53191'], environment: [], volumes: [] } } }) }
  return { root, config, file, input, managed }
}
