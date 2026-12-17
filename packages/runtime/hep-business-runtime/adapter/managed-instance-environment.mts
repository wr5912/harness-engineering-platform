import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { sitesConfig } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { fallbackOriginField, harnessWorkspacePath, legacyComposeFallbackOrigin, projectWorkspacePath } from './instance-compose.mts'
import { captureCompose, ExecutionError } from './instance-execution.mts'
import { declaredLaunchEnvironment } from './managed-launch-environment.mts'

const imageIdPattern = /^sha256:[0-9a-f]{64}$/
const require = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))

type DeclaredContract = Parameters<typeof declaredLaunchEnvironment>[0]['contract']
type LaunchComposeContract = DeclaredContract & {
  image: { local_image_tag?: string; image_id?: string }; reload_manifest?: { home_directory?: string };
  preset_id?: string; profile?: string; business_control?: boolean | object; evaluation_patch?: string;
  profile_manifest?: string; runtime_profile_manifest?: string; business_web_profile_manifest?: string; runtime_profile_seed_directory?: string;
  patch?: string; workspace?: string; managed?: string; presets?: string; runtime_presets_host?: string; runtime_managed_patch?: string;
  project_workspace_host?: string; harness_runtime?: { project_workspace?: { path?: string } }; candidate_source_root?: string;
}
export type LaunchComposeRequest = {
  program: string; repository: string; directory: string; project: string; mode: string; contract: LaunchComposeContract;
  imageId?: string; analysis?: string; pluginModules?: string; patchDirectory?: string; resolvedEnvironment: boolean;
}

function runtimeOwner(home: unknown) {
  const info = typeof home === 'string' ? statSync(home, { throwIfNoEntry: false }) : undefined
  const directory = info?.isDirectory() ? info : undefined
  const uid = directory?.uid ?? process.geteuid?.()
  return { DSH_RUNTIME_UID: String(uid || 1000), DSH_RUNTIME_GID: String(uid ? directory?.gid ?? process.getegid?.() ?? 1000 : 1000) }
}

function fallbackVolume(file: string, project: string, imageId: string) {
  let source: string
  try {
    source = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    source = ''
  }
  if (source.includes(fallbackOriginField)) {
    const { load } = require('js-yaml') as { load(text: string): { name?: string; [fallbackOriginField]?: { image_id?: string; volume?: string } } | null }
    const origin = legacyComposeFallbackOrigin(load(source), project)
    if (origin?.image_id === imageId) return project + '_' + origin.volume
  }
  return project + '-fallback-' + imageId.slice('sha256:'.length)
}

function stringsOnly(values: Record<string, unknown>): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => typeof value === 'string' && value !== '')) as NodeJS.ProcessEnv
}

export function registeredWorkspacePath(manifest: Record<string, unknown>, mounts: Record<string, unknown>) {
  if (manifest.workspace_path) return manifest.workspace_path
  if (manifest.project_workspace_host) return projectWorkspacePath
  return mounts.analysis_workspace ? '/work/evaluation-run' : harnessWorkspacePath
}

export function managedInstanceEnvironment(program: string, target: { directory: string; file: string; project: string; manifest: Record<string, unknown> }) {
  const { directory, file, project, manifest } = target
  const plugin = join(program, 'packages/tooling/hep-deploy/platform-support', 'plugin', 'lib')
  const mounts = (manifest.mounts || {}) as Record<string, unknown>
  const context = Array.isArray(manifest.context_mounts) ? manifest.context_mounts : []
  const reference = context.filter(value => value?.container === '/work/reference' && typeof value.host === 'string').at(-1)
  const imageId = typeof manifest.image_id === 'string' && imageIdPattern.test(manifest.image_id) ? manifest.image_id : undefined
  const profileManifest = manifest.web_profile_manifest
  return stringsOnly({
    ...runtimeOwner(manifest.home_directory),
    DSH_IMAGE_TAG: imageId ?? manifest.image_tag,
    DSH_FALLBACK_VOLUME: imageId && fallbackVolume(file, project, imageId),
    DSH_ADAPTER_HOST: manifest.adapter_root || join(program, 'packages/runtime/hep-business-runtime/adapter'),
    DSH_HOME_HOST: manifest.home_directory,
    DSH_SITES_CONFIG_HOST: manifest.sites_config_file,
    DSH_WEB_ADAPTER_HOST: manifest.web_adapter_root,
    DSH_MODEL_RUNTIME_HOST: manifest.model_policy && join(plugin, 'model-runtime.js'),
    DSH_EVALUATION_WAIT_HOST: manifest.evaluation_patch === '/opt/dsh-adapter/evaluation-registry.patch.yml' && join(plugin, 'evaluation-wait.mjs'),
    DSH_MODEL_PATCH_HOST: manifest.model_policy && join(directory, 'model.patch.yml'),
    DSH_MODEL_BINDING_HOST: manifest.harness_runtime && join(plugin, 'model-binding-runtime.js'),
    DSH_CANDIDATE_SOURCE_HOST: manifest.candidate_source_root,
    DSH_PROJECT_WORKSPACE_HOST: manifest.project_workspace_host,
    DSH_WEB_PROFILE_MANIFEST_HOST: profileManifest,
    DSH_WEB_PROFILE_RUNTIME_MANIFEST_HOST: 'web_profile_runtime_manifest' in manifest ? manifest.web_profile_runtime_manifest : profileManifest,
    DSH_WEB_PROFILE_SEED_DIR_HOST: manifest.web_profile_seed_directory || (typeof profileManifest === 'string' && dirname(profileManifest)),
    DSH_EVALUATION_PATCH: manifest.evaluation_patch,
    DSH_DEV_TARGET_HOST: manifest.dev_target_file,
    DSH_MANAGED_PATCH: manifest.managed_patch,
    DSH_RUNTIME_MANAGED_PATCH_HOST: manifest.runtime_managed_patch_host,
    DSH_MANAGED_PATCH_OVERLAY: manifest.patch_overlay,
    DSH_WORKSPACE_HOST: mounts.workspace,
    DSH_WORKSPACE_PATH: registeredWorkspacePath(manifest, mounts),
    DSH_PRESETS_HOST: mounts.presets,
    DSH_MANAGED_HOST: mounts.managed,
    DSH_PLUGIN_NODE_MODULES_HOST: mounts.plugin_node_modules,
    DSH_ANALYSIS_WORKSPACE_HOST: mounts.analysis_workspace,
    DSH_EVAL_TARGET_PRESET: manifest.target_preset,
    DSH_BUSINESS_PATCH_HOST: manifest.business_control && join(directory, 'business.patch.yml'),
    DSH_REFERENCE_HOST: reference?.host,
  })
}

