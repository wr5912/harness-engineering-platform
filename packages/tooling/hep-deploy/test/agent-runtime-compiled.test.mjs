import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { authoredHarnessFiles, harnessDigest } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'
import { collectEntries, verifyEntries } from '../manifest.mts'
import { expectedImage } from '../image.mts'

const programRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const { build } = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('esbuild')
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
const image = { tag: 'fixture/runtime', id: 'sha256:' + 'a'.repeat(64), fingerprint: expectedImage(programRoot, arch).fingerprint }

function withAlteredRunner(t, staging, alter, check) {
  const write = fs.writeFileSync
  const patch = t.mock.method(fs, 'writeFileSync', (path, ...args) => {
    if (typeof path === 'string' && path.startsWith(join(staging, 'state/.tmp/work/operation-agent-runtime-')) && path.endsWith('/dsh-dev')) {
      const runner = join(dirname(path), 'runtime/dsh-dev.mjs')
      write(runner, alter(readFileSync(runner, 'utf8')))
    }
    return write(path, ...args)
  })
  syncBuiltinESMExports()
  try { check() }
  finally { patch.mock.restore(); syncBuiltinESMExports() }
}

test('复制到其他目录的 compiled worker 仍从显式程序根装载运行器，刷新保留现场状态', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-runtime-compiled-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  symlinkSync(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(root, 'node_modules'), 'dir')
  const outfile = join(root, 'relocated/plugin/lib/agent-deployment-worker.mjs')
  await build({ entryPoints: [join(programRoot, 'packages/tooling/hep-deploy/agent/runtime/index.mts')], outfile, platform: 'node', format: 'esm', bundle: true, packages: 'external' })
  const { writeRuntimeBundle, refreshAgentPreview } = await import(pathToFileURL(outfile).href)
  const staging = join(root, 'bundle')
  const preview = { agentId: 'demo', experimentId: 'business:demo', candidateSha256: 'f'.repeat(64), arch }
  await writeRuntimeBundle(staging, { ...preview, programRoot, imageTag: image.tag, imageId: image.id,
    imageFingerprint: image.fingerprint, presetId: 'demo', profilePatch: 'demo.patch.yml' })
  const help = spawnSync(join(staging, 'dsh-dev'), ['help'], { encoding: 'utf8' })
  assert.ifError(help.error)
  assert.equal(help.status, 0, help.stderr)
  assert.doesNotMatch(help.stderr, /须指定命令暂存的工作区、所属仓和进程/)
  const deployment = readFileSync(join(staging, 'config/deployment.env'))
  mkdirSync(join(staging, 'harness/dsh-home/sessions'), { recursive: true })
  mkdirSync(join(staging, 'project-workspace'), { recursive: true })
  writeFileSync(join(staging, 'harness/harness.yaml'), "schema_version: '3.0'\n")
  writeFileSync(join(staging, 'harness/dsh-home/sessions/session'), '原始会话')
  writeFileSync(join(staging, 'manifest.json'), JSON.stringify({
    kind: 'standalone-agent', schemaVersion: 3, source: { ...preview, profile: 'web', paths: { home: 'harness/dsh-home' },
      harnessSha256: harnessDigest(join(staging, 'harness')), files: authoredHarnessFiles(join(staging, 'harness')) },
    package: { arch }, image, files: collectEntries(staging, ['state', 'harness']),
  }))
  const priorRunner = join(staging, 'runtime/dsh-dev.mjs')
  const loader = join(staging, 'runtime/runtime-environment.mts')
  execFileSync(process.execPath, ['--check', loader])
  writeFileSync(loader, "console.log('更新前的环境加载脚本')\n")
  writeFileSync(priorRunner, "console.log('更新前的运行器')\n")
  const before = readFileSync(join(staging, 'manifest.json'))
  const refresh = () => refreshAgentPreview(staging, programRoot, preview)
  withAlteredRunner(t, staging, () => "console.log(process.argv[2] === '--standalone-runtime-update-protocol' ? '1' : '[]')\n",
    () => assert.throws(refresh, /运行入口未通过当前更新恢复验证/))
  const source = readDshSourceLock(programRoot)
  withAlteredRunner(t, staging, content => content.replaceAll(source.commit, 'f'.repeat(40)),
    () => assert.throws(refresh, /待安装运行器中的 DSH 来源锁已变化/))
  assert.equal(existsSync(join(staging, 'state/runtime-updates')), false)
  assert.deepEqual(readFileSync(join(staging, 'manifest.json')), before)
  assert.equal(readFileSync(priorRunner, 'utf8'), "console.log('更新前的运行器')\n")
  const refreshed = refresh()
  execFileSync(process.execPath, ['--check', loader])
  assert.equal(execFileSync(process.execPath, [join(refreshed.backup, 'runtime/runtime-environment.mts')], { encoding: 'utf8' }).trim(), '更新前的环境加载脚本')
  assert.equal(existsSync(join(staging, 'standalone_agent_launcher')), false)
  assert.equal(execFileSync(process.execPath, [join(refreshed.backup, 'runtime/dsh-dev.mjs')], { encoding: 'utf8' }).trim(), '更新前的运行器')
  assert.equal(readFileSync(join(staging, 'harness/dsh-home/sessions/session'), 'utf8'), '原始会话')
  assert.deepEqual(readFileSync(join(staging, 'config/deployment.env')), deployment)
  execFileSync(join(staging, 'dsh-dev'), ['help'])
  const manifest = JSON.parse(readFileSync(join(staging, 'manifest.json')))
  const backups = collectEntries(refreshed.backup).map(file => relative(staging, join(refreshed.backup, file.path)))
  assert.deepEqual(verifyEntries(staging, manifest.files, [
    'manifest.json', 'SHA256SUMS', 'harness/dsh-home/sessions/session', 'state/package-update.lock', 'state/instance.lock', ...backups,
  ]), [])
})
