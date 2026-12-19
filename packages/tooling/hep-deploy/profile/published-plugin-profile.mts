import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertCandidateFile, assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { ensureDirectory, requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { runtimeModule } from '../../../host/hep-context/contracts/dsh-runtime.ts'
import { allocatePublicationScratch, publishStagedDirectory, publishStagedFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { pluginArchiveName, pluginRuntimePins, verifyPluginObject, type PluginReleasePackage } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { copyStandardRuntimeModules, installPublishedProfilePackages, publishedPackageSnapshot, verifyPublishedProfileModules } from '../../../runtime/hep-business-runtime/adapter/published-profile-packages.mts'
import { readRetainedPluginRelease } from '../plugin-release-media.mts'

const hostPluginRoles = ['platform', 'management'] as const
export type HostPluginRole = typeof hostPluginRoles[number]
export type HostPluginPin = { release: string; generation: string }
export type HostPluginPins = Partial<Record<HostPluginRole, HostPluginPin>>

const profileDirectory = '.hep/state/artifacts/host-plugin-profiles'
const standardNodeDirectory = '.hep/state/artifacts/standard-node'
const body = (value: unknown) => JSON.stringify(value) + '\n'
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sha256 = /^[a-f0-9]{64}$/u
const releaseFormat = /^sha256:[a-f0-9]{64}$/u

type Release = { role: HostPluginRole; release: string; archives: string; roots: string[]; packages: PluginReleasePackage[] }
type Identity = Omit<Release, 'archives'> & { schemaVersion: 1; imageId: string; runtimeVersion: string }
type Installed = ReturnType<typeof publishedPackageSnapshot>
type ReleaseEntry = { id?: string; name?: string; group?: boolean; disabled?: unknown; config?: unknown }
type PluginEntry = { id: string; module: string }
type NativePatch = { insert?: ReleaseEntry[] }
type NativeProfile = { patchPath: string; layers: { packageName: string; packageDir: string; patchPaths: string[] }[] }
type AppBoot = {
  loadProfileDirectory(name: string, directory: string, anchor: string, options?: { userLayer?: boolean }): NativeProfile
  loadOverlayPatches(name: string, path: string): NativePatch[]
  readProfilePatches(name: string, context: {
    dir: string; patchPath: string; installAnchor: string; home: string; overlayPaths: string[]
  }, profile: NativeProfile): NativePatch[]
  composeEntries(layers: NativePatch[][], warn?: (warning: string) => void): ReleaseEntry[]
  createRuntimeResolution(options: { installAnchor: string }): Promise<{ entries: { name: string }[] }>
}
const appBootName = '@deepseek-ai/dsh-app-boot'
const installManifest = (dsh: string) => join(dirname(dirname(realpathSync(dsh))), 'package.json')

export function validateHostPluginPins(input: unknown): HostPluginPins {
  if (input === undefined) return {}
  assert.ok(input && typeof input === 'object' && !Array.isArray(input), '宿主插件选装登记无效')
  for (const [role, value] of Object.entries(input)) {
    assert.ok(hostPluginRoles.includes(role as HostPluginRole) && value && releaseFormat.test(value.release) && sha256.test(value.generation),
      '宿主插件选装登记的目标或摘要无效')
  }
  return input as HostPluginPins
}

function selectHostPluginRelease(program: string, data: string, role: HostPluginRole, digest: string) {
  assert.ok(hostPluginRoles.includes(role), '宿主插件只能选择 platform 或 management')
  if (digest === 'none') return undefined
  const retained = readRetainedPluginRelease(program, data, digest, role)
  const scope = retained?.media.consumers[role]
  assert.ok(retained && scope?.roots.length, `保留的插件批次缺少 ${role} 的直接选装`)
  const names = new Set(scope.packages)
  const packages = retained.media.packages.filter(item => names.has(item.name))
  assert.ok(packages.every(item => item.domain === 'platform'), '宿主插件只接受平台域发布')
  return { role, release: retained.digest, archives: retained.archives, roots: scope.roots, packages } satisfies Release
}

export function hostPluginReleasePreview(program: string, data: string, workspaceId: string, role: HostPluginRole,
  requested: string, previous: HostPluginPins, sourceDigest: string) {
  const selection = selectHostPluginRelease(program, data, role, requested)
  if (selection) validateSelectedArchives(program, data, previous, selection)
  const prior = previous[role] && selectHostPluginRelease(program, data, role, previous[role].release)
  const release = selection?.release ?? null
  const expected = `sha256:${hash({ workspaceId, role, release, previous, sourceDigest })}`
  return { selection, role, previous: previous[role] ?? null, release, roots: selection?.roots ?? [],
    packages: selection?.packages ?? [], changes: changedPackages(prior?.packages ?? [], selection?.packages ?? []), expected }
}

function changedPackages(before: PluginReleasePackage[], after: PluginReleasePackage[]) {
  const existing = new Map(before.map(item => [item.name, item])), requested = new Map(after.map(item => [item.name, item]))
  return [...new Set([...existing.keys(), ...requested.keys()])].sort().flatMap(name => {
    const from = existing.get(name), to = requested.get(name)
    return from?.sha256 === to?.sha256 ? [] : [{ name, before: from ?? null, after: to ?? null }]
  })
}

function validateSelectedArchives(program: string, data: string, previous: HostPluginPins, selection: Release) {
  const prior = hostPluginRoles.flatMap(role => previous[role]
    ? selectHostPluginRelease(program, data, role, previous[role].release)!.packages : [])
  const identity = ({ name, version }: PluginReleasePackage) => `${name}@${version}`
  const byVersion = new Map(prior.map(item => [identity(item), item.sha256]))
  for (const item of selection.packages) {
    assert.equal(item.sha256, byVersion.get(identity(item)) ?? item.sha256, `同名同版本插件的发布摘要变化：${item.name}`)
    verifyPluginObject(join(selection.archives, pluginArchiveName(item.sha256)), item)
  }
}

function manifest(identity: Identity) {
  return { private: true, dependencies: Object.fromEntries(identity.packages.map(item => [item.name, item.version])),
    dsh: { profile: { bundles: identity.roots } } }
}

function namedPackage(specifier: string) {
  return specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
}

type Projection = { directory: string; allowed: Set<string>; shipped: Set<string>; resolvePackage: (name: string) => string }
function projectModule(name: string, patch: string, { directory, allowed, shipped, resolvePackage }: Projection) {
  if (name.startsWith('@deepseek-ai/') && shipped.has(namedPackage(name))) return name
  if (name.startsWith('file:')) return './' + relative(directory, assertRoleModule(directory, fileURLToPath(name)))
  if (isAbsolute(name) || name.startsWith('./') || name.startsWith('../')) {
    return './' + relative(directory, assertRoleModule(directory, resolve(dirname(patch), name)))
  }
  assert.ok(allowed.has(namedPackage(name)), `发布插件引用未选装的包：${name}`)
  return './' + relative(directory, assertRoleModule(directory, fileURLToPath(resolvePackage(name))))
}

function assertRoleModule(directory: string, path: string) {
  const modules = join(directory, 'node_modules')
  return assertCandidateFile(modules, relative(modules, path))
}

function childEntries(entry: ReleaseEntry) {
  if (entry.group && Array.isArray(entry.config)) return entry.config as ReleaseEntry[]
  return (entry.config as { plugins?: ReleaseEntry[] } | undefined)?.plugins
}

function projectEntries(entries: ReleaseEntry[], project: (name: string) => string, ids: Set<string>) {
  for (const entry of entries) {
    assert.ok(typeof entry.id === 'string' && entry.id, '发布插件插入的 Cordis 条目须声明 id')
    assert.ok(!ids.has(entry.id), `发布 Bundle 重复登记 Cordis 条目：${entry.id}`)
    ids.add(entry.id)
    if (typeof entry.name === 'string') entry.name = project(entry.name)
    const children = childEntries(entry)
    if (Array.isArray(children)) projectEntries(children, project, entry.group ? ids : new Set())
  }
}

function entryReceipts(entries: ReleaseEntry[], directory: string): PluginEntry[] {
  return entries.flatMap(entry => {
    if (entry.disabled === true) return []
    if (entry.group && Array.isArray(entry.config)) return entryReceipts(entry.config, directory)
    const name = entry.name
    return typeof name === 'string' && entry.id ? [{ id: entry.id,
      module: name.startsWith('./') ? pathToFileURL(join(directory, name)).href : name }] : []
  })
}

function verifiedNativeProfile(boot: AppBoot, directory: string, roots: string[], dsh: string) {
  const profile = boot.loadProfileDirectory('dsh', directory, installManifest(dsh), { userLayer: false })
  assert.deepEqual(profile.layers.map(layer => layer.packageName), roots, '原生 DSH 跳过了宿主发布 Bundle')
  for (const layer of profile.layers) {
    assert.equal(layer.packageDir, join(directory, 'node_modules', layer.packageName), '原生 DSH 解析到未锁定的宿主 Bundle')
  }
  return profile
}

async function createOverlay(directory: string, identity: Identity, dsh: string) {
  const boot = await runtimeModule<AppBoot>(appBootName, dsh)
  const profile = verifiedNativeProfile(boot, directory, identity.roots, dsh)
  const resolverPath = join(directory, 'resolve.mjs')
  writeFileSync(resolverPath, 'export default name => import.meta.resolve(name)\n', { flag: 'wx' })
  try {
    const { default: resolvePackage } = await import(pathToFileURL(resolverPath).href)
    const runtime = await boot.createRuntimeResolution({ installAnchor: installManifest(dsh) })
    const projection = { directory, resolvePackage, shipped: new Set(runtime.entries.map(entry => entry.name)),
      allowed: new Set(identity.packages.map(item => item.name)) }
    const ids = new Set<string>()
    const layers = profile.layers.map(layer => layer.patchPaths.flatMap(file => projectPatch(boot, file, projection, ids)))
    const diagnostics: string[] = []
    const graph = boot.composeEntries(layers, (warning: string) => diagnostics.push(warning)) as ReleaseEntry[]
    assert.deepEqual(diagnostics, [], '原生 DSH 跳过了宿主发布补丁')
    assert.ok(entryReceipts(graph, directory).length, '宿主发布 Bundle 没有可验证的启用条目')
    return [{ insert: graph }]
  } finally { rmSync(resolverPath) }
}

function projectPatch(boot: AppBoot, file: string, projection: Projection, ids: Set<string>) {
  const patches = boot.loadOverlayPatches('dsh', file)
  for (const patch of patches) if (patch.insert) projectEntries(patch.insert, name => projectModule(name, file, projection), ids)
  return patches
}

function profileLocation(data: string, generation: string) {
  assert.match(generation, sha256, '宿主插件装载代次无效')
  return assertCandidatePath(join(data, profileDirectory), generation, true)
}

type Published = { identity: Identity; installed: Installed; overlay: NativePatch[] }
function hostRuntimeDirectory(data: string, imageId: string) {
  assert.match(imageId, releaseFormat, '宿主依赖副本需要完整的标准 Runtime Image ID')
  return join(data, standardNodeDirectory, imageId.slice(7))
}

function verifyHostRuntime(directory: string, imageId: string, pins: [string, string][]) {
  const root = assertCandidatePath(directory, 'node_modules', true)
  const mirror = JSON.parse(readFileSync(assertCandidatePath(directory, 'image.json'), 'utf8'))
  assert.equal(mirror.imageId, imageId, '宿主插件需要来自同一标准 Runtime 镜像的 Node 依赖')
  for (const [name, version] of pins) {
    const installed = JSON.parse(readFileSync(assertCandidatePath(root, `${name}/package.json`), 'utf8'))
    assert.ok(installed.name === name && installed.version === version, `宿主标准 Runtime 的依赖与发布锁不符：${name}`)
  }
  return root
}

function hostRuntimeModules(data: string, identity: Identity) {
  const pins = Object.entries(pluginRuntimePins(identity.packages))
  if (pins.length) return verifyHostRuntime(hostRuntimeDirectory(data, identity.imageId), identity.imageId, pins)
}

function prepareHostRuntime(data: string, identity: Identity) {
  const pins = Object.entries(pluginRuntimePins(identity.packages))
  if (!pins.length) return undefined
  const { imageId } = identity, target = hostRuntimeDirectory(data, imageId)
  publishStagedDirectory(data, target, 'standard-node', stage => {
    copyStandardRuntimeModules(imageId, stage)
    writeFileSync(join(stage, 'image.json'), body({ imageId }), { mode: 0o600, flag: 'wx' })
  }, directory => { verifyHostRuntime(directory, imageId, pins) })
  return join(target, 'node_modules')
}

function relocateHostRuntimeLinks(stage: string, destination: string, modules: string | undefined, packages: PluginReleasePackage[]) {
  if (!modules) return
  for (const name of Object.keys(pluginRuntimePins(packages))) {
    const link = join(stage, 'node_modules', name)
    const target = relative(dirname(join(destination, 'node_modules', name)), join(modules, name))
    unlinkSync(link)
    symlinkSync(target, link, 'dir')
  }
}

function verifyProfile(data: string, directory: string, identity: Identity, record: Published) {
  const modules = assertCandidatePath(directory, 'node_modules', true), archives = assertCandidatePath(directory, 'archives', true)
  verifyPublishedProfileModules(modules, identity.packages, {}, hostRuntimeModules(data, identity))
  assert.deepEqual(publishedPackageSnapshot(modules, identity), record.installed, '宿主插件已安装文件与发布代次不符')
  assert.deepEqual(readdirSync(archives).sort(), [...new Set(identity.packages.map(item => pluginArchiveName(item.sha256)))].sort(),
    '宿主插件归档与选装闭包不符')
  for (const item of identity.packages) verifyPluginObject(join(archives, pluginArchiveName(item.sha256)), item)
  assert.equal(readFileSync(assertCandidatePath(directory, 'package.json'), 'utf8'), body(manifest(identity)))
  const path = assertCandidatePath(directory, 'cordis.patch.yml')
  assert.equal(readFileSync(path, 'utf8'), body(record.overlay), '宿主插件原生装载清单不符')
  const entries = entryReceipts(record.overlay.flatMap(patch => patch.insert ?? []), directory)
  return { path, entries, release: identity.release, generation: hash(record), roots: identity.roots }
}

function readReleaseRecord(root: string) {
  return JSON.parse(readFileSync(assertCandidatePath(root, 'release.json'), 'utf8')) as Published
}

function readHostPluginProfile(program: string, data: string, role: HostPluginRole, pin: HostPluginPin) {
  const directory = profileLocation(data, pin.generation)
  const record = readReleaseRecord(directory), { identity } = record
  const selection = selectHostPluginRelease(program, data, role, pin.release)!
  assert.deepEqual([identity.role, identity.release, identity.roots, identity.packages], [role, pin.release, selection.roots, selection.packages])
  const verified = verifyProfile(data, directory, identity, record)
  assert.equal(verified.generation, pin.generation, '宿主插件发布代次与登记不符')
  return { ...verified, directory, overlay: record.overlay, installed: record.installed }
}

export async function stageHostPluginProfile(program: string, data: string, release: Release,
  imageId: string, runtimeVersion: string, dsh: string) {
  const root = requirePlatformLayout(program, data)
  const destination = ensureDirectory(root, relative(root, join(data, profileDirectory)))
  const { archives, ...selected } = release
  const identity: Identity = { schemaVersion: 1, ...selected, imageId, runtimeVersion }
  const scratch = allocatePublicationScratch(data)
  const stage = join(scratch.path, 'profile')
  try {
    mkdirSync(stage)
    const modules = prepareHostRuntime(data, identity)
    const installed = installPublishedProfilePackages({ ...identity, hostRuntimeModules: modules }, archives, scratch.path, stage)
    writeFileSync(join(stage, 'package.json'), body(manifest(identity)))
    const overlay = await createOverlay(stage, identity, dsh)
    const verified = { identity, installed, overlay }
    writeFileSync(join(stage, 'cordis.patch.yml'), body(overlay))
    writeFileSync(join(stage, 'release.json'), body(verified), { mode: 0o600 })
    const { generation } = verifyProfile(data, stage, identity, verified)
    const location = join(destination, generation)
    relocateHostRuntimeLinks(stage, location, modules, identity.packages)
    try { renameSync(stage, location) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
    return readHostPluginProfile(program, data, release.role, { release: release.release, generation })
  } finally {
    rmSync(stage, { recursive: true, force: true })
    scratch.close()
  }
}

type HostPluginProfile = ReturnType<typeof readHostPluginProfile>
type HostOverlay = { path: string; entries: PluginEntry[] }

export function readHostPluginProfiles(program: string, data: string, pins?: HostPluginPins) {
  const selected = validateHostPluginPins(pins)
  return hostPluginRoles.flatMap(role => selected[role] ? [readHostPluginProfile(program, data, role, selected[role])] : [])
}

function localPackages(rows: ReleaseEntry[], names: Set<string>) {
  const prefix = './node_modules/'
  for (const row of rows) {
    if (row.name?.startsWith(prefix)) names.add(namedPackage(row.name.slice(prefix.length)))
    const nested = childEntries(row)
    if (Array.isArray(nested)) localPackages(nested, names)
  }
}

function sharedEntryIdentity(profile: HostPluginProfile, row: ReleaseEntry) {
  const selected = new Set<string>()
  localPackages([row], selected)
  if (!selected.size) return
  const installed = new Map(profile.installed.map(item => [item.name, item]))
  const modules = join(profile.directory, 'node_modules')
  for (const name of selected) {
    const manifest = JSON.parse(readFileSync(assertCandidatePath(modules, name + '/package.json'), 'utf8'))
    const dependencies = ['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap(part => Object.keys(manifest[part] ?? {}))
    for (const dependency of dependencies) if (installed.has(dependency)) selected.add(dependency)
  }
  return hash({ row, closure: [...selected].sort().map(name => installed.get(name)) })
}

function relocateEntries(rows: ReleaseEntry[], generation: string) {
  for (const row of rows) {
    if (row.name?.startsWith('./')) row.name = `./${generation}/${row.name.slice(2)}`
    const nested = childEntries(row)
    if (Array.isArray(nested)) relocateEntries(nested, generation)
  }
}

function mergeHostEntries(profiles: HostPluginProfile[]) {
  const seen = new Map<string, { profile: HostPluginProfile; row: ReleaseEntry }>()
  for (const profile of profiles) {
    for (const row of profile.overlay.flatMap(patch => patch.insert ?? [])) {
      const previous = seen.get(row.id!)
      if (previous) {
        const identity = sharedEntryIdentity(profile, row)
        assert.ok(identity && identity === sharedEntryIdentity(previous.profile, previous.row), `发布 Bundle 重复登记 Cordis 条目：${row.id}`)
      } else seen.set(row.id!, { profile, row })
    }
  }
  return [...seen.values()].map(({ profile, row }) => {
    const result = structuredClone(row)
    relocateEntries([result], profile.generation)
    return result
  })
}

/** 两个消费方共用原生 Loader，完全相同的共享条目只注册一次。 */
export function composeHostPluginOverlay(data: string, profiles: HostPluginProfile[], scratch?: string): HostOverlay[] {
  if (!profiles.length) return []
  const entries = mergeHostEntries(profiles)
  const document = [{ insert: entries }]
  const directory = join(data, profileDirectory), name = `overlay-${hash(document)}.yml`, path = join(directory, name)
  const bytes = body(document)
  if (scratch && !lstatSync(path, { throwIfNoEntry: false })) {
    publishStagedFile(scratch, path, staged => writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600 }),
      (staged, target) => {
        try { linkSync(staged, target) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
      })
  }
  assert.equal(readFileSync(assertCandidatePath(directory, name), 'utf8'), bytes, '宿主合并装载清单缺失或与选装代次不同')
  return [{ path, entries: entryReceipts(entries, directory) }]
}

function registerEntryIds(rows: ReleaseEntry[], ids: Set<string>) {
  for (const row of rows) {
    if (row.id) ids.add(row.id)
    if (row.group && Array.isArray(row.config)) registerEntryIds(row.config, ids)
  }
}

export async function validateHostPluginComposition(home: string, profile: string, overlays: string[], dsh: string,
  selections: HostPluginProfile[], published: HostOverlay[]) {
  if (!selections.length) return
  const boot = await runtimeModule<AppBoot>(appBootName, dsh)
  const installAnchor = installManifest(dsh)
  const base = boot.loadProfileDirectory('dsh', profile, installAnchor)
  const existing = boot.readProfilePatches('dsh', {
    dir: profile, patchPath: base.patchPath, installAnchor, home, overlayPaths: overlays,
  }, base)
  const ids = new Set<string>()
  registerEntryIds(boot.composeEntries([existing]), ids)
  for (const selection of selections) verifiedNativeProfile(boot, dirname(selection.path), selection.roots, dsh)
  for (const { path } of published) {
    const patches: NativePatch[] = boot.loadOverlayPatches('dsh', path)
    for (const patch of patches) if (patch.insert) projectEntries(patch.insert, name => name, ids)
  }
}

type LoadedRow = { patchId?: string; entryId?: string; moduleName?: string; enabled?: boolean; fiberPhase?: string }
const sameEntry = (row: LoadedRow, entry: PluginEntry) => row.patchId === entry.id || row.entryId?.split(':').at(-1) === entry.id

export function verifyHostPluginLoad(rows: LoadedRow[], selected: Pick<HostOverlay, 'entries'>[], previous: Pick<HostOverlay, 'entries'>[] = []) {
  const entries = selected.flatMap(profile => profile.entries)
  for (const entry of entries) {
    const actual = rows.filter(row => sameEntry(row, entry))
    assert.ok(actual.length === 1 && actual[0].moduleName === entry.module && actual[0].enabled && actual[0].fiberPhase === 'active',
      `必要宿主插件未确认装载：${entry.id}`)
  }
  for (const entry of previous.flatMap(profile => profile.entries)) {
    if (entries.some(current => current.id === entry.id && current.module === entry.module)) continue
    assert.ok(!rows.some(row => sameEntry(row, entry) && row.moduleName === entry.module && row.enabled),
      `原宿主发布插件仍在运行：${entry.id}`)
  }
}
