import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { pluginArchiveName, verifyPluginReleaseMedia } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { retainPluginReleaseMedia, stageInstalledPluginReleaseMedia, stagePluginReleaseMedia, verifyPluginReleaseArchive } from '../plugin-release-media.mts'
import { zipCommand } from '../zip.mts'
import { temporaryDirectory } from '../../../../tests/support/testkit.mts'

const sha256 = content => createHash('sha256').update(content).digest('hex')
const json = value => JSON.stringify(value) + '\n'
const put = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content, { mode: 0o600 }) }

function fixture(t) {
  const root = temporaryDirectory(t, 'hep-plugin-release-media-')
  const snapshot = join(root, 'candidate/config.snapshot.json')
  const packages = [ ['platform', 'base'], ['platform', 'private'], ['business', 'task'] ].map(([domain, id]) => {
    const name = `@hep-${domain}/${id}`, archive = `归档内容 ${name}\n`, digest = sha256(archive)
    put(join(root, 'candidate/evidence', `${digest}.tgz`), archive)
    return { name, version: '1.0.0', sha256: digest, domain, commit: '1'.repeat(40), bytes: Buffer.byteLength(archive) }
  })
  const [base, management, business] = packages.map(item => item.name)
  const consumers = { platform: { roots: [base, management], packages: [base, management] }, management: { roots: [management], packages: [management] },
    'business:fixture': { roots: [business], packages: [base, business] } }
  const binding = { schemaVersion: 1, indexSha256: 'b'.repeat(64), packages, consumers, publicPlatformPackages: [base] }
  put(snapshot, json({ sourceMode: 'committed', pluginSourceRepositories: true, pluginPublications: binding }))
  return { root, snapshot, binding }
}

test('平台原件经安装保留并用于普通独立出包，独立介质限定目标', t => {
  const { root, snapshot, binding } = fixture(t)
  const platform = join(root, 'platform'), data = join(root, 'harness-engineering-platform-data'), program = join(root, 'harness-engineering-platform')
  const media = stagePluginReleaseMedia(platform, snapshot)
  const record = retainPluginReleaseMedia(platform, data, media)
  assert.equal(retainPluginReleaseMedia(platform, data, media), record)
  put(workspaceLocalPath(program, 'installation.json'), json({ pluginMedia: media }))
  const ordinary = join(root, 'ordinary'), candidate = join(root, 'independent')
  const result = stageInstalledPluginReleaseMedia(ordinary, program, data, 'fixture')
  assert.deepEqual(result, stagePluginReleaseMedia(candidate, snapshot, 'fixture'))
  assert.deepEqual(result.packages.map(item => item.name), ['@hep-platform/base', '@hep-business/task'])
  assert.deepEqual(result.consumers['business:fixture'].roots, ['@hep-business/task'])
  assert.deepEqual(result.publicPlatformPackages, ['@hep-platform/base'])
  assert.throws(() => verifyPluginReleaseMedia(join(ordinary, 'runtime'), { ...result, publicPlatformPackages: [] }, 'fixture'),
    /插件 @hep-platform\/base 超出 business:fixture 的介质范围/u)
  assert.equal(existsSync(join(ordinary, 'runtime', pluginArchiveName(binding.packages[1].sha256))), false)
  for (const item of result.packages) {
    const name = pluginArchiveName(item.sha256)
    assert.deepEqual(readFileSync(join(ordinary, 'runtime', name)), readFileSync(join(platform, 'install/offline', name)))
  }
  assert.equal(stageInstalledPluginReleaseMedia(ordinary, program, data, 'unselected'), undefined)
  assert.throws(() => stagePluginReleaseMedia(join(root, 'unselected'), snapshot, 'unselected'), /缺少独立智能体 unselected 的插件选装声明/)
  rmSync(join(data, record))
  assert.throws(() => stageInstalledPluginReleaseMedia(join(root, 'late'), program, data, 'fixture'), /保留的插件发布清单.*缺失/)
})

test('签发流式核对真实 ZIP，拒绝只列清单、替换字节和夹带未选择包', async t => {
  const { root, snapshot, binding } = fixture(t)
  const staging = join(root, 'agent'), archive = join(root, 'agent.zip')
  const media = stagePluginReleaseMedia(staging, snapshot, 'fixture')
  put(join(staging, 'manifest.json'), json({ pluginMedia: media, source: { agentId: 'fixture' } }))
  const pack = () => zipCommand(['create', staging, archive])
  await pack()
  assert.deepEqual(await verifyPluginReleaseArchive(archive, binding, 'fixture'), media)
  const path = join(staging, 'runtime', pluginArchiveName(media.packages[0].sha256)), original = readFileSync(path)
  rmSync(path)
  await pack()
  await assert.rejects(verifyPluginReleaseArchive(archive, binding, 'fixture'), /ZIP 缺少已测的插件发布原件/)
  const changed = Buffer.from(original)
  changed[0] ^= 1
  put(path, changed)
  assert.throws(() => verifyPluginReleaseMedia(join(staging, 'runtime'), media, 'fixture'), /插件归档实际摘要不符/)
  await pack()
  await assert.rejects(verifyPluginReleaseArchive(archive, binding, 'fixture'), /ZIP 内插件原件与已测摘要不符/)
  put(path, original)
  put(join(staging, 'runtime', pluginArchiveName(binding.packages[1].sha256)), '未选入业务包的制品')
  await pack()
  await assert.rejects(verifyPluginReleaseArchive(archive, binding, 'fixture'), /ZIP 携带了未选装或路径错误的插件/)
})
