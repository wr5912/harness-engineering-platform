import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { ensureDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { validatePluginReleaseMedia, verifyPluginReleaseMedia, type PluginReleaseMedia } from '../../../../host/hep-context/contracts/plugin-release-media.ts'
import { assertCandidatePath } from '../../../../host/hep-assets/contracts/candidate-path.ts'
import { harnessDigest } from '../../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { allocateCommandScratch } from '../../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { managedProfileBundles } from '../profile-bundles.mts'
import { installPublishedProfilePackages, profileModuleNames, publishedPackageSnapshot } from '../published-profile-packages.mts'
import sourceLock from '../source.lock.json' with { type: 'json' }
import { nativeStandaloneProfile, type NativeStandalonePaths } from './source.mts'
import type { PluginObservation } from './plugin-observation.mts'

const digest = /^[a-f0-9]{64}$/u
const json = (value: unknown) => JSON.stringify(value) + '\n'
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const profileRoot = 'state/plugin-profiles'

export function installedPluginProfilePath(root: string, generation: string) {
  assert.match(generation, digest, '独立插件 Profile 的代次格式无效')
  return join(root, profileRoot, generation)
}

type Target = { root: string; name: string; harness: string; profile: 'web' | 'sdk'; image: string;
  nativeHome?: NativeStandalonePaths; pluginHarnessSha256?: string }
type ReleaseManifest = { schemaVersion?: number; kind?: string;
  source?: { agentId?: string; profile?: string; harnessSha256?: string; files?: { sourcePath: string }[] };
  image?: { id?: string }; pluginMedia?: PluginReleaseMedia }
export type StandalonePluginSource = { archives: string; media: PluginReleaseMedia }

/** 选装其他发布批次时，独立包内的运行器与 Harness 必须属于同一发布目标。 */
export function selectStandalonePluginSource(target: Target, installed: ReleaseManifest | undefined,
  current: { pluginProfile?: string; pluginSelectionCleared?: boolean } | undefined, release?: string): StandalonePluginSource | undefined {
  if (release) {
    const root = realpathSync(resolve(release))
    const manifest: ReleaseManifest = JSON.parse(readFileSync(assertCandidatePath(root, 'manifest.json'), 'utf8'))
    assert.ok(manifest.schemaVersion === 3 && manifest.kind === 'standalone-agent' && manifest.source?.agentId === target.name
      && manifest.source?.profile === target.profile && manifest.image?.id === target.image
      && installed?.source?.harnessSha256 && manifest.source?.harnessSha256 === installed.source.harnessSha256,
    '发布介质须对应同一 Agent、Profile、Harness 摘要和标准 Runtime 镜像')
    const authored = installed.source.files
    assert.ok(Array.isArray(authored) && authored.length, '发布插件切换需要独立包登记的 Harness 文件清单')
    assert.equal(harnessDigest(target.harness, authored), manifest.source.harnessSha256, '现场 Harness 与发布介质的资产摘要不一致')
    assert.ok(manifest.pluginMedia, '独立发布介质缺少适用的插件选择清单')
    const archives = join(root, 'runtime')
    verifyPluginReleaseMedia(archives, manifest.pluginMedia, target.name)
    if (current?.pluginProfile) assertPublishedVersionBytes(target.root, current.pluginProfile, manifest.pluginMedia)
    return { archives, media: manifest.pluginMedia }
  }
  if (current?.pluginProfile) {
    const { directory, identity } = readGenerationIdentity(target.root, current.pluginProfile)
    return { archives: assertCandidatePath(directory, 'archives', true), media: mediaForIdentity(identity) }
  }
  if (!current?.pluginSelectionCleared && installed?.pluginMedia) return { archives: join(target.root, 'runtime'), media: installed.pluginMedia }
}

function assertPublishedVersionBytes(root: string, current: string, desired: PluginReleaseMedia) {
  const { identity } = readGenerationIdentity(root, current)
  const previous = new Map(identity.pins.map(item => [item.name, item]))
  for (const item of desired.packages) {
    const prior = previous.get(item.name)
    if (prior?.version === item.version) assert.equal(item.sha256, prior.sha256, `同名同版本插件的发布摘要变化：${item.name}@${item.version}`)
  }
}

export function planStandalonePluginProfile(target: Target, media: PluginReleaseMedia | undefined) {
  if (!media) return undefined
  validatePluginReleaseMedia(media, target.name)
  if (!media.packages.length) return undefined
  assert.equal(target.nativeHome?.home, 'dsh-home', '适用发布插件的独立 Profile 须使用 v4.4 DSH HOME')
  assert.match(target.image, /^sha256:[a-f0-9]{64}$/u, '发布插件须使用完整的标准 Runtime Image ID')
  const { manifest, name } = nativeStandaloneProfile(target.harness, target.nativeHome!)
  const original = manifest.dsh.profile.bundles as string[]
  const selection = media.consumers[`business:${target.name}`]
  const names = new Set(selection.packages)
  assert.ok(!original.some(item => names.has(item)) && !Object.keys(manifest.dependencies ?? {}).some(item => names.has(item)),
    '发布插件与当前 Harness Profile 的原有包重名')
  const links = Object.fromEntries([[name, 'harness-bundle'], ...managedProfileBundles(manifest).map(item => [item, `harness-bundle/plugins/${item}`])]
    .map(([item, path]) => [item, relative(join('profile', 'node_modules', dirname(item)), join('profile', path))]))
  const packages = new Map(media.packages.map(item => [item.name, item]))
  const pins = selection.packages.map(name => packages.get(name)!)
  manifest.dsh.profile.bundles = [...original, ...selection.roots]
  for (const item of selection.packages) manifest.dependencies[item] = packages.get(item)!.version
  const identity = { schemaVersion: 1, consumer: `business:${target.name}`, profile: target.profile, imageId: target.image,
    harnessSha256: target.pluginHarnessSha256 ?? null,
    packageManager: sourceLock.package_manager, indexSha256: media.indexSha256,
    ...(media.publicPlatformPackages && { publicPlatformPackages: media.publicPlatformPackages }), selection, manifest, links, pins }
  return { key: sha256(json(identity)), identity, packages: pins }
}

type Plan = NonNullable<ReturnType<typeof planStandalonePluginProfile>>

function verifyGeneration(directory: string, plan: Plan) {
  const receipt = JSON.parse(readFileSync(assertCandidatePath(directory, 'release.json'), 'utf8'))
  const profile = readFileSync(assertCandidatePath(directory, 'package.json'), 'utf8')
  assert.equal(profile, json(plan.identity.manifest), '独立发布插件 Profile 内容或顺序不一致')
  const modules = assertCandidatePath(directory, 'node_modules', true)
  const { packages, identity } = plan
  assert.deepEqual(receipt, { identity, installed: publishedPackageSnapshot(modules, { packages, roots: identity.selection.roots }) },
    '独立 Profile 的已安装插件与冻结代次不符')
  verifyPluginReleaseMedia(assertCandidatePath(directory, 'archives', true), mediaForIdentity(plan.identity), plan.identity.consumer.slice('business:'.length))
  for (const [name, destination] of Object.entries(plan.identity.links)) {
    assert.equal(readlinkSync(join(modules, name)), destination, `独立 Profile 原生 Bundle 链接已变化：${name}`)
  }
  const expected = [...plan.identity.selection.packages, ...Object.keys(plan.identity.links)].sort()
  assert.deepEqual(profileModuleNames(modules), expected, '独立 Profile 中出现未选装插件')
}

export function stageStandalonePluginProfile(target: Target, plan: Plan, source: string, environment?: NodeJS.ProcessEnv) {
  const destination = installedPluginProfilePath(target.root, plan.key)
  ensureDirectory(target.root, profileRoot, 'standalone')
  if (lstatSync(destination, { throwIfNoEntry: false })) return verifyGeneration(destination, plan)
  const scratch = allocateCommandScratch(target.root, target.root, 'standalone')
  const staged = join(scratch.path, 'profile'), modules = join(staged, 'node_modules')
  try {
    const { packages, identity } = plan
    const receipts = installPublishedProfilePackages({ packages, roots: identity.selection.roots, imageId: identity.imageId },
      source, scratch.path, staged, environment)
    for (const [name, link] of Object.entries(plan.identity.links)) {
      mkdirSync(dirname(join(modules, name)), { recursive: true })
      symlinkSync(link, join(modules, name), 'dir')
    }
    for (const directory of [staged, modules, ...readdirSync(modules).filter(name => name.startsWith('@')).map(name => join(modules, name))]) {
      chmodSync(directory, 0o755)
    }
    writeFileSync(join(staged, 'package.json'), json(plan.identity.manifest), { mode: 0o644 })
    writeFileSync(join(staged, 'release.json'), json({ identity: plan.identity, installed: receipts }), { mode: 0o600 })
    verifyGeneration(staged, plan)
    try { renameSync(staged, destination) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      verifyGeneration(destination, plan)
    }
  } finally {
    try { rmSync(staged, { recursive: true, force: true }) }
    finally { scratch.close() }
  }
}

function readGenerationIdentity(root: string, key: string) {
  const directory = installedPluginProfilePath(root, key)
  const file = assertCandidatePath(root, relative(root, join(directory, 'release.json')))
  const { identity } = JSON.parse(readFileSync(file, 'utf8')) as { identity: Plan['identity'] }
  assert.equal(sha256(json(identity)), key, '独立插件 Profile 装载登记的代次不同')
  return { directory, identity }
}

function mediaForIdentity(identity: Plan['identity']): PluginReleaseMedia {
  return { schemaVersion: 1, indexSha256: identity.indexSha256, packages: identity.pins, consumers: { [identity.consumer]: identity.selection },
    ...(identity.publicPlatformPackages && { publicPlatformPackages: identity.publicPlatformPackages }) }
}

export function describeStandalonePluginProfile({ key, identity }: Plan): PluginObservation {
  const packages = new Map(identity.pins.map(item => [item.name, item.version]))
  return { generation: key, profile: identity.profile, bundles: identity.manifest.dsh.profile.bundles,
    roots: identity.selection.roots.map(name => ({ name, version: packages.get(name)! })) }
}
