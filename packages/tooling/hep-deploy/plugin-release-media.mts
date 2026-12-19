import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { isPluginReleaseArchive, pluginArchiveName, validatePluginReleaseMedia, verifyPluginObject, verifyPluginReleaseMedia,
  type PluginReleaseMedia, type PluginReleasePackage } from '../../host/hep-context/contracts/plugin-release-media.ts'
import { ensurePublicationParent, publishStagedFile, withPublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { bundlePaths } from './bundle-layout.mts'
import { offlineManifestByteLimit, sha256Text } from './manifest.mts'

export const pluginMediaDirectory = (agentId?: string) => agentId === undefined ? bundlePaths.offline : 'runtime'
const artifactDirectory = '.hep/state/artifacts'

function packageIdentity({ name, version, sha256, bytes, domain, commit }: PluginReleasePackage): PluginReleasePackage {
  return { name, version, sha256, bytes, domain, commit }
}

export function selectPluginReleaseMedia(binding: PluginReleaseMedia, agentId?: string): PluginReleaseMedia {
  validatePluginReleaseMedia(binding)
  const { schemaVersion, indexSha256, packages, consumers, publicPlatformPackages } = binding
  if (agentId === undefined) return { schemaVersion, indexSha256, packages: packages.map(packageIdentity), consumers,
    ...(publicPlatformPackages && { publicPlatformPackages }) }
  const target = `business:${agentId}`
  const selection = consumers[target]
  assert.ok(selection, `工作区锁缺少独立智能体 ${agentId} 的插件选装声明`)
  const names = new Set(selection.packages)
  const media = { schemaVersion, indexSha256, packages: packages.filter(item => names.has(item.name)).map(packageIdentity),
    consumers: { [target]: selection }, ...(publicPlatformPackages && { publicPlatformPackages: publicPlatformPackages.filter(name => names.has(name)) }) }
  validatePluginReleaseMedia(media, agentId)
  return media
}

function readPublicationSnapshot(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  assert.ok(info?.isFile() && info.size < offlineManifestByteLimit && realpathSync(path) === path, '插件发布快照须为实体文件')
  const snapshot = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(snapshot?.sourceMode === 'committed' && snapshot.pluginSourceRepositories === true && snapshot.pluginPublications,
    '插件介质需要固定七仓发布快照')
  return snapshot.pluginPublications as PluginReleaseMedia
}

/** 原归档随实际安装包交付，阶段证据目录仍保留完整审批和测试原件。 */
export function stagePluginReleaseMedia(staging: string, snapshotPath: string | undefined, agentId?: string) {
  if (snapshotPath === undefined) return undefined
  const snapshot = resolve(snapshotPath)
  const media = selectPluginReleaseMedia(readPublicationSnapshot(snapshot), agentId)
  const originals = join(dirname(snapshot), 'evidence')
  return stageMedia(staging, media, item => join(originals, `${item.sha256}.tgz`), agentId)
}

function stageMedia(staging: string, media: PluginReleaseMedia, archive: (item: PluginReleasePackage) => string, agentId?: string) {
  const output = join(staging, pluginMediaDirectory(agentId))
  mkdirSync(output, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync(output), output, '插件介质暂存目录须为实体目录')
  for (const item of media.packages) {
    const input = archive(item)
    verifyPluginObject(input, item)
    copyFileSync(input, join(output, pluginArchiveName(item.sha256)), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  }
  verifyPluginReleaseMedia(output, media, agentId)
  return media
}

const recordBody = (media: PluginReleaseMedia) => JSON.stringify(media) + '\n'
const recordName = (body: string) => `plugin-release-${sha256Text(body)}.json`

function verifyInstalledReceipt(target: string, body: string) {
  const info = lstatSync(target, { throwIfNoEntry: false })
  assert.ok(info?.isFile() && realpathSync(target) === target && info.size === Buffer.byteLength(body) && readFileSync(target, 'utf8') === body,
    '保留的插件发布清单与安装件不同或缺失')
}

/** 普通导出沿用当前已安装批次的显式消费声明和原归档。 */
export function stageInstalledPluginReleaseMedia(staging: string, program: string, data: string, agentId: string) {
  const installation = workspaceLocalPath(program, 'installation.json')
  const info = lstatSync(installation, { throwIfNoEntry: false })
  if (!info) return undefined
  assert.ok(info.isFile() && realpathSync(installation) === installation && info.size < offlineManifestByteLimit, '平台安装清单须为实体文件')
  const { pluginMedia } = JSON.parse(readFileSync(installation, 'utf8')) as { pluginMedia?: PluginReleaseMedia }
  if (pluginMedia === undefined) return undefined
  validatePluginReleaseMedia(pluginMedia)
  if (!Object.hasOwn(pluginMedia.consumers, `business:${agentId}`)) return undefined
  const directory = join(data, artifactDirectory), body = recordBody(pluginMedia)
  verifyInstalledReceipt(join(directory, recordName(body)), body)
  return stageMedia(staging, selectPluginReleaseMedia(pluginMedia, agentId), item => join(directory, pluginArchiveName(item.sha256)), agentId)
}

/** 与工作区其他制品一样按摘要保存，旧目标可继续引用原有对象。 */
export function retainPluginReleaseMedia(bundle: string, data: string, media: PluginReleaseMedia | undefined) {
  if (!media) return undefined
  const source = join(bundle, bundlePaths.offline), destination = join(data, artifactDirectory)
  verifyPluginReleaseMedia(source, media)
  const body = recordBody(media), record = recordName(body)
  const target = join(destination, record)
  ensurePublicationParent(target, data)
  return withPublicationScratch(data, scratch => {
    for (const item of media.packages) {
      const name = pluginArchiveName(item.sha256), target = join(destination, name)
      if (!lstatSync(target, { throwIfNoEntry: false })) {
        publishStagedFile(scratch, target, pending => {
          copyFileSync(join(source, name), pending, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
          verifyPluginObject(realpathSync(pending), item)
        }, linkIfMissing)
      }
      verifyPluginObject(target, item)
    }
    if (!lstatSync(target, { throwIfNoEntry: false })) {
      publishStagedFile(scratch, target, pending => writeFileSync(pending, body, { flag: 'wx', mode: 0o600 }), linkIfMissing)
    }
    verifyInstalledReceipt(target, body)
    return `${artifactDirectory}/${record}`
  })
}

function linkIfMissing(staged: string, target: string) {
  try { linkSync(staged, target) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
}

export async function verifyPluginReleaseArchive(archive: string, binding: PluginReleaseMedia, agentId?: string) {
  const media = selectPluginReleaseMedia(binding, agentId)
  const manifestPath = agentId === undefined ? bundlePaths.manifest : 'manifest.json'
  const base = pluginMediaDirectory(agentId)
  const packages = new Map(media.packages.map(item => [`${base}/${pluginArchiveName(item.sha256)}`, item]))
  const { readSelectedZipFiles } = await import('./zip.mts')
  const select = (name: string) => {
    if (name === manifestPath) return offlineManifestByteLimit
    const item = packages.get(name)
    if (item) return item.bytes
    assert.ok(!isPluginReleaseArchive(posix.basename(name)), `ZIP 携带了未选装或路径错误的插件：${name}`)
  }
  const seen = await readSelectedZipFiles(archive, select, async (name, stream, bytes) => {
    if (name === manifestPath) {
      const chunks: Buffer[] = []
      for await (const chunk of stream) chunks.push(chunk)
      const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      assert.deepEqual(manifest.pluginMedia, media, 'ZIP 安装清单的插件消费范围或制品与候选不符')
      if (agentId !== undefined) assert.equal(manifest.source?.agentId, agentId, '独立 ZIP 的插件消费方不符')
      return
    }
    const item = packages.get(name)!
    const hash = createHash('sha256')
    for await (const chunk of stream) hash.update(chunk)
    assert.ok(bytes === item.bytes && hash.digest('hex') === item.sha256, `ZIP 内插件原件与已测摘要不符：${item.name}`)
  })
  assert.deepEqual(seen, new Set([manifestPath, ...packages.keys()]), 'ZIP 缺少已测的插件发布原件或安装清单')
  return media
}
