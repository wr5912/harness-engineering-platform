import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { ensureDirectory, requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { allocatePublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { verifyPluginReleaseMedia, type PluginReleaseMedia } from '../../../host/hep-context/contracts/plugin-release-media.ts'
import { readRetainedPluginRelease, selectPluginReleaseMedia } from '../../../tooling/hep-deploy/plugin-release-media.mts'
import { linkProfileBundle, managedPublishedProfileRoot } from './profile-bundles.mts'
import { execute } from './instance-execution.mts'
import { installPublishedProfilePackages, pluginProfileBind, profileModuleNames, publishedPackageSnapshot } from './published-profile-packages.mts'
import type { PluginObservation } from './standalone/plugin-observation.mts'
import sourceLock from './source.lock.json' with { type: 'json' }

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const json = (value: unknown) => JSON.stringify(value) + '\n'
const agentPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export type ManagedReleaseSelection = { release: string; agent: string; media: PluginReleaseMedia; archives: string }
export type ManagedPluginActivation = { release: string; generation: string; observation: PluginObservation; packages: string[] }

/** 普通重载沿用这个实例原有的发布批次。新部署才使用安装清单的选装声明。 */
export function selectManagedPublishedRelease(program: string, data: string, agent: string,
  requested: string | undefined, previous: string | null | undefined, registered: boolean) {
  if (requested === 'none' || requested === undefined && registered && !previous) return undefined
  assert.match(agent, agentPattern, '发布插件须绑定当前业务智能体')
  const release = readRetainedPluginRelease(program, data, requested ?? previous ?? undefined, `business:${agent}`)
  if (!release || !release.media.consumers[`business:${agent}`].packages.length) {
    assert.ok(requested === undefined && !previous, '已保留的发布介质缺少当前业务智能体的选装声明或可装载插件')
    return undefined
  }
  const media = selectPluginReleaseMedia(release.media, agent)
  if (previous && previous !== release.digest) {
    const prior = readRetainedPluginRelease(program, data, previous)!
    const versions = new Map(prior.media.packages.map(item => [item.name, item]))
    for (const item of media.packages) {
      const version = versions.get(item.name)
      if (version?.version === item.version) assert.equal(item.sha256, version.sha256, `同名同版本插件的发布摘要变化：${item.name}`)
    }
  }
  return { release: release.digest, agent, media, archives: release.archives }
}

export function managedReleaseConfirmation(name: string, agent: string, source: string, previous: string | null | undefined,
  selection: ManagedReleaseSelection | undefined) {
  return `sha256:${digest({ name, agent, source, previous: previous ?? null, release: selection?.release ?? null })}`
}

type NativeManifest = { dependencies?: Record<string, unknown>; dsh?: { profile?: { bundles?: string[] } } }

export function planManagedPublishedProfile(selection: ManagedReleaseSelection, original: NativeManifest, imageId: string,
  links: Record<string, string>) {
  const { release, agent, media } = selection
  const pins = media.packages, roots = media.consumers[`business:${agent}`].roots
  if (!pins.length) return undefined
  const manifest = structuredClone(original)
  const profile = manifest.dsh?.profile
  assert.ok(Array.isArray(profile?.bundles) && profile.bundles.every(name => typeof name === 'string'), '托管发布插件需要原生 Web Profile')
  assert.equal(new Set(profile.bundles).size, profile.bundles.length, '原生 Web Profile 重复选装 Bundle')
  const occupied = new Set([...profile.bundles, ...Object.keys(manifest.dependencies ?? {}), ...Object.keys(links)])
  const names = pins.map(item => item.name)
  assert.ok(!names.some(name => occupied.has(name)), '发布插件与实例 Harness Profile 原有包重名')
  profile.bundles.push(...roots)
  manifest.dependencies = { ...manifest.dependencies, ...Object.fromEntries(pins.map(item => [item.name, item.version])) }
  const identity = { schemaVersion: 1, release, agent, imageId, packageManager: sourceLock.package_manager, media, manifest, links }
  const generation = digest(identity)
  const versions = new Map(pins.map(item => [item.name, item.version]))
  const observation: PluginObservation = { generation, profile: 'web', bundles: profile.bundles,
    roots: roots.map(name => ({ name, version: versions.get(name)! })) }
  return { generation, identity, observation, packages: names }
}

type Plan = NonNullable<ReturnType<typeof planManagedPublishedProfile>>

function verifyManagedProfile(directory: string, plan: Plan) {
  const { identity, observation } = plan
  const receipt = JSON.parse(readFileSync(assertCandidatePath(directory, 'release.json'), 'utf8'))
  assert.equal(readFileSync(assertCandidatePath(directory, 'package.json'), 'utf8'), json(identity.manifest), '托管发布插件 Profile 运行清单不同')
  const modules = assertCandidatePath(directory, 'node_modules', true)
  const packages = identity.media.packages
  const installed = publishedPackageSnapshot(modules, { packages, roots: observation.roots.map(item => item.name) })
  assert.deepEqual(receipt, { identity, installed }, '托管插件已安装文件与发布代次不符')
  verifyPluginReleaseMedia(assertCandidatePath(directory, 'archives', true), identity.media, identity.agent)
  for (const [name, link] of Object.entries(identity.links)) assert.equal(readlinkSync(join(modules, name)), link)
  assert.deepEqual(profileModuleNames(modules), [...plan.packages, ...Object.keys(identity.links)].sort(), '托管发布 Profile 出现未选装包')
}

export function stageManagedPublishedProfile(program: string, data: string, plan: Plan, archives: string) {
  const workspace = requirePlatformLayout(program, data)
  const root = ensureDirectory(workspace, relative(workspace, join(data, managedPublishedProfileRoot)))
  const destination = join(root, plan.generation)
  if (!lstatSync(destination, { throwIfNoEntry: false })) {
    const scratch = allocatePublicationScratch(data)
    const stage = join(scratch.path, 'profile'), modules = join(stage, 'node_modules')
    try {
      publishManagedProfileFiles(plan, archives, scratch.path, stage, modules)
      publishProfileDirectory(stage, destination)
    } finally {
      try { rmSync(stage, { recursive: true, force: true }) }
      finally { scratch.close() }
    }
  }
  verifyManagedProfile(assertCandidatePath(root, plan.generation, true), plan)
  return { manifest: join(destination, 'package.json'), modules: join(destination, 'node_modules') }
}

function publishProfileDirectory(stage: string, destination: string) {
  try { renameSync(stage, destination) }
  catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

function publishManagedProfileFiles(plan: Plan, archives: string, work: string, stage: string, modules: string) {
  const { identity, observation } = plan
  const installed = installPublishedProfilePackages({ packages: identity.media.packages, imageId: identity.imageId,
    roots: observation.roots.map(item => item.name) }, archives, work, stage)
  for (const [name, path] of Object.entries(identity.links)) linkProfileBundle(modules, name, path)
  for (const path of [stage, modules, ...readdirSync(modules).filter(name => name.startsWith('@')).map(name => join(modules, name))]) chmodSync(path, 0o755)
  writeFileSync(join(stage, 'package.json'), json(identity.manifest), { mode: 0o644 })
  writeFileSync(join(stage, 'release.json'), json({ identity, installed }), { mode: 0o600 })
  verifyManagedProfile(stage, plan)
}

export function preflightManagedPublishedProfile(program: string, manifest: string, modules: string, imageId: string,
  mount: { source: string; target: string }, expected: PluginObservation) {
  const profile = '/var/lib/dsh/profiles/web'
  const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const code = 'const {inspectPublishedPluginProfile} = await import("/opt/dsh-adapter/standalone/plugin-observation.mts"); '
    + 'await inspectPublishedPluginProfile(JSON.parse(process.argv[1]))'
  execute('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '--user', '1000:1000', ...pluginProfileBind(adapter, '/opt/dsh-adapter', true),
    ...pluginProfileBind(manifest, `${profile}/package.json`, true), ...pluginProfileBind(modules, `${profile}/node_modules`, true),
    ...pluginProfileBind(mount.source, mount.target, true), '--entrypoint', 'node', imageId, '--input-type=module', '-e', code, JSON.stringify(expected)],
  { env: composeProcessEnvironment(), stage: '核对托管发布插件的原生 Bundle 装配', timeout: 30_000 })
}
