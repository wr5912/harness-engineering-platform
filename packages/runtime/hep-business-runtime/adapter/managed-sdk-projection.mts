import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { deploymentRuntimeEnvironment } from '@harness-engineering-platform/hep-deploy/deployment-environment'
import { withoutPlatformInjectedModelCredential } from '../../../host/hep-context/contracts/model-credential.ts'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { managedPluginDependencies } from './evaluation-execution-plugins.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { execute } from './instance-execution.mts'
import { initializeManagedWorkspace } from './instance-workspace.mts'
import { prepareManagedProjectProjection } from './managed-project-projection.mts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { launchAssetDependencies } from './managed-launch-dependencies.mts'
import { prepareManagedLaunchPresets } from './managed-launch-presets.mts'
import { disableUnavailablePlugins } from './managed-plugins.mts'
import { requiredEnvNames, sourceOptionalEnvNames } from './run-record-policy.mts'

type Json = Record<string, any>
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

export function projectManagedSdkEnvironment(root: string, contract: Json) {
  const deployed = deploymentRuntimeEnvironment(root)
  const { HEP_INSTANCE_PREVIEW_KEY: _preview, ...ambient } = withoutPlatformInjectedModelCredential()
  const defaults = contract.environment_defaults ?? {}
  const required = requiredEnvNames(contract)
  const names = [...new Set([...required, ...sourceOptionalEnvNames(contract)])]
  const values = Object.fromEntries(names.flatMap(name => {
    const entry = [deployed, ambient, defaults].find(layer => Object.hasOwn(layer, name))?.[name]
    return typeof entry === 'string' ? [[name, entry]] : []
  }))
  const missing = required.filter(name => !values[name])
  if (missing.length) throw new Error('以下运行时环境变量未注入，按 fail-closed 拒绝启动：' + missing.join('、'))
  return { names: names.filter(name => Object.hasOwn(values, name)), values }
}

function adoptWorkspaceOrigin(contract: Json, originPath: string, seed: string, current?: Json) {
  const recorded = JSON.parse(readFileSync(originPath, 'utf8'))
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) throw new Error('业务工作副本来源回执无法读取')
  const mayRecover = current && current.candidate_source_root === recorded.candidate_source_root
    && current.harness_runtime?.project_workspace?.path === recorded.project_path
  const agent = recorded.agent_id ?? (mayRecover ? current.agent_id : undefined)
  if (agent !== contract.agent_id || recorded.project_path !== seed) {
    throw new Error('同名实例保留的业务工作副本属于其他来源，请使用新实例名')
  }
  return { ...recorded, agent_id: agent }
}

function projectWorkingDirectory(root: string, contract: Json, directory: string, current?: Json): string | undefined {
  const workspace = join(directory, 'project-workspace')
  const seed = contract.harness_runtime?.project_workspace?.path
  const existing = stat(workspace)
  if (seed == null) {
    if (existing) throw new Error('同名实例保留着业务工作副本，请使用新实例名；原文件已保留')
    return
  }
  const originPath = join(directory, 'project-workspace-source.json')
  const originFile = stat(originPath)
  if (existing && !existing.isDirectory() || originFile && !originFile.isFile()) throw new Error('业务工作副本与来源回执必须是实体路径')
  if (existing && !originFile) throw new Error('保留的业务工作副本缺少来源回执，请先核对其归属')
  const origin = originFile ? adoptWorkspaceOrigin(contract, originPath, seed, current) : undefined
  const projection = existing ? origin : { agent_id: contract.agent_id, candidate_source_root: contract.candidate_source_root, project_path: seed }
  if (!originFile || !isDeepStrictEqual(JSON.parse(readFileSync(originPath, 'utf8')), projection)) {
    atomicWrite(root, originPath, JSON.stringify(projection), 0o600)
  }
  if (!existing) initializeManagedWorkspace(workspace, contract.candidate_source_root, seed, root)
  return workspace
}

export function prepareManagedSdkProjection(program: string, root: string, directory: string, contract: Json, image: string, current: Json | undefined): Json {
  const dependencies = launchAssetDependencies(root, contract, image)
  if (!dependencies) throw new Error('SDK 启动缺少已解析的业务依赖来源')
  const optional = managedPluginDependencies(contract, image)
  const nativeWorkspace = contract.harness_schema_version === '3.0'
  const projection = nativeWorkspace
    ? prepareManagedProjectProjection(program, root, directory, contract, contract.model_policy ?? {}, true, current ? undefined : {
      agent_id: contract.agent_id, candidate_source_root: contract.candidate_source_root ?? null,
      project_path: contract.harness_runtime?.project_workspace?.path ?? null,
    })
    : {}
  const project = nativeWorkspace ? projection.project_workspace_host : projectWorkingDirectory(root, contract, directory, current)
  const presets = nativeWorkspace ? projection.runtime_presets_host : prepareManagedLaunchPresets(program, root, contract, contract.model_policy ?? {}, directory)
  const unavailable = optional.filter(plugin => plugin.reason).map(plugin => plugin.path)
  const patch = unavailable.length ? disableUnavailablePlugins(
    contract.native_home?.patch_host ?? join(contract.managed, contract.patch.slice('/opt/dsh-managed/'.length)), contract.patch,
    join(managedRuntimeFileRoot(directory, contract.harness_schema_version, 'sdk'), 'profile-compat/managed-availability.patch.yml'), unavailable, root) : undefined
  return { ...contract, asset_dependencies: dependencies, optional_managed_plugins: optional,
    ...(project ? { project_workspace_host: project, ...(nativeWorkspace ? { workspace_path: '/work/project' } : {}) } : {}),
    ...(presets ? { runtime_presets_host: presets } : {}),
    ...(patch ? { runtime_managed_patch: patch } : {}) }
}

export function managedSdkPrivateMounts(program: string, root: string, contract: Json) {
  const privateFiles = join(program, 'packages/runtime/hep-business-runtime/adapter/harness-runtime.mts')
  return contract.experiment_id ? JSON.parse(execute(process.execPath, [privateFiles, '--private-files', root, contract.experiment_id],
    { env: composeProcessEnvironment(), stage: '核对 SDK 私有运行文件' }).stdout) : []
}