function launchWorkspaceMounts(contract: LaunchComposeContract, analysis?: string, pluginModules?: string) {
  if (analysis) return { mounts: { analysis_workspace: analysis } }
  const writable = contract.profile === 'web' || contract.business_control
    ? Boolean(contract.business_control) : contract.harness_runtime?.project_workspace?.path != null
  return { workspace_path: writable ? projectWorkspacePath : harnessWorkspacePath,
    mounts: { workspace: contract.workspace, presets: contract.runtime_presets_host ?? contract.presets,
      managed: contract.managed, plugin_node_modules: pluginModules },
    managed_patch: contract.runtime_managed_patch ? '/opt/dsh-profile-compat/managed.patch.yml' : contract.patch,
    runtime_managed_patch_host: contract.runtime_managed_patch, harness_runtime: contract.harness_runtime,
    candidate_source_root: contract.harness_runtime && contract.candidate_source_root,
    project_workspace_host: contract.project_workspace_host }
}

function launchProfiles(adapter: string, contract: LaunchComposeContract, analysis?: string) {
  const defaults = join(adapter, 'verification-home-controls/web-profile.package.json')
  const runtime = analysis ? defaults : contract.runtime_profile_manifest ?? contract.profile_manifest ?? defaults
  const seed = analysis ? defaults : contract.profile_manifest ?? runtime
  return { web_profile_manifest: runtime, web_profile_runtime_manifest: contract.business_web_profile_manifest ?? runtime,
    web_profile_seed_directory: contract.runtime_profile_seed_directory || dirname(seed) }
}

export function managedLaunchComposeEnvironment(request: LaunchComposeRequest): NodeJS.ProcessEnv {
  const { program, repository, directory, project, mode, contract, imageId, analysis, pluginModules } = request
  if (mode !== 'eval' && mode !== 'verification') throw new Error('mode 只能是 eval')
  const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const preset = analysis ? 'scenario-analysis' : contract.preset_id
  if (!preset) throw new Error('所选来源未声明可解析的 preset ID，无法确定待评估目标')
  const manifest = {
    ...launchWorkspaceMounts(contract, analysis, pluginModules), ...launchProfiles(adapter, contract, analysis),
    adapter_root: adapter, home_directory: contract.reload_manifest?.home_directory || join(directory, 'dsh-home'),
    sites_config_file: sitesConfig(repository), web_adapter_root: join(program, 'apps/web/dsh-adapter'),
    model_policy: true, image_id: imageId || contract.image.image_id, image_tag: contract.image.local_image_tag,
    target_preset: preset, evaluation_patch: contract.evaluation_patch, business_control: contract.business_control,
  }
  const environment = managedInstanceEnvironment(program, { directory, file: join(directory, 'compose.yaml'), project, manifest })
  const applied = request.resolvedEnvironment ? {} : declaredLaunchEnvironment({ repository, contract, analysis })
  const patchDirectory = request.patchDirectory ?? directory
  return composeProcessEnvironment({ ...applied, ...environment,
    DSH_IMAGE_TAG: imageId && imageIdPattern.test(imageId) ? imageId : manifest.image_tag,
    DSH_EVALUATION_WAIT_HOST: join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/evaluation-wait.mjs'),
    DSH_MODEL_PATCH_HOST: join(patchDirectory, 'model.patch.yml'),
    ...(contract.business_control ? { DSH_BUSINESS_PATCH_HOST: join(patchDirectory, 'business.patch.yml') } : {}) })
}

export async function preflightManagedLaunchCompose(request: LaunchComposeRequest, signal?: AbortSignal) {
  const directory = request.patchDirectory
  if (!directory) throw new Error('Compose 预检缺少隔离目录')
  const target = { directory, project: request.project, file: join(directory, 'compose.yaml'), environment: managedLaunchComposeEnvironment(request) }
  try {
    await captureCompose(target, ['config', '--quiet'], { timeout: 300_000, signal })
  } catch (error) {
    signal?.throwIfAborted()
    const failure = error as Omit<NodeJS.ErrnoException, 'code'> & { code?: number | string; stderr?: string }
    throw new ExecutionError('Docker Compose config', typeof failure.code === 'number' ? failure.code : 1,
      (failure.stderr || failure.message).trim().slice(-4000))
  }
  return { verified: true }
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'))
    const action = process.argv[2]
    const result = action === 'preflight' ? await preflightManagedLaunchCompose(input) : action === 'launch' ? managedLaunchComposeEnvironment(input)
      : composeProcessEnvironment(managedInstanceEnvironment(resolve(import.meta.dirname, '../../../..'), input))
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
