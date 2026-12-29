import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { managedProfileBundles } from '../profile-bundles.mts'
import { validateNativeWiring } from './native-wiring.mts'
import { assertCandidatePath } from '@harness-engineering-platform/hep-assets/candidate-path'
import { nativeHarnessBundle, nativeHarnessHome, readHarnessDeclaration } from '@harness-engineering-platform/hep-assets/harness-runtime-config'

export function nativeStandalonePaths(profile: unknown, home: 'dsh' | 'dsh-home' = 'dsh') {
  const bundle = nativeHarnessBundle(profile, home)
  const profileDirectory = dirname(bundle)
  return {
    home, bundle, profileDirectory, presets: `${bundle}/presets`, plugins: `${bundle}/plugins`,
    profileManifest: `${profileDirectory}/package.json`, profilePatch: `${profileDirectory}/cordis.patch.yml`,
    bundleManifest: `${bundle}/package.json`, bundlePatch: `${bundle}/cordis.patch.yml`,
  }
}

export function standalonePathsForSource(source: { harness_schema_version?: unknown; profile?: unknown }) {
  const home = nativeHarnessHome(source.harness_schema_version)
  return home ? nativeStandalonePaths(source.profile, home) : undefined
}

export type NativeStandalonePaths = ReturnType<typeof nativeStandalonePaths>

export function readNativeStandalonePaths(harness: string, profile: string) {
  const declaration = readHarnessDeclaration(harness)
  const home = nativeHarnessHome(declaration.schema_version)
  if (!home) return undefined
  if (declaration.loadable_assets?.home !== home || declaration.loadable_assets.profile !== profile) {
    throw new Error('原生 Harness 的 HOME 与 Profile 须匹配独立包登记')
  }
  return nativeStandalonePaths(profile, home)
}

export function standaloneSourcePatches(root: string, managed: string, patch: string, native?: NativeStandalonePaths): string[] {
  return native ? [join(root, native.bundlePatch), join(root, native.profilePatch)]
    : [join(managed, 'web-profile.seed.patch.yml'), join(managed, patch)]
}

export function nativeStandaloneProfile(root: string, native: NativeStandalonePaths, artifactPath?: (path: string) => string | undefined) {
  for (const path of [`${native.home}/AGENTS.md`, native.profilePatch, native.bundlePatch]) assertCandidatePath(root, path)
  const retired = ['workspace', 'presets', 'managed'].map(name => `${native.home}/${name}`)
  if (native.home === 'dsh-home') retired.push('dsh')
  const legacy = retired.find(path => existsSync(join(root, path)))
  if (legacy) throw new Error(`原生 Harness 包含旧装载目录：${legacy}`)
  const manifest = JSON.parse(readFileSync(assertCandidatePath(root, native.profileManifest), 'utf8'))
  const bundle = JSON.parse(readFileSync(assertCandidatePath(root, native.bundleManifest), 'utf8'))
  const names = manifest?.dsh?.profile?.bundles
  const name = bundle?.name
  const app = basename(native.profileDirectory) === 'sdk' ? '@deepseek-ai/dsh-sdk-app' : '@deepseek-ai/dsh-web-app'
  if (typeof name !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)
    || manifest?.dependencies?.[name] !== 'link:./harness-bundle'
    || !Array.isArray(names) || names.filter(value => value === name).length !== 1
    || !names.includes('@deepseek-ai/dsh-base') || !names.includes(app)
    || bundle?.dsh?.bundle?.patch !== './cordis.patch.yml') {
    throw new Error('原生 Profile 必须装载 DSH Base、对应 App 和唯一的本地 Harness Bundle')
  }
  for (const dependency of managedProfileBundles(manifest)) assertCandidatePath(root, `${native.plugins}/${dependency}/package.json`)
  const runtimeReferences = validateNativeWiring(root, native, names, manifest.dependencies ?? {}, name, artifactPath)
  return { manifest, name, runtimeReferences, runtimeFiles: runtimeReferences?.files }
}
