import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { assertTemporaryFile } from '../../../host/hep-context/contracts/directory-layout.ts'
import { allocateCommandScratch, allocateTaskTemporaryDirectory } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { execute } from './instance-execution.mts'
import { managedInstanceCommandArgs } from './managed-instance-cli.mts'
import { managedInstanceDataRoot } from './managed-instance-target.mts'
import { managedSdkPrivateMounts, prepareManagedSdkProjection, projectManagedSdkEnvironment } from './managed-sdk-projection.mts'
import { bindManagedSdkTarget, ensureSdkContainerStopped, verifyManagedSdkImage } from './managed-sdk-target.mts'
import { assertDirectModelAvailable, modelPolicyPatch, modelPolicySummary, readModelPolicy } from './run-record-policy.mts'
import { readHostSdkInput } from './sdk-input.mts'
import { prepareManagedSdkControl, readManagedSdkControl } from './sdk-managed-control.mts'
import { managedSdkRegistration } from './managed-sdk-registration.mts'
import { isSdkDirectoryRead } from './sdk-task.mts'
import { resolveSource } from './source-contract.mts'

const program = resolve(import.meta.dirname, '../../../..')
const help = '用法：hep instance [--repo 数据根] sdk-run --source 来源 --instance 实例 --input-file JSON [--model-policy JSON]\n在标准容器中通过官方 TypeScript SDK 执行输入。'
type RecordValue = Record<string, any>

