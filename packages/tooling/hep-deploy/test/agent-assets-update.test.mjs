import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { closeSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { refreshAgentAssets } from '../agent/runtime/assets.mts'
import { readCurrentAgentPackage, refreshInstalledRuntime } from '../agent/runtime/update.mts'
import { fixture as packageFixture, write } from './agent-fixture.mjs'
import { packAgent } from '../agent/pack.mts'
import { agentCandidateDigest, inspectAgentSnapshot } from '../agent/snapshot.mts'
import { zipExtract } from '../fsutil.mts'
import { harnessDigest, standaloneManifestPaths } from '../agent/layout.mts'
import { authoredHarnessFiles } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { temporaryDirectory } from '../../../../tests/support/testkit.mts'
import { openConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'

test('原生 Harness 整体更新保留现场配置与会话，并拒绝新增文件冲突和外部目录', async t => {
  const f = packageFixture(t), packed = await packAgent(f.input), root = join(f.root, 'installed')
  mkdirSync(root)
  zipExtract(packed.archive, root)
  write(join(root, 'state/home/session'), 'keep session')
  write(join(root, 'state/home/standalone/config.json'), 'keep current connections')
  const deployment = readFileSync(join(root, 'config/deployment.env'))
  const update = () => refreshAgentAssets(root, f.program, inspectAgentSnapshot(f.input), 'amd64', packed.manifest.image.tag)
  write(join(f.candidate, 'dsh/workspace/AGENTS.md'), '# updated\n')
  write(join(root, 'harness/dsh/workspace/local.txt'), 'local addition')
  assert.throws(update, /现场修改或冲突/)
  rmSync(join(root, 'harness/dsh/workspace/local.txt'))
  const result = update()
  assert.equal(result.restartRequired, true)
  assert.match(readFileSync(join(result.backup, 'harness/dsh/workspace/AGENTS.md'), 'utf8'), /当前已保存/)
  assert.equal(readFileSync(join(root, 'harness/dsh/workspace/AGENTS.md'), 'utf8'), '# updated\n')
  assert.equal(JSON.parse(readFileSync(join(root, 'manifest.json'))).source.harnessSha256, harnessDigest(join(root, 'harness')))
  assert.equal(existsSync(join(root, 'SHA256SUMS')), false, '精简包安装保持原校验边界')
  refreshInstalledRuntime(root, f.program, readCurrentAgentPackage(root))
  const checksums = readFileSync(join(root, 'SHA256SUMS'))
  const installedManifest = readCurrentAgentPackage(root)
  write(join(f.candidate, 'dsh/workspace/AGENTS.md'), '# updated again\n')
  const lock = openConfigLock(join(root, 'state/package-update.lock'))
  try {
    assert.ok(tryConfigLock(lock))
    assert.throws(update, /独立包正在更新/)
    assert.throws(() => refreshInstalledRuntime(root, f.program, installedManifest), /独立包正在更新/)
    assert.deepEqual(readFileSync(join(root, 'SHA256SUMS')), checksums)
  } finally { closeSync(lock) }
  const refreshed = update()
  assert.equal(readFileSync(join(root, 'harness/dsh/workspace/AGENTS.md'), 'utf8'), '# updated again\n')
  assert.doesNotThrow(() => execFileSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: root, stdio: 'pipe' }))
  assert.deepEqual(readFileSync(join(refreshed.backup, 'SHA256SUMS')), checksums)
  assert.deepEqual(readCurrentAgentPackage(refreshed.backup), installedManifest)
  assert.deepEqual(readFileSync(join(root, 'config/deployment.env')), deployment)
  assert.equal(readFileSync(join(root, 'state/home/session'), 'utf8'), 'keep session')
  assert.equal(readFileSync(join(root, 'state/home/standalone/config.json'), 'utf8'), 'keep current connections')
  assert.equal(update().changed, 0)
  write(join(root, 'config/deployment.env'), deployment + '\nAGENT_HARNESS_ROOT="/external/harness"\n')
  assert.throws(update, /外部 Harness/)
})

test('原生 dsh-home 更新只替换随包资产，保留现场会话和已有任务文件', t => {
  const work = temporaryDirectory(t, 'hep-native-harness-update-')
  const root = join(work, 'installed'), candidate = join(work, 'candidate')
  const harness = join(root, 'harness'), home = join(harness, 'dsh-home')
  const source = { profile: 'web', harness_schema_version: '3.0', preset: 'main.yaml' }
  const assets = new Map([
    ['harness.yaml', "schema_version: '3.0'\n"],
    ['dsh-home/AGENTS.md', '原有资产\n'],
    ['dsh-home/profiles/web/voice-model.data', Buffer.alloc(2 * 1024 * 1024 + 1, 7)],
  ])
  for (const [path, value] of assets) {
    write(join(harness, path), value, 0o644)
    write(join(candidate, path), value, 0o644)
  }
  const files = authoredHarnessFiles(harness)
  const manifest = { schemaVersion: 3, kind: 'standalone-agent',
    package: { name: 'test-agent', arch: 'amd64' }, image: { tag: 'test-runtime' },
    source: { agentId: 'test-agent', experimentId: 'fixed', candidateSha256: agentCandidateDigest(candidate),
      harnessSha256: harnessDigest(harness), profile: 'web', paths: standaloneManifestPaths(source), files }, files: [] }
  write(join(root, 'manifest.json'), JSON.stringify(manifest))
  write(join(root, 'config/deployment.env'), 'AGENT_HARNESS_ROOT=harness\n')
  write(join(root, 'project-workspace', 'work.md'), '任务文件\n')
  write(join(home, 'sessions', 'session.json'), '原生会话\n')
  write(join(candidate, 'dsh-home/AGENTS.md'), '更新资产\n')
  const newPath = 'dsh-home/profiles/web/local/patch.yml'
  write(join(candidate, newPath), '[]\n', 0o644)
  const snapshot = { agentId: 'test-agent', experimentId: 'fixed', candidate, source,
    candidateSha256: agentCandidateDigest(candidate), files: authoredHarnessFiles(candidate), omitted: [],
    dependencies: [], git: { commit: 'a'.repeat(40), dirty: false } }
  const update = () => refreshAgentAssets(root, work, snapshot, 'amd64', 'test-runtime')
  write(join(harness, newPath), '现场配置\n')
  assert.throws(update, /现场修改或冲突/)
  assert.equal(readFileSync(join(harness, newPath), 'utf8'), '现场配置\n')
  rmSync(join(harness, newPath))
  const result = update()
  assert.equal(readFileSync(join(result.backup, 'harness/dsh-home/AGENTS.md'), 'utf8'), '原有资产\n')
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '更新资产\n')
  assert.equal(readFileSync(join(home, 'sessions/session.json'), 'utf8'), '原生会话\n')
  assert.equal(readFileSync(join(root, 'project-workspace/work.md'), 'utf8'), '任务文件\n')
  const oldTest = 'dsh-home/profiles/web/harness-bundle/plugins/example/test/old.mjs'
  write(join(harness, oldTest), '原包中的研发文件\n')
  const previous = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  previous.source.files.push(authoredHarnessFiles(harness).find(file => file.sourcePath === oldTest))
  previous.source.harnessSha256 = harnessDigest(harness, previous.source.files)
  write(join(root, 'manifest.json'), JSON.stringify(previous))
  assert.equal(update().changed, 1)
  assert.equal(existsSync(join(harness, oldTest)), false)
  assert.equal(readFileSync(join(home, 'sessions/session.json'), 'utf8'), '原生会话\n')
  assert.equal(update().changed, 0)
})
