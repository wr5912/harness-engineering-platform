import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { writeAppliedPlatform } from './applied-platform-prepare.mts'
import { requireLayout, requirePlatformLayout, splitWorkspaceForData } from '../../../host/hep-context/contracts/directory-layout.ts'
import { runtimeRequire } from '../../../host/hep-context/contracts/dsh-runtime.ts'
import { executablePath, runtimeEnvironment, type RuntimeRequest } from '../../../host/hep-context/contracts/runtime-environment.ts'
import { workspaceExtensionPaths, type WorkspaceExtensionPaths } from '../extensions/entries.mts'
import { migrateNativeProfileReferences } from '../native-profile-references.mts'
import { defaultAssetRoot, defaultProgramRoot, workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import { lfxRuntimeDirectory } from '../../../host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { applyCodexRetirement, CodexYamlUnavailable, planCodexRetirement } from './codex-retirement.mts'
import { authoredManagerRoots, dshExecutable, inspectManagementArtifacts, managerWorkspaceDescriptor,
  profileName, selectedManagerHome, type WorkspaceDescriptor } from './manager-context.mts'
import { overlayName, preparedHostPluginPins, profileSourcesName } from './management-projection.mts'
import { managementHostBundleInputs, managementHostLink } from './management-host-bundle.mts'
import { linkProfile, linkProgramAsset } from './program-links.mts'
import { installedDshCli, installedDshRoot, platformKnowledgeDirectory } from '../bundle-layout.mts'
import { isSubpath } from '../fsutil.mts'
import { renderProfile } from './rendered-profile.mts'
import { runtimeDsh } from './runtime-dsh.mts'
import type { HostPluginPins } from './published-plugin-profile.mts'

const profileTemplates = ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml'] as const
const packageSources = ['packages/runtime/hep-business-runtime/adapter/source.lock.json', 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml', 'packages/tooling/hep-deploy/platform-support/profile/package.json']
const deployEntry = 'packages/tooling/hep-deploy/cli.mts'
const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() === true
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const stringifySource = (value: unknown) => JSON.stringify(value, null, 2)
  .replace(/[\u007f-\uffff]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')) + '\n'
type BuiltExtension = { id: string; output: string }
type ResolvedExtension = WorkspaceExtensionPaths & { output: string }
type ProfileExtension = Pick<ResolvedExtension, 'id' | 'output'>

interface PrepareContext extends RuntimeRequest {
  env: NodeJS.ProcessEnv
  node: string
  profile: string
}

interface PrepareOptions { offline: boolean; usePrebuilt: boolean; buildOnly: boolean; nativePnpm?: string }

export function prepareContext(programRoot: string, dataRoot: string, env: NodeJS.ProcessEnv = process.env): PrepareContext {
  const home = selectedManagerHome(dataRoot, env)
  return { programRoot, dataRoot, home, profile: join(home, 'profiles', profileName), env,
    ...authoredManagerRoots(dataRoot, env), applied: false,
    node: env.HEP_NODE || env.HARNESS_NODE || process.execPath,
    python: env.HEP_PYTHON || env.HARNESS_PYTHON || '' }
}

function runBuildStep(label: string, command: string, args: string[], options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'> = {}) {
  const umask = process.umask(0o022)
  try {
    const result = spawnSync(command, args, { ...options, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (result.error) throw new Error(`${label}无法执行：${result.error.message}；平台 Profile 未更新。`)
    if (result.status === 0) return result.stdout
    process.stderr.write(redactText(result.stdout + result.stderr))
    const detail = [result.stderr, result.stdout].flatMap(stream => stream.split(/\r?\n/).reverse())
      .find(line => /\[ERR_|error|failed|失败|无法/i.test(line) && !/password|token|secret|api.?key|sk-/i.test(line))
    const reason = detail ? '：' + detail.trim().replace(/\s+/g, ' ').slice(0, 300) : ''
    throw new Error(`${label}失败（退出码 ${result.status ?? result.signal}）${reason}；平台 Profile 未更新。`)
  } finally { process.umask(umask) }
}

function verifyNativeProfileInputs(context: PrepareContext) {
  const { programRoot, home, profile } = context
  const executable = dshExecutable(context.env)
  runtimeDsh(programRoot, executable, 'preflight')
  const version = runtimeDsh(programRoot, executable, 'probe', runtimeEnvironment(context, context.env))
  const versioned = existsSync(join(home, '.git'))
  if (versioned) {
    const manifest = join(profile, 'package.json')
    managementHostLink(programRoot, isFile(manifest) ? readFileSync(manifest, 'utf8') : undefined, false)
  }
  return { executable, version, versioned }
}

function extensionDeclaration(workspace: WorkspaceDescriptor) {
  return workspace.extensions === undefined ? [] : workspace.extensions
}

function resolvedExtensions(context: PrepareContext, workspace: WorkspaceDescriptor, records?: BuiltExtension[]): ResolvedExtension[] {
  const { programRoot, dataRoot, profile } = context
  return workspaceExtensionPaths(programRoot, dataRoot, extensionDeclaration(workspace), records === undefined
    ? { sourcesFile: join(profile, profileSourcesName) } : { records }) as ResolvedExtension[]
}

function loadTemplate(programRoot: string, name: typeof profileTemplates[number]) {
  const file = join(programRoot, 'packages/tooling/hep-deploy/platform-support/profile', name)
  try { return readFileSync(file, 'utf8') }
  catch { throw new Error(`缺少平台 Profile 模板：${file}`) }
}

function managementExecutionPlugins(programRoot: string, environment: NodeJS.ProcessEnv) {
  const executable = dshExecutable(environment)
  const installed = executable === join(programRoot, installedDshCli) ? realpathSync(join(programRoot, installedDshRoot)) : undefined
  const resolve = (name: string) => {
    const file = runtimeRequire(name, executable).resolve(name)
    if (installed && !isSubpath(installed, realpathSync(file))) throw new Error(`管理执行依赖须位于目标已装 DSH：${name}`)
    return file
  }
  const host = resolve('@deepseek-ai/dsh-exec-host')
  const policy = resolve('@deepseek-ai/dsh-exec-host-policy')
  const store = '@deepseek-ai/dsh-session-store'
  if (createRequire(policy).resolve(store) !== resolve(store)) {
    throw new Error('管理执行策略必须与原生 DSH 共用同一会话存储模块。')
  }
  return { host, policy }
}

function rendered(programRoot: string, dataRoot: string, extensions: ProfileExtension[], manifestPath?: string,
  targetProgramRoot = programRoot, environment = process.env) {
  const templates = Object.fromEntries(profileTemplates.map(name => [name, loadTemplate(programRoot, name)])) as Record<typeof profileTemplates[number], string>
  const knowledge = join(dataRoot, platformKnowledgeDirectory, 'index.json')
  return renderProfile({ templates,
    webserverPath: join(targetProgramRoot, 'apps/web/dsh-adapter/lib/platform-webserver.mjs'),
    managementExecutionPlugins: splitWorkspaceForData(dataRoot) && managementExecutionPlugins(targetProgramRoot, environment),
    extensions: extensions.map(({ id, output }) => ({ id, path: join(output, 'plugin.js') })),
    knowledgeIndex: isFile(knowledge) ? knowledge : null,
    manifestSource: manifestPath === undefined ? undefined : existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : null,
  })
}

export function renderPreparedProfile(programRoot: string, dataRoot: string, environment: NodeJS.ProcessEnv) {
  const context = prepareContext(programRoot, dataRoot, environment)
  const { version } = verifyNativeProfileInputs(context)
  const extensions = resolvedExtensions(context, managerWorkspaceDescriptor(dataRoot))
  return { home: context.home, overlay: rendered(programRoot, dataRoot, extensions, undefined, programRoot, environment)[overlayName], extensions, version }
}

export function renderPreparedProfileProjection(programRoot: string, dataRoot: string, version: string | null,
  outputs: BuiltExtension[], extensions: ProfileExtension[], targetProgramRoot = programRoot, publishedPlugins?: HostPluginPins,
  environment = process.env) {
  const overlay = rendered(programRoot, dataRoot, extensions, undefined, targetProgramRoot, environment)[overlayName]
  return { overlay, sources: profileSources(programRoot, version, outputs, overlay, publishedPlugins) }
}

export function synchronizeRuntimeImageReferences(context: PrepareContext) {
  const { programRoot, dataRoot, node, env } = context
  let docker: string
  try { docker = executablePath('docker', env) } catch { return }
  const available = spawnSync(docker, ['info', '--format', '{{.ServerVersion}}'], { env, timeout: 10_000 })
  if (available.error) {
    console.error(`警告：Runtime 镜像引用登记未完成：${available.error.message}`)
    return
  }
  if (available.status !== 0) return
  const runtimeEnv = runtimeEnvironment(context, env)
  const result = spawnSync(node, [join(programRoot, deployEntry), 'runtime-image-sync',
    '--program-root', programRoot, '--data-root', dataRoot], { env: runtimeEnv, encoding: 'utf8', timeout: 120_000 })
  if (result.error || result.status !== 0) {
    const reason = result.error?.message || result.stderr.trim() || result.stdout.trim()
    console.error(`警告：Runtime 镜像引用登记未完成：${redactText(reason)}`)
    return
  }
  try {
    const reference = JSON.parse(result.stdout)
    for (const warning of reference.warnings ?? []) console.error(`警告：${redactText(String(warning))}`)
  } catch { console.error('警告：Runtime 镜像引用登记未完成：回执格式无效。') }
}

function sourceBuild(context: PrepareContext, offline: boolean): BuiltExtension[] {
  const { programRoot, dataRoot, node, env } = context
  const result = spawnSync(node, [join(programRoot, 'packages/tooling/hep-deploy/build/source-build.mts'), ...(offline ? ['--offline'] : [])], {
    env: runtimeEnvironment(context, { ...env, HEP_ROOT: programRoot, HEP_DATA_ROOT: dataRoot }),
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.error || result.status !== 0) throw new Error('源码构建未完成；平台 Profile 未更新。')
  const outputs = JSON.parse(result.stdout) as BuiltExtension[]
  inspectManagementArtifacts(programRoot)
  if (isFile(join(dataRoot, 'workspace.json'))) resolvedExtensions(context, managerWorkspaceDescriptor(dataRoot), outputs)
  return outputs
}

function migrateStore(context: PrepareContext, executable: string, options: PrepareOptions) {
  const { programRoot, node, env, profile } = context
  const stdout = runBuildStep('管理助手 Profile 迁移', node, [join(programRoot, 'packages/tooling/hep-deploy/profile/native-store.mts'),
    executable, profile, options.nativePnpm ?? '', ...(options.offline ? ['--offline'] : [])], { env })
  const receipt = JSON.parse(stdout)
  if (receipt.message) console.log(receipt.message)
  return receipt.preserveManifest === true
}

function prepareDependencies(context: PrepareContext, options: PrepareOptions, versioned: boolean, migrated: boolean) {
  if (!versioned) return
  if (options.offline) { console.log('离线模式：使用已安装的 Profile 依赖。'); return }
  if (migrated) return
  const pnpm = options.nativePnpm || context.env.HEP_PNPM || executablePath('pnpm', context.env)
  const tools = join(context.programRoot, 'packages/tooling/hep-deploy/platform-support/bin')
  const path = (context.env.PATH ?? '').split(delimiter).filter(entry => entry && entry !== tools)
  const env = runtimeEnvironment(context, { ...context.env, HEP_PNPM: pnpm, PATH: [tools, ...path].join(delimiter),
    npm_config_manage_package_manager_versions: 'false' })
  const lock = isFile(join(context.profile, 'pnpm-lock.yaml')) ? '--frozen-lockfile' : '--no-frozen-lockfile'
  console.log('安装管理助手 Profile 依赖…')
  runBuildStep('管理助手 Profile 依赖安装', pnpm, ['install', lock], { cwd: context.profile, env })
}

function prepareLfx(context: PrepareContext, offline: boolean) {
  const { programRoot, node, env } = context
  if (!isFile(join(lfxRuntimeDirectory(programRoot), 'requirements.txt'))) return
  runBuildStep('LFX 运行环境准备', node, [join(programRoot, deployEntry), 'lfx-prepare', '--program-root', programRoot,
    ...(offline ? ['--offline'] : [])], { env })
}

function installedExtensions(context: PrepareContext, manifest: { workspace?: unknown; extensions?: BuiltExtension[] }) {
  const { programRoot, dataRoot, node, env } = context
  const projection = workspaceLocalPath(programRoot, 'applied-components.json')
  if (manifest.workspace && isFile(projection)) {
    const result = spawnSync(node, [join(programRoot, deployEntry), 'validate-component-extensions',
      '--program-root', programRoot, '--data-root', dataRoot], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
    if (result.error || result.status !== 0) throw new Error('已应用的数据扩展制品校验失败。')
    const prepared = JSON.parse(result.stdout)
    if (prepared !== null) return { outputs: prepared.extensions as BuiltExtension[], generation: prepared.generation as string }
  }
  return { outputs: manifest.extensions ?? [], generation: undefined }
}

function applyProfile(context: PrepareContext, files: Partial<ReturnType<typeof renderProfile>>, extensions: ResolvedExtension[]) {
  const { programRoot, dataRoot, profile, node, env } = context
  for (const extension of extensions) linkProgramAsset(programRoot, join(extension.output, 'node_modules'), 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  mkdirSync(profile, { recursive: true })
  const patch = join(profile, 'cordis.patch.yml')
  if (!existsSync(patch)) writeFileSync(patch, '[]\n')
  const mcp = spawnSync(node, [join(programRoot, 'packages/tooling/hep-deploy/mcp-store-prepare.mts'), dataRoot, profile], { env, encoding: 'utf8' })
  if (mcp.error || mcp.status !== 0) throw new Error(mcp.stderr?.trim() || 'MCP 单文件配置准备失败。')
  linkProfile(programRoot, profile, { manifestSource: files['package.json'] })
  migrateNativeProfileReferences(profile, dataRoot)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(profile, name), content)
}

function profileSources(programRoot: string, version: string | null, outputs: BuiltExtension[], overlay: string, publishedPlugins?: HostPluginPins) {
  const hash = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
  const inputs = Object.fromEntries(packageSources.map(path => join(programRoot, path)).filter(isFile)
    .map(path => [relative(programRoot, path), hash(path)]))
  const overlaySha256 = createHash('sha256').update(overlay).digest('hex')
  return stringifySource({ schemaVersion: 1, dshVersion: version, extensions: outputs,
    inputs: { ...inputs, ...managementHostBundleInputs(programRoot) }, overlaySha256, ...(publishedPlugins && { publishedPlugins }) })
}

export function preparePlatform(context: PrepareContext, options: PrepareOptions) {
  if (options.usePrebuilt && options.buildOnly) throw new Error('--use-prebuilt 和 --build-only 不能同时使用。')
  if (options.offline) context = { ...context, env: { ...context.env, HEP_OFFLINE: '1' } }
  if (options.buildOnly) { sourceBuild(context, options.offline); return }
  const { programRoot, dataRoot, home, profile, managerRoot, businessRoot } = context
  const layout = requirePlatformLayout(programRoot, dataRoot, home)
  requireLayout(layout)
  managementHostBundleInputs(programRoot)
  const workspace = managerWorkspaceDescriptor(dataRoot)
  const { executable, version, versioned } = verifyNativeProfileInputs(context)
  const migrated = migrateStore(context, executable, options)
  let compiled: BuiltExtension[] | undefined
  try { applyCodexRetirement(planCodexRetirement(home), dataRoot) }
  catch (error) {
    if (!(error instanceof CodexYamlUnavailable) || options.offline || options.usePrebuilt) throw error
    compiled = sourceBuild(context, false)
    applyCodexRetirement(planCodexRetirement(home), dataRoot)
  }
  prepareLfx(context, options.offline)
  const preserveManifest = versioned || migrated
  workspaceExtensionPaths(programRoot, dataRoot, extensionDeclaration(workspace))
  const files = rendered(programRoot, dataRoot, [], preserveManifest ? undefined : join(profile, 'package.json'), programRoot, context.env)
  prepareDependencies(context, options, versioned, migrated)
  const installation = workspaceLocalPath(programRoot, 'installation.json')
  const manifest = isFile(installation) ? readJson(installation) : {}
  const selected = options.usePrebuilt ? installedExtensions(context, manifest) : { outputs: compiled ?? sourceBuild(context, options.offline), generation: undefined }
  if (options.usePrebuilt) inspectManagementArtifacts(programRoot)
  const extensions = resolvedExtensions(context, workspace, selected.outputs)
  if (options.usePrebuilt) console.log('使用随包编译产物，配置平台 Profile 与链接。')
  const { overlay, sources } = renderPreparedProfileProjection(programRoot, dataRoot, version, selected.outputs, extensions, programRoot,
    preparedHostPluginPins(profile), context.env)
  files[overlayName] = overlay
  applyProfile(context, preserveManifest ? { [overlayName]: files[overlayName] } : files, extensions)
  writeFileSync(join(profile, profileSourcesName), sources)
  synchronizeRuntimeImageReferences(context)
  if (manifest.workspace && manifest.data) writeAppliedPlatform(programRoot, dataRoot, { managerRoot, businessRoot, extensions, generation: selected.generation })
  console.log(`平台准备完成：DSH ${version} (${executable})\nProfile：${profile}\n启动：./packages/tooling/hep-deploy/platform-support/dsh-platform start`)
}

if (import.meta.main) {
  try {
    const [action, ...args] = process.argv.slice(2)
    if (action !== 'prepare') throw new Error('使用 prepare.mts prepare [--offline] [--build-only | --use-prebuilt]')
    const { values } = parseArgs({ args, options: {
      offline: { type: 'boolean' }, 'use-prebuilt': { type: 'boolean' }, 'build-only': { type: 'boolean' }, 'native-pnpm': { type: 'string' },
    } })
    preparePlatform(prepareContext(defaultProgramRoot(), defaultAssetRoot()), { offline: values.offline === true,
      usePrebuilt: values['use-prebuilt'] === true, buildOnly: values['build-only'] === true, nativePnpm: values['native-pnpm'] })
  } catch (error) {
    process.stderr.write(`dsh-platform: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 78
  }
}