function sdkArguments(argv: string[]) {
  const { repo, args } = managedInstanceCommandArgs(argv, 'sdk-run', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { values } = parseArgs({ args, options: {
    source: { type: 'string' }, instance: { type: 'string' }, 'input-file': { type: 'string' }, 'model-policy': { type: 'string' },
  } })
  const required = ['source', 'instance', 'input-file'] as const
  const missing = required.filter(option => values[option] === undefined)
  if (missing.length) throw new Error('缺少必填参数：' + missing.map(option => '--' + option).join('、'))
  return { repo, source: values.source!, name: values.instance!, input: values['input-file']!, modelPolicy: values['model-policy'] }
}

function cancelled(signal: AbortSignal) {
  const marker = process.env.HARNESS_SDK_STOP_FILE
  return signal.aborted || Boolean(marker && existsSync(marker))
}

function checkpoint(signal: AbortSignal) {
  if (cancelled(signal)) throw new Error('SDK 准备已停止，尚未启动 Runtime')
}

function sdkModelPatch(contract: RecordValue, policy: RecordValue) {
  const tool = realpathSync(join(import.meta.dirname, 'business.ts'))
  const { stdout } = execute(process.execPath, [tool, '--capabilities', contract.managed],
    { env: composeProcessEnvironment(), stage: '读取 SDK 来源的模型连接声明' })
  return modelPolicyPatch(policy, JSON.parse(stdout).localModelRoutes)
}

async function handOffSdk(launch: string, values: NodeJS.ProcessEnv, signal: AbortSignal) {
  const env = composeProcessEnvironment(values)
  if (process.env.HARNESS_SDK_STOP_FILE) env.HARNESS_SDK_STOP_FILE = process.env.HARNESS_SDK_STOP_FILE
  else delete env.HARNESS_SDK_STOP_FILE
  const child = spawn(process.execPath, [join(import.meta.dirname, 'sdk-instance.mts'), launch], { env, stdio: 'inherit' })
  const forward = () => child.kill(signal.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM')
  signal.addEventListener('abort', forward, { once: true })
  if (signal.aborted) forward()
  try {
    const [code] = await once(child, 'close')
    return typeof code === 'number' && code >= 0 ? code : 1
  } finally { signal.removeEventListener('abort', forward) }
}

function resolveSdkSource(root: string, options: NonNullable<ReturnType<typeof sdkArguments>>) {
  const source = resolveSource(options.source, { repo: root })
  if (source.variant_id && !source.source_ref) throw new Error('变体实例须使用已冻结的 Git 提交')
  if (source.profile !== 'sdk') throw new Error('sdk-run 仅接受声明 profile: sdk 的版本')
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(options.name)) throw new Error('实例名必须是小写 kebab-case')
  return source
}

async function prepareAndRunSdk(root: string, options: NonNullable<ReturnType<typeof sdkArguments>>, signal: AbortSignal) {
  checkpoint(signal)
  const source = resolveSdkSource(root, options)
  const input = readHostSdkInput(options.input)
  const operationId = process.env.HARNESS_SDK_OPERATION_ID || randomBytes(16).toString('hex')
  const channel = readManagedSdkControl(root, program, options.name, operationId, process.env.HARNESS_SDK_CONTROL_FILE)
  if (channel && isSdkDirectoryRead(input)) throw new Error('受控 SDK 尚未装配目录操作授权')
  checkpoint(signal)
  const bound = await bindManagedSdkTarget(program, root, options.name, source, signal, { hasControl: Boolean(channel) })
  let hostTemporary: ReturnType<typeof allocateCommandScratch> | undefined
  let taskTemporary: ReturnType<typeof allocateTaskTemporaryDirectory> | undefined
  try {
    const sdkControl = channel && await prepareManagedSdkControl(root, program, source, bound.manifest, channel)
    await ensureSdkContainerStopped(bound.project, signal)
    const policy = readModelPolicy(root, source.agent_id, options.modelPolicy, { contract: source })
    assertDirectModelAvailable(source, policy)
    if (!isDeepStrictEqual(source.harness_runtime ?? null, policy.harness_runtime ?? null)) {
      throw new Error('SDK Harness 运行声明与平台模型投影不一致，请重新预览')
    }
    const withPolicy = { ...source, model_policy: policy }
    const variables = projectManagedSdkEnvironment(root, withPolicy)
    const image = verifyManagedSdkImage(program, root, source, bound.manifest, signal)
    checkpoint(signal)
    const pinned = { ...withPolicy, image: { ...source.image, local_image_tag: image.image_tag, image_id: image.image_id,
      build_fingerprint: image.image_build_fingerprint, platform: image.platform } }
    const contract = prepareManagedSdkProjection(program, root, bound.directory, pinned, image.image_id, bound.manifest)
    checkpoint(signal)
    const controlRoot = dirname(program)
    if (contract.harness_schema_version === '3.0') {
      if (!contract.project_workspace_host) throw new Error('原生 SDK 缺少持久任务工作区')
      hostTemporary = allocateCommandScratch(controlRoot, root)
      const workspace = relative(controlRoot, contract.project_workspace_host)
      taskTemporary = allocateTaskTemporaryDirectory(controlRoot, workspace + '/.tmp', 'workspace', process.pid, { uid: 1000, gid: 1000 })
    }
    const privateDirectory = hostTemporary?.path
    const launch = privateDirectory ? assertTemporaryFile(controlRoot, relative(controlRoot, join(privateDirectory, 'sdk-launch.json')))
      : join(bound.directory, 'sdk-launch.json')
    const launchData = JSON.stringify({
      target: bound.directory, name: options.name, project: bound.project, homeDirectory: bound.home,
      reuseHome: Boolean(bound.manifest && bound.manifest.sdk_registration_pending !== true),
      contract, identity: image, manifest: { ...managedSdkRegistration(root, options.name, bound, contract),
        image_tag: image.image_tag, image_id: image.image_id, image_build_fingerprint: image.image_build_fingerprint,
        sdk_operation_id: operationId, model_policy: modelPolicySummary(contract.model_policy),
        ...(sdkControl ? { business_control: sdkControl.registration } : {}) }, input,
      ...(sdkControl ? { sdkControl: sdkControl.projection } : {}),
      ...(privateDirectory && taskTemporary ? { privateDirectory, taskTemporaryDirectory: taskTemporary.path } : {}),
      selection: policy.default ?? policy.resolved_model_bindings?.main ?? null, environmentNames: variables.names,
      dependencyMounts: managedSdkPrivateMounts(program, root, contract),
      modelPatch: sdkModelPatch(contract, policy),
      modelRuntime: join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-runtime.js'), modelBinding: join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js'),
    })
    if (privateDirectory) writeFileSync(launch, launchData, { mode: 0o600, flag: 'wx' })
    else atomicWrite(root, launch, launchData, 0o600)
    checkpoint(signal)
    return await handOffSdk(launch, variables.values, signal)
  } finally {
    try {
      try { hostTemporary?.close() }
      finally { taskTemporary?.close() }
    } finally { bound.release() }
  }
}

async function main() {
  let options: ReturnType<typeof sdkArguments>
  try { options = sdkArguments(process.argv.slice(2)) }
  catch (error) { console.error('dsh-dev: ' + (error as Error).message); return 2 }
  if (!options) { console.log(help); return 0 }
  const controller = new AbortController()
  const terminate = () => controller.abort('SIGTERM')
  const interrupt = () => controller.abort('SIGINT')
  process.on('SIGTERM', terminate); process.on('SIGINT', interrupt)
  try { return await prepareAndRunSdk(managedInstanceDataRoot(options.repo), options, controller.signal) }
  catch (error) {
    const stopped = cancelled(controller.signal)
    if (!stopped) console.error('dsh-dev failed: ' + redactInstanceText((error as Error).message))
    console.log(JSON.stringify({ type: 'result', profile: 'sdk', status: stopped ? 'stopped' : 'failed', name: options.name,
      runtime_started: false, message: stopped ? 'SDK 准备已停止，尚未启动 Runtime'
        : 'SDK 执行准备失败，请核对来源、输入、镜像和模型设置；具体原因见错误信息' }))
    return 1
  } finally { process.off('SIGTERM', terminate); process.off('SIGINT', interrupt) }
}

if (import.meta.main) process.exitCode = await main()
