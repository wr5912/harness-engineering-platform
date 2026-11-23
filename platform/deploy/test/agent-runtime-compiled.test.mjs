import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, renameSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { collectEntries, sha256File, verifyEntries } from '../manifest.mts'
import { execFileSync } from 'node:child_process'
const programRoot = fileURLToPath(new URL('../../../', import.meta.url))
const { build } = createRequire(join(programRoot, 'platform/plugin/package.json'))('esbuild')
const imageId = `sha256:${'a'.repeat(64)}`, imageFingerprint = `sha256:${'b'.repeat(64)}`

test('复制到其他目录的 compiled worker 仍从显式程序根装载运行器脚本', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-runtime-compiled-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  symlinkSync(join(programRoot, 'platform/plugin/node_modules'), join(root, 'node_modules'), 'dir')
  const outfile = join(root, 'relocated/plugin/lib/agent-deployment-worker.mjs')
  await build({ entryPoints: [join(programRoot, 'platform/deploy/agent/runtime/index.mts')], outfile, platform: 'node', format: 'esm', bundle: true, packages: 'external' })
  const { writeLegacyRuntimeBundle, refreshAgentPreview } = await import(pathToFileURL(outfile).href)
  const staging = join(root, 'bundle')
  mkdirSync(join(staging, 'assets/managed'), { recursive: true })
  const companion = join(staging, 'assets/managed/probe.mjs')
  writeFileSync(companion, 'export const name="source-companion";\n')
  const companionDigest = sha256File(companion)
  const options = { programRoot, imageTag: 'fixture/runtime:amd64', imageId, imageFingerprint, arch: 'amd64', agentId: 'demo', experimentId: 'EXP-demo-001', presetId: 'demo', profilePatch: 'demo.patch.yml' }
  await writeLegacyRuntimeBundle(staging, options)
  for (const name of ['install.sh', 'standalone_agent_launcher', 'README.md']) assert.deepEqual(readFileSync(join(staging, name)), readFileSync(join(programRoot, 'platform/deploy/agent/runtime', name)))
  assert.equal(JSON.parse(readFileSync(join(staging, 'runtime/compose.yaml'))).services.dsh.image, imageId)
  const mounts = JSON.parse(readFileSync(join(staging, 'runtime/compose.yaml'))).services.dsh.volumes
  assert.ok(mounts.some(mount => mount.source === './state/home/profiles/node_modules' && mount.target === '/opt/node_modules' && mount.read_only))
  const bootstrap = join(staging, 'runtime/standalone-bootstrap.js')
  execFileSync(process.execPath, ['--check', bootstrap])
  assert.equal(sha256File(bootstrap), sha256File(join(programRoot, 'platform/plugin/lib/standalone-bootstrap.js')))
  mkdirSync(join(staging, 'config-seed'))
  mkdirSync(join(staging, 'state/home'), { recursive: true })
  writeFileSync(join(staging, 'state/home/retained'), 'session-and-config')
  writeFileSync(join(staging, 'config-seed/standalone.json'), JSON.stringify(options))
  for (const path of ['runtime/lfx', 'runtime/extensions', 'mcp/compositions']) {
    mkdirSync(join(staging, path), { recursive: true })
    writeFileSync(join(staging, path, 'legacy.json'), '{}')
  }
  const preview = { agentId: options.agentId, experimentId: options.experimentId, candidateSha256: 'f'.repeat(64), arch: options.arch }
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify({ kind: 'standalone-agent', source: preview, package: { arch: options.arch }, image: { tag: options.imageTag, id: imageId, fingerprint: imageFingerprint }, files: collectEntries(staging, ['state']) }))
  const compose = JSON.parse(readFileSync(join(staging, 'runtime/compose.yaml')))
  delete compose.services.dsh.environment.HOME
  writeFileSync(join(staging, 'runtime/compose.yaml'), JSON.stringify(compose))
  await refreshAgentPreview(staging, programRoot, { ...preview, candidateSha256: 'a'.repeat(64) })
  await refreshAgentPreview(staging, programRoot, preview)
  for (const path of ['runtime/lfx', 'runtime/extensions', 'mcp/compositions']) assert.equal(existsSync(join(staging, path)), false)
  assert.equal(readFileSync(join(staging, 'state/home/retained'), 'utf8'), 'session-and-config')
  assert.equal(sha256File(companion), companionDigest)
  const manifest = JSON.parse(readFileSync(join(staging, 'manifest.json'), 'utf8'))
  assert.equal(JSON.parse(readFileSync(join(staging, 'runtime/compose.yaml'))).services.dsh.environment.HOME, '/var/lib/dsh')
  assert.deepEqual(verifyEntries(staging, manifest.files, ['manifest.json', 'SHA256SUMS', 'state/home/retained']), [])
  assert.equal(manifest.files.some(file => file.path.startsWith('state/')), false)
  execFileSync('sha256sum', ['-c', 'SHA256SUMS', '--quiet'], { cwd: staging })
  manifest.source.profile = 'sdk'
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest))
  await refreshAgentPreview(staging, programRoot, preview)
  await assert.rejects(writeLegacyRuntimeBundle(join(root, 'missing-root'), { ...options, programRoot: undefined }), /明确的平台程序根/)
})


test('旧原生预览刷新后只保留统一启动入口，清单与校验和可用且不改现场配置', async t => {
  const { writeRuntimeBundle, refreshAgentPreview } = await import('../agent/runtime/index.mts')
  const root = mkdtempSync(join(tmpdir(), 'agent-preview-launcher-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const preview = { agentId: 'demo', experimentId: 'business:demo', candidateSha256: 'f'.repeat(64), arch: 'arm64' }
  const image = { tag: 'fixture:arm64', id: imageId, fingerprint: imageFingerprint }
  await writeRuntimeBundle(root, { ...preview, programRoot, imageTag: image.tag, imageId, imageFingerprint, presetId: 'demo', profilePatch: 'demo.patch.yml' })
  await writeRuntimeBundle(root, { ...preview, programRoot, imageTag: image.tag, presetId: 'demo', profilePatch: 'demo.patch.yml' })
  renameSync(join(root, 'standalone_agent_launcher'), join(root, 'agent'))
  mkdirSync(join(root, 'state/home'), { recursive: true })
  writeFileSync(join(root, 'state/home/retained'), 'session-and-config')
  const deployment = readFileSync(join(root, 'config/deployment.env'))
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ kind: 'standalone-agent', schemaVersion: 2, source: preview, package: { arch: preview.arch }, image, files: collectEntries(root, ['state']) }))
  await refreshAgentPreview(root, programRoot, preview)
  assert.equal(existsSync(join(root, 'agent')), false)
  assert.equal(existsSync(join(root, 'standalone_agent_launcher')), true)
  assert.deepEqual(readFileSync(join(root, 'config/deployment.env')), deployment)
  assert.equal(readFileSync(join(root, 'state/home/retained'), 'utf8'), 'session-and-config')
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json')))
  assert.deepEqual(verifyEntries(root, manifest.files, ['manifest.json', 'SHA256SUMS', 'state/home/retained']), [])
  execFileSync('sha256sum', ['-c', 'SHA256SUMS', '--quiet'], { cwd: root })
})
