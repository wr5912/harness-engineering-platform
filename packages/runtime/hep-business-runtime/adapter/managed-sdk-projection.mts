import { join } from 'node:path'
import { deploymentRuntimeEnvironment } from '@harness-engineering-platform/hep-deploy/deployment-environment'
import { withoutPlatformInjectedModelCredential } from '../../../host/hep-context/contracts/model-credential.ts'
import { managedPluginDependencies } from './evaluation-execution-plugins.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { execute } from './instance-execution.mts'
import { prepareManagedProjectProjection } from './managed-project-projection.mts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { launchAssetDependencies } from './managed-launch-dependencies.mts'
import { disableUnavailablePlugins } from './managed-plugins.mts'
import { requiredEnvNames, sourceOptionalEnvNames } from './run-record-policy.mts'

type Json = Record<string, any>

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

export function prepareManagedSdkProjection(program: string, root: string, directory: string, contract: Json, image: string): Json {
  const dependencies = launchAssetDependencies(root, contract, image)
  if (!dependencies) throw new Error('SDK 启动缺少已解析的业务依赖来源')
  const optional = managedPluginDependencies(contract, image)
  const { project_workspace_host: project, runtime_presets_host: presets } =
    prepareManagedProjectProjection(program, root, directory, contract, contract.model_policy ?? {}, true)
  const unavailable = optional.filter(plugin => plugin.reason).map(plugin => plugin.path)
  const patch = unavailable.length ? disableUnavailablePlugins(
    contract.native_home?.patch_host ?? join(contract.managed, contract.patch.slice('/opt/dsh-managed/'.length)), contract.patch,
    join(managedRuntimeFileRoot(directory, contract.harness_schema_version, 'sdk'), 'profile-compat/managed-availability.patch.yml'), unavailable, root) : undefined
  return { ...contract, asset_dependencies: dependencies, optional_managed_plugins: optional,
    ...(project ? { project_workspace_host: project, workspace_path: '/work/project' } : {}),
    ...(presets ? { runtime_presets_host: presets } : {}),
    ...(patch ? { runtime_managed_patch: patch } : {}) }
}

export function managedSdkPrivateMounts(program: string, root: string, contract: Json) {
  const privateFiles = join(program, 'packages/runtime/hep-business-runtime/adapter/harness-runtime.mts')
  return contract.experiment_id ? JSON.parse(execute(process.execPath, [privateFiles, '--private-files', root, contract.experiment_id],
    { env: composeProcessEnvironment(), stage: '核对 SDK 私有运行文件' }).stdout) : []
}
