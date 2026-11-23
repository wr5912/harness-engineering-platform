import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { readCompositions } from '../plugin/src/mcp/compositions.ts'
import { lfxDigest, validateLfxFlow } from '../plugin/src/mcp/lfx-assets.ts'
import { dataPath } from '../plugin/src/tasks/files.ts'
import { bundlePaths } from './bundle-layout.mts'
import { sha256File, verifyEntries, type FileEntry, type FrozenCompositionAsset, type Manifest } from './manifest.mts'

const artifactRoot = `${bundlePaths.offline}/lfx-artifacts`
const catalogPath = 'mcp/compositions.json'
const maxTrackedBytes = 1024 * 1024
const digest = /^[a-f0-9]{64}$/
const assetPath = (asset: Pick<FrozenCompositionAsset, 'id' | 'flowDigest'>) =>
  `mcp/compositions/${asset.id}/versions/${asset.flowDigest}/bundle.json`
const objectPath = (asset: FrozenCompositionAsset) => `${artifactRoot}/${asset.sha256}.json`

function identity(asset: FrozenCompositionAsset): void {
  if (!asset || typeof asset !== 'object' || !/^[a-z0-9-]{1,80}$/.test(asset.id)
    || !digest.test(asset.publishedVersionId) || !digest.test(asset.flowDigest) || !digest.test(asset.sha256)
    || !Number.isSafeInteger(asset.bytes) || asset.bytes <= maxTrackedBytes) {
    throw new Error('冻结组合制品的发布身份或摘要无效')
  }
}

function validateBundle(file: string, asset: FrozenCompositionAsset): void {
  if (lstatSync(file).size !== asset.bytes) throw new Error(`冻结组合制品大小不符：${asset.id}`)
  const bundle = JSON.parse(readFileSync(file, 'utf8'))
  if (lfxDigest(bundle) !== asset.flowDigest) throw new Error(`冻结组合制品语义摘要不符：${asset.id}`)
  validateLfxFlow(bundle.flow)
}

/** 仅移动已冻结的打包副本，保持数据 Git 来源与工作树不变。 */
export function publishFrozenCompositions(staging: string): FrozenCompositionAsset[] {
  const data = join(staging, bundlePaths.data)
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  const assets: FrozenCompositionAsset[] = []
  for (const entry of catalog.compositions) {
    const flowDigest = entry.published?.flowDigest
    const publishedVersionId = entry.publishedVersionId
    if (!flowDigest || !publishedVersionId) continue
    const id = entry.id
    const from = dataPath(data, assetPath({ id, flowDigest }))
    const info = lstatSync(from, { throwIfNoEntry: false })
    if (!info?.isFile()) throw new Error(`已发布的冻结组合制品缺失或类型不符：${id}`)
    if (info.size <= maxTrackedBytes) continue
    const asset = { id, publishedVersionId, flowDigest, sha256: sha256File(from), bytes: info.size }
    validateBundle(from, asset)
    const to = dataPath(staging, objectPath(asset))
    mkdirSync(dirname(to), { recursive: true })
    const previous = lstatSync(to, { throwIfNoEntry: false })
    if (previous) {
      if (!previous.isFile() || (previous.mode & 0o777) !== (info.mode & 0o777) || sha256File(to) !== asset.sha256) {
        throw new Error(`冻结组合制品存放路径冲突：${id}`)
      }
      unlinkSync(from)
    } else renameSync(from, to)
    assets.push(asset)
  }
  return assets
}

type VerifiedAsset = { asset: FrozenCompositionAsset; source: string; mode: number }

export function inspectFrozenCompositions(bundleRoot: string, manifest: Manifest): VerifiedAsset[] {
  const locked = manifest.frozenCompositions
  if (locked === undefined) {
    if (lstatSync(dataPath(bundleRoot, artifactRoot), { throwIfNoEntry: false }) || manifest.files.some(entry => entry.path.startsWith(artifactRoot + '/'))) {
      throw new Error('安装包有未登记的冻结组合制品')
    }
    return []
  }
  if (!Array.isArray(locked) || !locked.length || !manifest.data) throw new Error('冻结组合制品清单无效')
  const data = join(bundleRoot, bundlePaths.data)
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  const entries = new Map(manifest.files.map(entry => [entry.path, entry]))
  const objects = new Map<string, FileEntry>()
  const seen = new Set<string>()
  const assets = locked.map(asset => {
    identity(asset)
    const published = catalog.compositions.find(entry => entry.id === asset.id)
    const target = assetPath(asset), object = objectPath(asset)
    if (seen.has(asset.id) || published?.publishedVersionId !== asset.publishedVersionId || published.published?.flowDigest !== asset.flowDigest) {
      throw new Error(`冻结组合制品与当前发布版本不符：${asset.id}`)
    }
    if (entries.has(`${bundlePaths.data}/${target}`) || lstatSync(dataPath(data, target), { throwIfNoEntry: false })) {
      throw new Error(`冻结组合制品的快照目标已有文件：${asset.id}`)
    }
    const expected = entries.get(object)
    if (expected?.type !== 'file' || expected.sha256 !== asset.sha256 || expected.mode === undefined) {
      throw new Error(`冻结组合制品缺少对应的文件清单：${asset.id}`)
    }
    const source = dataPath(bundleRoot, object)
    seen.add(asset.id)
    objects.set(object, { ...expected, path: basename(object) })
    return { asset, source, mode: expected.mode }
  })
  const store = dataPath(bundleRoot, artifactRoot)
  if (!lstatSync(store, { throwIfNoEntry: false })?.isDirectory()) throw new Error('安装包缺少冻结组合制品目录')
  const problems = verifyEntries(store, [...objects.values()])
  if (problems.length) throw new Error(`冻结组合制品校验失败：${problems.join('、')}`)
  for (const { asset, source } of assets) validateBundle(source, asset)
  return assets
}

export function restoreFrozenCompositions(dataRoot: string, assets: VerifiedAsset[]): void {
  for (const { asset, source, mode } of assets) {
    const target = dataPath(dataRoot, assetPath(asset))
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target, constants.COPYFILE_EXCL)
    chmodSync(target, mode)
    if (sha256File(target) !== asset.sha256) throw new Error(`安装期间冻结组合制品摘要变化：${asset.id}`)
  }
}
