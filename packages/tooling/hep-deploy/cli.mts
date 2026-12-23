import { isIP } from 'node:net'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync } from 'node:fs'
import type { Arch } from './manifest.mts'
import type { AgentPackageInput } from './agent/types.mts'
import { defaultAssetRoot, defaultUserDataRoot, expandUserPath, isHepLabRoot, resolveWorkspaceLocation, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { usage } from './cli-usage.mts'
import { DEFAULT_PLATFORM_PORT } from '../../host/hep-context/contracts/environment-schema.ts'

const REPO = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

type Options = Record<string, string | boolean | undefined>

function parse(argv: string[]): { command: string | undefined; options: Options } {
  const [command, ...rest] = argv
  const options: Options = {}
  for (let index = 0; index < rest.length; index++) {
    const value = rest[index]
    if (!value.startsWith('--')) throw new Error(`无法识别的参数：${value}`)
    const [key, inline] = value.slice(2).split('=', 2)
    if (inline !== undefined) { options[key] = inline; continue }
    const next = rest[index + 1]
    if (next && !next.startsWith('--')) { options[key] = next; index++ }
    else options[key] = true
  }
  return { command, options }
}

function text(options: Options, name: string, fallback?: string): string | undefined {
  const value = options[name]
  if (value === undefined) return fallback
  if (value === true) throw new Error(`选项 --${name} 需要值`)
  return value
}

function flag(options: Options, name: string): boolean {
  return options[name] === true || options[name] === 'true'
}

function componentOf(value: string | undefined) {
  if (value !== 'business-agents' && value !== 'harness-engineering-platform-data') {
    throw new Error('--component 必须是 business-agents 或 harness-engineering-platform-data')
  }
  return value
}

async function resolveDeclaredExtensionOptions(options: Options) {
  const aliases = Object.keys(options).flatMap(key => {
    const parsed = /^([a-z0-9][a-z0-9-]*-extension)-(artifact|base-sha256|candidate-sha256)$/.exec(key)
    return parsed ? [{ key, alias: parsed[1], field: `extension-${parsed[2]}` }] : []
  })
  if (!aliases.length) return
  const name = aliases[0].alias
  if (options['extension-id'] !== undefined || aliases.some(item => item.alias !== name || options[item.field] !== undefined)) {
    throw new Error('每次仅可使用同一组扩展更新选项')
  }
  const { workspaceExtensionForAlias } = await import('./workspace-extension-artifact.mts')
  options['extension-id'] = workspaceExtensionForAlias(resolve(text(options, 'data-root', defaultAssetRoot())!), name)
  for (const { key, field } of aliases) {
    options[field] = options[key]
    delete options[key]
  }
}

function validateOptions(command: string, options: Options): void {
  const values: Record<string, string[]> = {
    'agent-runtime-update': ['prefix', 'program-root'],
    'agent-cleanup': ['prefix'],
    'agent-preview': ['program-root', 'data-root', 'agent-id', 'source', 'arch', 'mode', 'resources-dir', 'prefix'],
    'agent-pack': ['program-root', 'data-root', 'agent-id', 'source', 'arch', 'mode', 'resources-dir', 'image-archive', 'out', 'seed-file', 'target-platform-url', 'expected-candidate-sha256', 'expected-image-id', 'expected-archive-sha256', 'evidence-dir', 'plugin-publication-snapshot'],
    'agent-prepare': ['program-root', 'data-root', 'agent-id', 'source', 'arch', 'mode', 'resources-dir', 'image-archive'],
    'agent-artifacts': ['data-root', 'source', 'mode'],
    pack: ['out', 'program-root', 'data-root', 'assets-dir', 'artifacts-dir', 'knowledge-dir', 'image-archive', 'image-tag', 'image-id', 'image-fingerprint', 'arch', 'plugin-publication-snapshot'],
    'lfx-artifact-export': ['data-root', 'composition', 'artifacts-dir'],
    'release-plan': ['program-root', 'data-root', 'environment', 'kind'],
    'release-prepare': ['program-root', 'data-root', 'environment', 'kind', 'agent-id', 'expected-image-id', 'expected-archive-sha256'],
    'docker-resources-prepare': ['arch', 'out', 'source-directory', 'buildx-out', 'buildx-source-directory', 'base-image-out', 'base-image-source-directory'],
    'lfx-prepare': ['program-root', 'arch', 'python'],
    install: ['bundle-root', 'prefix', 'data-root', 'from-prefix', 'from-data-root', 'host', 'port', 'gateway-port', 'public-url', 'overwrite', 'backup-dir', 'keep-backups', 'confirm-delete'],
    backup: ['prefix', 'data-root', 'backup-dir', 'keep-backups'],
    restore: ['from'],
    uninstall: ['prefix', 'data-root', 'backup-dir', 'keep-backups', 'confirm-delete'],
    verify: ['prefix', 'data-root', 'url'],
    'account-recover': ['program-root', 'data-root', 'username'],
    relocate: ['prefix', 'from-data-root', 'data-root', 'ssh'],
    'pack-component': ['component', 'commit', 'environment', 'out', 'program-root', 'data-root'],
    'pack-platform-update': ['release-root', 'signing-key', 'out', 'program-root', 'data-root'],
    'verify-platform-update': ['bundle-root', 'bundle', 'bundle-url', 'trusted-key', 'program-root', 'data-root'],
    'prepare-platform-update': ['bundle-root', 'bundle', 'bundle-url', 'trusted-key', 'program-root', 'data-root', 'transaction-id'],
    'apply-platform-update': ['bundle-root', 'bundle', 'bundle-url', 'trusted-key', 'program-root', 'data-root', 'transaction-id'],
    'recover-platform-update': ['transaction-id', 'program-root', 'data-root'],
    'platform-update-status': ['transaction-id', 'program-root', 'data-root'],
    'validate-component-extensions': ['program-root', 'data-root'],
    update: ['component', 'bundle', 'prefix', 'data-root', 'remote-data-root', 'ssh', 'program-root', 'cancel-prepare', 'client-artifact', 'client-base-sha256', 'mcp-manager-artifact', 'mcp-manager-base-sha256', 'business-runtime-artifact', 'business-runtime-base-sha256', 'extension-id', 'extension-artifact', 'extension-base-sha256', 'extension-candidate-sha256', 'interrupt-session-id', 'plugin-profile', 'plugin-release', 'expected-plugin-profile'],
    'mcp-migrate': ['program-root', 'data-root'],
    'runtime-image-readiness': ['program-root', 'data-root'],
    'runtime-image-list': ['program-root', 'data-root', 'environment', 'arch'],
    'runtime-image-inspect': ['program-root', 'data-root', 'environment', 'arch', 'image'],
    'runtime-image-validate': ['program-root', 'data-root', 'environment', 'arch', 'image', 'evidence'],
    'runtime-image-register': ['program-root', 'data-root', 'environment', 'arch', 'image', 'evidence'],
    'runtime-image-import': ['program-root', 'data-root', 'environment', 'arch', 'archive', 'evidence'],
    'runtime-image-select': ['program-root', 'data-root', 'environment', 'arch', 'image', 'evidence'],
    'runtime-image-sync': ['program-root', 'data-root', 'environment'],
    'runtime-image-usage': ['program-root', 'data-root', 'image-id'],
    'runtime-image-update-instance': ['program-root', 'data-root', 'environment', 'instance', 'image-id', 'image-tag', 'arch', 'fingerprint'],
    'runtime-image-rollback': ['program-root', 'data-root', 'environment', 'instance'],
    'runtime-image-prune': ['program-root', 'data-root', 'environment', 'image-ids-json'],
  }
  const flags: Record<string, string[]> = {
    'agent-runtime-update': [],
    'agent-cleanup': [],
    'agent-preview': ['update-assets'], 'agent-pack': ['current-runtime'], 'agent-prepare': [],
    pack: ['no-image', 'no-data', 'allow-dirty', 'include-working-tree', 'keep-staging'],
    'release-plan': [],
    'verify-platform-update': ['preview'],
    'docker-resources-prepare': ['offline'],
    'lfx-prepare': ['offline'],
    install: ['dry-run', 'skip-image', 'skip-prepare', 'start', 'update', 'yes', 'no-rollback', 'resume'],
    backup: ['dry-run', 'resume'],
    restore: ['dry-run'],
    uninstall: ['dry-run', 'backup', 'yes', 'resume'],
    verify: [],
    relocate: ['dry-run', 'resume', 'workspace'],
    update: ['rollback', 'dry-run', 'minimal-data', 'install-deps', 'start', 'interrupt-sessions', 'client-only', 'management-only'],
    'mcp-migrate': ['dry-run'],
    'runtime-image-prune': ['dry-run'],
    'runtime-image-update-instance': ['dry-run'],
  }
  if (!values[command]) throw new Error(`未知命令：${command}`)
  for (const [key, value] of Object.entries(options)) {
    if (['help', 'json', ...(flags[command] ?? [])].includes(key)) {
      if (value !== true && value !== 'true' && value !== 'false') throw new Error(`选项 --${key} 只能使用 true 或 false`)
    } else if (values[command].includes(key)) {
      if (typeof value !== 'string' || !value) throw new Error(`选项 --${key} 需要值`)
    } else throw new Error(`不支持的选项：--${key}`)
  }
}

function archOf(value: string | undefined): Arch {
  const arch = value || (process.arch === 'arm64' ? 'arm64' : 'amd64')
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('--arch 只能是 amd64 或 arm64')
  return arch
}

function backupCount(options: Options): number {
  const value = Number(text(options, 'keep-backups', '2'))
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('--keep-backups 必须为正整数')
  return value
}

function installPort(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--${name} 必须是 1 至 65535 的整数`)
  return port
}

function dockerResourceTargets(options: Options) {
  const targetArch = text(options, 'arch'), out = text(options, 'out')
  if (!targetArch || !out) throw new Error('docker-resources-prepare 需要 --arch amd64|arm64 和 --out')
  const arch = archOf(targetArch), source = text(options, 'source-directory')
  const buildxOut = text(options, 'buildx-out'), buildxSource = text(options, 'buildx-source-directory')
  if (buildxSource && !buildxOut) throw new Error('--buildx-source-directory 需要同时指定 --buildx-out')
  const baseOut = text(options, 'base-image-out'), baseSource = text(options, 'base-image-source-directory')
  if (baseSource && !baseOut) throw new Error('--base-image-source-directory 需要同时指定 --base-image-out')
  const output = resolve(out), builderOutput = buildxOut ? resolve(buildxOut) : undefined
  const baseOutput = baseOut ? resolve(baseOut) : undefined
  const directories = [output, builderOutput, baseOutput].filter((path): path is string => Boolean(path))
  for (let index = 0; index < directories.length; index++) for (const other of directories.slice(index + 1)) {
    const directory = directories[index]
    if (directory === other || directory.startsWith(other + sep) || other.startsWith(directory + sep)) throw new Error('Docker、Buildx 与基础镜像资源需要互不包含的专用输出目录')
  }
  return { arch, source, output, builderOutput, buildxSource, baseOutput, baseSource }
}

async function dockerResourcesCommand(options: Options, _command: string) {
  const { arch, source, output, builderOutput, buildxSource, baseOutput, baseSource } = dockerResourceTargets(options)
  const { prepareDockerResources } = await import('./docker-resources.mts')
  const controller = new AbortController(), cancel = () => controller.abort(new Error('Docker 资源准备已取消'))
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  try {
    const result = await prepareDockerResources(arch, output, { signal: controller.signal,
      sourceDirectory: source ? resolve(source) : undefined, offline: flag(options, 'offline'),
      onProgress: value => console.error(value.message) })
    let buildx
    if (builderOutput) {
      const { prepareBuildxResources } = await import('./build-host.mts')
      console.error(`正在准备并校验 linux/${arch} Buildx 资源`)
      buildx = await prepareBuildxResources(arch, builderOutput, { signal: controller.signal,
        sourceDirectory: buildxSource ? resolve(buildxSource) : undefined, offline: flag(options, 'offline') })
    }
    let baseImage
    if (baseOutput) {
      const { prepareBaseImageResources } = await import('./base-image-resources.mts')
      console.error(`正在准备并校验 linux/${arch} 固定 Node 基础镜像`)
      baseImage = await prepareBaseImageResources(REPO, arch, baseOutput, { signal: controller.signal,
        sourceDirectory: baseSource ? resolve(baseSource) : undefined, offline: flag(options, 'offline') })
    }
    console.log(JSON.stringify({ ...result, ...(buildx ? { buildx } : {}), ...(baseImage ? { baseImage } : {}) }, null, 2))
    return 0
  } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
}

async function agentRuntimeUpdateCommand(options: Options, _command: string) {
  const prefix = text(options, 'prefix'), program = resolve(text(options, 'program-root', REPO)!)
  if (!prefix) throw new Error('agent-runtime-update 需要 --prefix')
  const installed = resolve(prefix)
  const { readCurrentAgentPackage, updateAgentRuntime } = await import('./agent/runtime/update.mts')
  const manifest = readCurrentAgentPackage(installed)
  const { expectedImage, findAvailableImage, verifySharedRuntimeImage } = await import('./image.mts')
  const arch = manifest.package.arch
  const available = (identity: { id?: string; tag?: string; fingerprint?: string }) => {
    const local = findAvailableImage(identity)
    if (!local) return undefined
    const problems = verifySharedRuntimeImage(local, { id: identity.id, arch, fingerprint: identity.fingerprint ?? '' })
    if (problems.length === 0) return local
    for (const problem of problems) console.error(`hep-deploy warning: ${problem}`)
    return undefined
  }
  let expected: ReturnType<typeof expectedImage> | undefined
  try { expected = expectedImage(program, arch) }
  catch (error) { console.error(`hep-deploy warning: 当前镜像来源无法读取：${error instanceof Error ? error.message : error}`) }
  const image = (expected && available(expected)) ?? available(manifest.image)
  if (!image) throw new Error('当前主机没有可用的共享标准 Runtime 镜像，请先导入所需镜像')
  console.log(JSON.stringify(await updateAgentRuntime(installed, program, { tag: image.repoTags?.[0] ?? image.id, id: image.id, fingerprint: image.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'] ?? '' }), null, 2))
  return 0
}

async function agentCleanupCommand(options: Options, _command: string) {
  const prefix = text(options, 'prefix')
  if (!prefix) throw new Error('agent-cleanup 需要 --prefix')
  const { cleanupAgentInstallation } = await import('./agent/cleanup.mts')
  console.log(JSON.stringify(await cleanupAgentInstallation(resolve(prefix)), null, 2))
  return 0
}

async function migrateMcpCommand(options: Options, _command: string) {
  const { migrateMcp } = await import('./mcp-migrate.mts')
  const report = await migrateMcp({ programRoot: resolve(text(options, 'program-root', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!), dryRun: flag(options, 'dry-run') })
  console.log(JSON.stringify(report, null, 2))
  return report.status === 'busy' ? 1 : 0
}

async function runtimeImagesCommand(options: Options, command: string) {
  const program = resolve(text(options, 'program-root', REPO)!), requestedDataRoot = text(options, 'data-root', defaultAssetRoot())!, environment = text(options, 'environment', 'lab')!
  const dataRoot = command === 'runtime-image-readiness' ? resolveWorkspaceLocation(expandUserPath(requestedDataRoot)) : resolve(requestedDataRoot)
  const arch = text(options, 'arch') ? archOf(text(options, 'arch')) : (process.arch === 'arm64' ? 'arm64' : 'amd64') as Arch
  const image = text(options, 'image')
  const { runtimeImageReadiness, listRuntimeImages, inspectRuntimeImage, registerRuntimeImage, importRuntimeImage, selectRuntimeImage, synchronizeRuntimeImageReferences, runtimeImageUsage, updateRuntimeInstance, rollbackRuntimeInstance, pruneRuntimeImages } = await import('./runtime-image.mts')
  const required = (key: string) => {
    const value = text(options, key)
    if (!value) throw new Error(`${command} 需要 --${key}`)
    return value
  }
  let result: unknown
  switch (command) {
    case 'runtime-image-readiness': result = await runtimeImageReadiness(program, dataRoot); break
    case 'runtime-image-list': result = listRuntimeImages(program, dataRoot, environment, arch); break
    case 'runtime-image-inspect':
    case 'runtime-image-validate': result = inspectRuntimeImage(program, dataRoot, required('image'), environment, arch, text(options, 'evidence')); break
    case 'runtime-image-register':
      result = registerRuntimeImage(program, dataRoot, image ?? '', environment, arch, text(options, 'evidence')); break
    case 'runtime-image-import':
      result = importRuntimeImage(program, dataRoot, resolve(required('archive')), environment, arch, text(options, 'evidence')); break
    case 'runtime-image-select':
      result = await selectRuntimeImage(program, dataRoot, required('image'), environment, arch, text(options, 'evidence')); break
    case 'runtime-image-sync': result = await synchronizeRuntimeImageReferences(program, dataRoot, environment); break
    case 'runtime-image-usage': result = await runtimeImageUsage(dataRoot, required('image-id'), program); break
    case 'runtime-image-update-instance':
      result = await updateRuntimeInstance(program, dataRoot, required('instance'), {
        id: required('image-id'), tag: text(options, 'image-tag'), fingerprint: text(options, 'image-fingerprint'), arch,
      }, environment, flag(options, 'dry-run')); break
    case 'runtime-image-rollback':
      result = await rollbackRuntimeInstance(program, dataRoot, required('instance'), environment); break
    case 'runtime-image-prune': {
      const ids = text(options, 'image-ids-json')
      result = await pruneRuntimeImages(dataRoot, environment, flag(options, 'dry-run'), ids === undefined ? undefined : JSON.parse(ids), program)
      break
    }
    default: throw Error(`未知的 Runtime 镜像操作：${command}`)
  }
  console.log(JSON.stringify(result, null, 2))
  return 0
}

async function validateExtensionsCommand(options: Options, _command: string) {
  const { validateAppliedDataExtensions } = await import('./component-update.mts')
  const result = validateAppliedDataExtensions(resolve(text(options, 'program-root', REPO)!), resolve(text(options, 'data-root', defaultAssetRoot())!))
  console.log(JSON.stringify(result ?? null))
  return 0
}

async function packComponentCommand(options: Options, _command: string) {
  const component = componentOf(text(options, 'component'))
  const commit = text(options, 'commit'), environment = text(options, 'environment'), out = text(options, 'out')
  if (!commit || !environment || !out) throw new Error('pack-component 需要 --commit、--environment 和 --out')
  const { packComponent } = await import('./component-update.mts')
  const report = await packComponent({ component, commit, environment, out: resolve(out),
    programRoot: resolve(text(options, 'program-root', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!) })
  console.log(JSON.stringify(report, null, 2))
  return 0
}

async function updateComponentCommand(options: Options, _command: string) {
  const component = componentOf(text(options, 'component'))
  const bundle = text(options, 'bundle'), rollback = flag(options, 'rollback')
  for (const key of Object.keys(options)) {
    if (!['component', 'bundle', 'rollback', 'prefix', 'dry-run', 'json'].includes(key)) throw new Error(`组件更新不适用 --${key}`)
  }
  if (Boolean(bundle) === rollback) throw new Error('组件更新需指定 --bundle 或 --rollback 之一')
  const { resolveFullInstallationTargets } = await import('./workspace.mts')
  const { prefix } = resolveFullInstallationTargets({ prefix: text(options, 'prefix') })
  const { updateComponent } = await import('./component-update.mts')
  const report = await updateComponent({ component, prefix, bundle: bundle && resolve(bundle), dryRun: flag(options, 'dry-run'), rollback })
  console.log(JSON.stringify(report, null, 2))
  return 0
}

function platformUpdateWorkspace(options: Options) {
  return { programRoot: resolve(text(options, 'program-root', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!) }
}

async function packPlatformUpdateCommand(options: Options) {
  const releaseRoot = text(options, 'release-root'), signingKey = text(options, 'signing-key'), out = text(options, 'out')
  if (!releaseRoot || !signingKey || !out) throw new Error('pack-platform-update 需要 --release-root、--signing-key 和 --out')
  const { packPlatformUpdate } = await import('./platform-update-pack.mts')
  console.log(JSON.stringify(packPlatformUpdate({ releaseRoot, signingKey, out, ...platformUpdateWorkspace(options) }), null, 2))
  return 0
}

function platformUpdateInput(options: Options) {
  const root = text(options, 'bundle-root'), archive = text(options, 'bundle'), key = text(options, 'trusted-key')
  const url = text(options, 'bundle-url')
  if ([root, archive, url].filter(Boolean).length !== 1 || !key) {
    throw new Error('平台独立升级须指定一种制品来源及 --trusted-key')
  }
  const source = root ? { root } : archive ? { archive } : { url: url! }
  return { source, key }
}

async function verifyPlatformUpdateCommand(options: Options) {
  const { source, key } = platformUpdateInput(options)
  const { programRoot, dataRoot } = platformUpdateWorkspace(options)
  const { verifyPlatformUpdateMedia } = await import('./platform-update-media.mts')
  const report = await verifyPlatformUpdateMedia(source, key, programRoot, dataRoot, flag(options, 'preview'))
  console.log(JSON.stringify(report, null, 2))
  return 'preview' in report && report.preview.status === 'conflict' ? 2 : 0
}

async function preparePlatformUpdateCommand(options: Options) {
  const { source, key } = platformUpdateInput(options)
  const { preparePlatformUpdate } = await import('./platform-update-plan.mts')
  const report = await preparePlatformUpdate(source, key, platformUpdateWorkspace(options), text(options, 'transaction-id'))
  console.log(JSON.stringify(report, null, 2))
  return report.status === 'preflight-passed' ? 0 : 2
}

async function platformUpdateStatusCommand(options: Options) {
  const id = text(options, 'transaction-id')
  if (!id) throw new Error('platform-update-status 需要 --transaction-id')
  const { readPlatformUpdatePlan } = await import('./platform-update-plan.mts')
  console.log(JSON.stringify(readPlatformUpdatePlan(id, platformUpdateWorkspace(options)), null, 2))
  return 0
}

async function activatePlatformUpdateCommand(options: Options, command: string) {
  const id = text(options, 'transaction-id')
  if (!id) throw new Error(`${command} 需要 --transaction-id`)
  const roots = platformUpdateWorkspace(options)
  const { applyPlatformUpdate, recoverPlatformUpdate } = await import('./platform-update-apply.mts')
  if (command === 'recover-platform-update') {
    console.log(JSON.stringify(await recoverPlatformUpdate(roots, id), null, 2))
  } else {
    const { source, key } = platformUpdateInput(options)
    console.log(JSON.stringify(await applyPlatformUpdate(source, key, roots, id), null, 2))
  }
  return 0
}

function updateArtifactOptions(options: Options) {
  const prepared = (['client', 'mcp-manager', 'business-runtime'] as const).flatMap(scope => {
    const path = text(options, `${scope}-artifact`), baseSha256 = text(options, `${scope}-base-sha256`)
    if (!!path !== !!baseSha256) throw new Error(`--${scope}-artifact 和 --${scope}-base-sha256 须同时指定`)
    return path && baseSha256 ? [{ scope, path, baseSha256 }] : []
  })
  const extensionId = text(options, 'extension-id'), extensionPath = text(options, 'extension-artifact')
  const extensionBase = text(options, 'extension-base-sha256'), candidateSha256 = text(options, 'extension-candidate-sha256')
  const interruptSessionId = text(options, 'interrupt-session-id')
  if ([extensionId, extensionPath, extensionBase, candidateSha256].some(value => value !== undefined) && (!extensionId || !extensionPath || !extensionBase || !candidateSha256)) {
    throw new Error('--extension-id、--extension-artifact、--extension-base-sha256 和 --extension-candidate-sha256 须同时指定')
  }
  const extensionArtifact = extensionId && extensionPath && extensionBase && candidateSha256
    ? { scope: 'extension' as const, extensionId, path: extensionPath, baseSha256: extensionBase, candidateSha256 } : undefined
  if (interruptSessionId !== undefined && !extensionArtifact) throw new Error('--interrupt-session-id 仅适用于定向扩展更新')
  if (prepared.length + Number(!!extensionArtifact) > 1) throw new Error('每次只能更新一个指定制品')
  const preparedArtifact = extensionArtifact ?? prepared[0]
  return { preparedArtifact, interruptSessionId }
}

function hostPluginUpdateOptions(options: Options) {
  const role = text(options, 'plugin-profile'), release = text(options, 'plugin-release'), expected = text(options, 'expected-plugin-profile')
  if (role === undefined && release === undefined && expected === undefined) return undefined
  if ((role !== 'platform' && role !== 'management') || !release) {
    throw new Error('--plugin-profile platform|management 与 --plugin-release SHA256|none 须同时指定')
  }
  if (!flag(options, 'dry-run') && !expected) throw new Error('应用宿主插件前须先预览并提供 --expected-plugin-profile')
  return { role, release, expected } as const
}

async function updateRemoteInstallation(options: Options, artifact: ReturnType<typeof updateArtifactOptions>['preparedArtifact'], hostPlugin: boolean) {
  for (const name of ['interrupt-sessions', 'client-only', 'management-only']) {
    if (flag(options, name)) throw new Error(`--${name} 仅适用于当前本机源码平台`)
  }
  if (artifact) throw new Error(`--${artifact.scope}-artifact 仅适用于当前本机源码平台`)
  if (hostPlugin) throw new Error('--plugin-profile 仅适用于当前本机受管平台')
  const prefix = text(options, 'prefix'), dataRoot = text(options, 'remote-data-root'), ssh = text(options, 'ssh')
  if (!prefix || !dataRoot) throw new Error('update 需要 --prefix 和 --remote-data-root')
  const { updateRemote } = await import('./remote-update.mts')
  return updateRemote(ssh, { prefix, dataRoot, dryRun: flag(options, 'dry-run'), minimalData: flag(options, 'minimal-data'), installDeps: flag(options, 'install-deps'), start: flag(options, 'start'), cancelPrepare: text(options, 'cancel-prepare') === undefined ? undefined : Number(text(options, 'cancel-prepare')) }, resolve(text(options, 'program-root', REPO)!), resolve(text(options, 'data-root', defaultAssetRoot())!))
}

async function updateInstallationCommand(options: Options, _command: string) {
  const { preparedArtifact, interruptSessionId } = updateArtifactOptions(options)
  const hostPluginProfile = hostPluginUpdateOptions(options)
  if (['ssh', 'prefix', 'remote-data-root', 'minimal-data', 'install-deps', 'start', 'cancel-prepare'].some(key => options[key] !== undefined)) {
    return updateRemoteInstallation(options, preparedArtifact, Boolean(hostPluginProfile))
  }
  const { updatePlatform, platformUpdateServices } = await import('./update.mts')
  const input = { programRoot: resolve(text(options, 'program-root', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!),
    dryRun: flag(options, 'dry-run'), interruptSessions: flag(options, 'interrupt-sessions'), clientOnly: flag(options, 'client-only'),
    managementOnly: flag(options, 'management-only'), preparedArtifact, interruptSessionId }
  const report = hostPluginProfile
    ? await (await import('./update-published-plugins.mts')).updatePublishedHostPlugins(input, platformUpdateServices, hostPluginProfile)
    : await updatePlatform(input)
  console.log(JSON.stringify(report, null, 2))
  return report.status === 'busy' ? 1 : 0
}

async function prepareLfxCommand(options: Options, command: string) {
  const { prepareBuildEnvironment } = await import('./build/build-env.mts')
  const arch = text(options, 'arch', process.arch === 'arm64' ? 'arm64' : 'amd64')
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('LFX 架构必须为 amd64 或 arm64')
  if (flag(options, 'offline')) process.env.HEP_OFFLINE = '1'
  await prepareBuildEnvironment(command, resolve(text(options, 'program-root', REPO)!))
  const { prepareLfxRuntime } = await import('./prepare.mts')
  const result = await prepareLfxRuntime({ programRoot: resolve(text(options, 'program-root', REPO)!), arch, python: text(options, 'python'), offline: flag(options, 'offline') })
  console.log(JSON.stringify(result))
  return 0
}

async function relocateInstallationCommand(options: Options, _command: string) {
  const prefix = text(options, 'prefix'), fromDataRoot = text(options, 'from-data-root'), ssh = text(options, 'ssh')
  if (flag(options, 'workspace')) {
    if (ssh || fromDataRoot || text(options, 'data-root')) throw new Error('--workspace 使用目录合同推导新旧根，仅支持本机迁移')
    const { relocateSourceWorkspace } = await import('./workspace-layout-relocation.mts')
    const result = await relocateSourceWorkspace({ prefix: prefix ?? REPO, dryRun: flag(options, 'dry-run'), resume: flag(options, 'resume') })
    console.log(JSON.stringify(result, null, 2))
    return result.status === 'blocked' ? 2 : 0
  }
  if (!prefix || !fromDataRoot) throw new Error('relocate 需要 --prefix 和 --from-data-root')
  const dataRoot = text(options, 'data-root', ssh ? undefined : defaultUserDataRoot())
  if (!dataRoot || ![prefix, fromDataRoot, dataRoot].every(path => path.startsWith('/'))) throw new Error('迁移路径须为绝对路径；SSH 执行须显式指定远端 --data-root')
  const input = { prefix, fromDataRoot, dataRoot, dryRun: flag(options, 'dry-run'), resume: flag(options, 'resume') }
  const { relocate, relocateRemote } = await import('./relocate.mts')
  if (ssh) return relocateRemote(ssh, input)
  console.log(JSON.stringify(await relocate(input), null, 2))
  return 0
}

async function exportAgentArtifactsCommand(options: Options, _command: string) {
  const source = text(options, 'source'), mode = text(options, 'mode')
  if (!source?.startsWith('business:') || (mode !== 'publish' && mode !== 'prepare')) throw new Error('agent-artifacts 需要 --source business:<智能体ID> 与 --mode publish|prepare')
  const { syncBusinessArtifacts } = await import('./agent/artifact-groups.mts')
  console.log(JSON.stringify(syncBusinessArtifacts(resolve(text(options, 'data-root', defaultAssetRoot())!), source, mode), null, 2))
  return 0
}

async function agentPreviewCommand(input: AgentPackageInput, options: Options, prefix?: string) {
  const { previewAgentPackage } = await import('@harness-engineering-platform/hep-deploy/agent-pack')
  const preview = previewAgentPackage(input)
  if (flag(options, 'update-assets')) {
    if (!prefix) throw new Error('--update-assets 需要 --prefix')
    const { inspectAgentSnapshot } = await import('./agent/snapshot.mts')
    const { refreshAgentAssets } = await import('./agent/runtime/assets.mts')
    const { expectedImage } = await import('./image.mts')
    console.log(JSON.stringify(refreshAgentAssets(resolve(prefix), input.programRoot, inspectAgentSnapshot(input), input.arch, expectedImage(input.programRoot, input.arch).tag), null, 2))
    return 0
  }
  if (prefix) {
    const { refreshAgentPreview } = await import('./agent/runtime/index.mts')
    await refreshAgentPreview(resolve(prefix), input.programRoot, preview)
  }
  console.log(JSON.stringify({ ...preview, ...(prefix ? { runtimeRefreshed: resolve(prefix), restartRequired: true } : {}) }, null, 2))
  return 0
}

async function deploymentSeedForCommand(input: AgentPackageInput, options: Options, signal: AbortSignal) {
  const seedFile = text(options, 'seed-file'), target = text(options, 'target-platform-url')
  if (seedFile && target !== undefined) throw new Error('--seed-file 是完整连接种子，不能与 --target-platform-url 同时使用')
  let seed
  if (seedFile) {
    try { seed = JSON.parse(readFileSync(resolve(seedFile), 'utf8')) }
    catch { throw new Error('连接配置种子无法读取或不是有效 JSON') }
  } else {
    const { createDeploymentSeed } = await import('@harness-engineering-platform/hep-deploy/agent-project-seed')
    const { readBusinessDefault } = await import('../../host/hep-context/contracts/business-default.ts')
    const { platformGroupUrl } = await import('../../host/hep-mcp/contracts/platform-links.ts')
    const { validatePlatformEntryUrl } = await import('../../host/hep-context/contracts/platform-entry.ts')
    const targetEntry = target === undefined ? undefined : validatePlatformEntryUrl(input.assetRoot, target)
    const project = createDeploymentSeed(input.assetRoot, async () => {
      const defaults = readBusinessDefault(input.assetRoot, REPO)
      return { policy: { patch: [], default: defaults.default }, environment: {} }
    }, id => platformGroupUrl(input.assetRoot, id, input.programRoot), { targetEntry, programRoot: input.programRoot })
    const projected = await project({ agent_id: input.agentId, experiment_id: input.experimentId }, signal)
    seed = projected.seed
    for (const notice of projected.notices) console.error(`agent-pack: ${notice}`)
    console.error('agent-pack: 已收集当前业务 MCP 配置；自定义模型连接可通过 --seed-file 携带，或安装后使用 ./dsh-dev configure 重新配置。')
  }
  return seed
}

async function agentPackageCommand(options: Options, command: string) {
  const { prepareBuildEnvironment } = await import('./build/build-env.mts')
  const agentId = text(options, 'agent-id'), source = text(options, 'source')
  if (!agentId || !source?.startsWith('business:')) throw new Error('独立包需要 --agent-id 和 --source business:<智能体ID>[@<Git tag 或 commit>]')
  const mode = text(options, 'mode', 'online')
  if (mode !== 'online' && mode !== 'offline') throw new Error('--mode 只能是 online 或 offline')
  const assetRoot = resolve(text(options, 'data-root', defaultAssetRoot())!)
  const requestedArch = text(options, 'arch')
  const prefix = command === 'agent-preview' ? text(options, 'prefix') : undefined
  const arch = requestedArch === undefined ? undefined : archOf(requestedArch)
  const currentRuntime = flag(options, 'current-runtime')
  const { platformAgentArch, prepareAgentResources, selectAgentRuntime } = await import('@harness-engineering-platform/hep-deploy/agent-prepare')
  const input: AgentPackageInput = {
    programRoot: resolve(text(options, 'program-root', REPO)!), assetRoot,
    agentId, experimentId: source, arch: prefix || currentRuntime ? archOf(arch) : platformAgentArch(assetRoot, arch), mode,
    resourcesDir: text(options, 'resources-dir'), out: text(options, 'out'), expectedCandidateSha256: text(options, 'expected-candidate-sha256'),
    expectedImageId: text(options, 'expected-image-id'), expectedArchiveSha256: text(options, 'expected-archive-sha256'), currentRuntime,
    evidenceDir: text(options, 'evidence-dir'), imageArchive: text(options, 'image-archive'),
    pluginPublicationSnapshot: text(options, 'plugin-publication-snapshot'),
  }
  const offline = mode === 'offline' || process.env.HEP_OFFLINE === '1'
  if (command !== 'agent-pack' && !offline) await prepareBuildEnvironment(command, input.programRoot)
  if (command === 'agent-preview') return agentPreviewCommand(input, options, prefix)
  const controller = new AbortController()
  const cancel = () => controller.abort(new Error('独立运行包操作已取消'))
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  const hooks = { signal: controller.signal, offline, onProgress: (value: any) => console.error(JSON.stringify({ type: 'agent-deployment-progress', ...value })) }
  try {
    if (command === 'agent-prepare') {
      const result = await prepareAgentResources(input, hooks)
      const { prepareDockerResources } = await import('./docker-resources.mts')
      const hostResources = workspaceLocalPath(input.programRoot, 'docker-resources', input.arch)
      await prepareDockerResources(input.arch, hostResources, hooks)
      console.log(JSON.stringify({ resourcesDir: result.resourcesDir, arch: result.manifest.arch, image: result.manifest.image }, null, 2))
      return 0
    }
    const seed = await deploymentSeedForCommand(input, options, controller.signal)
    const { packAgent } = await import('@harness-engineering-platform/hep-deploy/agent-pack')
    const result = await packAgent({ ...input, seed }, hooks)
    console.log(JSON.stringify({ archive: result.archive, size: result.size, sha256: result.sha256,
      agentId, experimentId: input.experimentId, arch: input.arch, mode: input.mode }, null, 2))
    return 0
  } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
}

type CliReleasePlan = ReturnType<typeof import('./release-config.mts').releasePlan>
async function prepareReleaseResources(programRoot: string, dataRoot: string, kind: string,
  plan: CliReleasePlan, options: Options, agentId?: string) {
  const { prepareRuntimeImage, preparePlatformResources, prepareBrowserTools } = await import('./prepare.mts')
  const controller = new AbortController(), cancel = () => controller.abort(new Error('资源准备已取消'))
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
  try {
    const hooks = { signal: controller.signal, offline: process.env.HEP_OFFLINE === '1', onProgress: (value: any) => console.error(value.message) }
    const { prepareAgentResources, prepareRegisteredAgentRelease } = await import('./agent/prepare.mts')
    if (kind === 'agent') {
      await prepareRegisteredAgentRelease({ programRoot, assetRoot: dataRoot, arch: plan.arch, agentId: agentId!,
        experimentId: 'business:' + agentId, mode: plan.agent.mode, imageArchive: plan.agent.imageArchive,
        expectedImageId: text(options, 'expected-image-id') ?? plan.image.id,
        expectedArchiveSha256: text(options, 'expected-archive-sha256') ?? ('archiveSha256' in plan.image ? plan.image.archiveSha256 : undefined),
      }, { ...hooks, offline: hooks.offline || plan.agent.mode === 'offline' })
    } else {
      const shared = await prepareRuntimeImage(programRoot, plan.arch, plan.platform.imageArchive, undefined, hooks, dataRoot)
      if (kind === 'all') {
        const { resourcesDir, mode, platformUrl } = plan.agent
        await prepareAgentResources({ programRoot, assetRoot: dataRoot, arch: plan.arch, agentId: agentId!,
          experimentId: 'business:' + agentId, resourcesDir, mode, platformUrl,
          currentRuntime: true, imageArchive: plan.platform.imageArchive, expectedImageId: shared.id }, hooks)
      }
      await prepareBrowserTools(programRoot, plan.arch, hooks)
      await preparePlatformResources({ programRoot, dataRoot, ...plan.platform, arch: plan.arch, imageId: shared.id }, hooks)
    }
    if (kind !== 'platform') {
      const { prepareDockerResources } = await import('./docker-resources.mts')
      const hostResources = workspaceLocalPath(programRoot, 'docker-resources', plan.arch)
      await prepareDockerResources(plan.arch, hostResources, { ...hooks, offline: hooks.offline || plan.agent.mode === 'offline' })
    }
  } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
}

async function releaseCommand(options: Options, command: string) {
  const { prepareBuildEnvironment } = await import('./build/build-env.mts')
  const environment = text(options, 'environment')
  if (!environment) throw Error('release-plan 需要 --environment')
  const programRoot = resolve(text(options, 'program-root', REPO)!), dataRoot = resolve(text(options, 'data-root', defaultAssetRoot())!)
  const kind = text(options, 'kind', 'platform'), agentId = text(options, 'agent-id')
  if (!['platform', 'agent', 'all'].includes(kind!)) throw new Error('--kind 只能是 platform、agent 或 all')
  if (command === 'release-prepare' && kind !== 'platform' && !agentId) throw new Error('独立包需要 --agent-id')
  const { assertAgentResourceLayout, assertPlatformResourceLayout, releasePlan } = await import('./release-config.mts')
  if (command === 'release-plan') {
    console.log(JSON.stringify(releasePlan(programRoot, dataRoot, environment, { registeredAgent: kind === 'agent' }), null, 2))
    return 0
  }
  const { businessAgentsRoot } = await import('../../host/hep-context/contracts/workspace.ts')
  const { readBusinessAssetContract, verifyBusinessAssetCatalog } = await import('@harness-engineering-platform/hep-assets/business-asset-contract')
  const business = businessAgentsRoot(dataRoot)
  const workspace = isHepLabRoot(dirname(programRoot))
  if (readBusinessAssetContract(business) || workspace) verifyBusinessAssetCatalog(business)
  const plan = releasePlan(programRoot, dataRoot, environment, { registeredAgent: kind === 'agent' })
  if (kind === 'all') assertAgentResourceLayout(plan)
  if (kind !== 'agent') assertPlatformResourceLayout(plan)
  if (kind !== 'agent' && workspace) {
    const { verifyWorkspaceBusinessArtifacts } = await import('./workspace-artifacts.mts')
    const { verifyFrozenCompositionSources } = await import('./frozen-compositions.mts')
    verifyWorkspaceBusinessArtifacts(business, dataRoot)
    verifyFrozenCompositionSources(dataRoot)
  }
  if (kind !== 'agent' || plan.agent.mode !== 'offline' && process.env.HEP_OFFLINE !== '1') {
    await prepareBuildEnvironment(command, programRoot)
  }
  await prepareReleaseResources(programRoot, dataRoot, kind!, plan, options, agentId)
  console.log(JSON.stringify(releasePlan(programRoot, dataRoot, environment, { registeredAgent: kind === 'agent' }), null, 2))
  return 0
}

async function exportLfxArtifactCommand(options: Options, _command: string) {
  const id = text(options, 'composition')
  if (!id) throw new Error('lfx-artifact-export 需要 --composition')
  const { exportFrozenCompositionSource } = await import('./frozen-compositions.mts')
  const artifacts = text(options, 'artifacts-dir')
  const result = exportFrozenCompositionSource(resolve(text(options, 'data-root', defaultAssetRoot())!), id, artifacts && resolve(artifacts))
  console.log(JSON.stringify(result, null, 2))
  return 0
}

async function packPlatformCommand(options: Options, command: string) {
  const { prepareBuildDependencies, prepareBuildEnvironment } = await import('./build/build-env.mts')
  const arch = archOf(text(options, 'arch'))
  const programRoot = resolve(text(options, 'program-root', REPO)!)
  const includeImage = !flag(options, 'no-image')
  if (includeImage) await prepareBuildEnvironment(command, programRoot)
  else await prepareBuildDependencies(programRoot)
  const { pack } = await import('./pack.mts')
  const result = pack({
    programRoot,
    out: resolve(text(options, 'out', join(REPO, 'dist')) as string),
    dataRoot: text(options, 'data-root', defaultAssetRoot()),
    assetsDir: text(options, 'assets-dir'),
    artifactsDir: text(options, 'artifacts-dir'),
    knowledgeDir: text(options, 'knowledge-dir'),
    pluginPublicationSnapshot: text(options, 'plugin-publication-snapshot'),
    imageArchive: text(options, 'image-archive'),
    imageTag: text(options, 'image-tag'),
    imageId: text(options, 'image-id'),
    imageFingerprint: text(options, 'image-fingerprint'),
    includeImage,
    includeData: !flag(options, 'no-data'),
    allowDirty: flag(options, 'allow-dirty'),
    includeWorkingTree: flag(options, 'include-working-tree'),
    keepStaging: flag(options, 'keep-staging'),
    arch,
  })
  console.log(JSON.stringify(result, null, 2))
  return 0
}

async function verifyInstallationCommand(options: Options, _command: string) {
  const { verifyDeployment } = await import('./verify.mts')
  const prefix = text(options, 'prefix', REPO) as string
  const dataRoot = text(options, 'data-root', defaultAssetRoot()) as string
  const report = await verifyDeployment({ prefix, dataRoot, url: text(options, 'url') })
  if (flag(options, 'json')) console.log(JSON.stringify(report, null, 2))
  else for (const check of report.checks) console.log(`${check.status === 'ok' ? 'OK' : 'WARN'} ${check.id}: ${check.detail}`)
  if (!flag(options, 'json') && !report.onlineVerified) console.log('未完成在线工作区核验；请指定实际平台 --url')
  return 0
}

async function installationMaintenanceCommand(options: Options, command: string) {
  const { backupInstallation, restoreInstallation, uninstallInstallation } = await import('./installation-engine.mts')
  const { withInstallationReportOutput } = await import('./fsutil.mts')
  if (command === 'restore') {
    const source = text(options, 'from')
    if (!source) throw new Error('restore 需要 --from <备份目录>')
    const report = await withInstallationReportOutput(true, () => restoreInstallation(source, flag(options, 'dry-run')))
    console.log(JSON.stringify(report, null, 2))
    return 0
  }
  const input = {
    prefix: resolve(text(options, 'prefix', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!),
    dryRun: flag(options, 'dry-run'), backupDir: text(options, 'backup-dir'), keepBackups: backupCount(options),
    yes: flag(options, 'yes'), confirmDelete: text(options, 'confirm-delete'), resume: flag(options, 'resume'),
  }
  const report = await withInstallationReportOutput(true, () => command === 'backup'
    ? backupInstallation(input) : uninstallInstallation({ ...input, backup: flag(options, 'backup') }))
  console.log(JSON.stringify(report, null, 2))
  return 0
}

function printInstalledImage(report: Awaited<ReturnType<typeof import('./installation-engine.mts').installDeployment>>) {
  if (report.image && (report.status === 'planned' || report.image.loaded || report.image.reused)) {
    const action = report.status === 'planned' ? '计划使用' : report.image.loaded ? '已导入' : '已复用'
    const selection = report.image.selected ? '，已设为新建实例的默认镜像' : ''
    console.log(`标准 Runtime 镜像：${action} ${report.image.tag ?? report.image.id ?? ''}${selection}`)
  }
}

function printInstallResult(report: Awaited<ReturnType<typeof import('./installation-engine.mts').installDeployment>>, byJson: boolean) {
  if (byJson) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`状态：${report.status}`)
  if (report.transaction) console.log(`安装事务 ${report.transaction.id} 当前阶段 ${report.transaction.stage}`)
  console.log(`程序：${report.prefix}`)
  console.log(`数据根：${report.dataRoot}`)
  console.log(`架构：${report.arch}`)
  if (report.backups) console.log(`原安装备份：${JSON.stringify(report.backups)}`)
  if ('backup' in report && report.backup) console.log(`安装备份：${report.backup}`)
  if ('plan' in report && report.plan) console.log(JSON.stringify(report.plan, null, 2))
  if (Object.keys(report.runtime).length) console.log(`运行时：${JSON.stringify(report.runtime)}`)
  console.log(`自启动：${report.autostart}`)
  printInstalledImage(report)
  if (report.rewritten.length) console.log(`路径已重写：${report.rewritten.length} 个文件`)
  if (report.oldReferences.length) console.warn(`仍存在旧路径引用：${report.oldReferences.length} 处`)
  if (report.pendingInstances.length) console.warn(`待重建实例：${report.pendingInstances.join(', ')}`)
  for (const warning of report.warnings.filter(message => !report.image?.reused || message !== '复用主机上现有的所选 Runtime 镜像；未重复导入归档')) console.warn(`警告：${warning}`)
  if (report.sensitive) console.warn('安装包包含敏感数据根；请限制分发范围。')
}

function validateInstallHost(host: string | undefined) {
  if (!host) return
  if (isIP(host) !== 4 || Number(host.split('.')[0]) >= 224) throw new Error('--host 必须是 IPv4 地址')
}

function installNetworkOptions(options: Options) {
  const host = text(options, 'host')
  validateInstallHost(host)
  for (const option of ['port', 'gateway-port', 'public-url']) {
    if (text(options, option) && !host) throw new Error(`--${option} 需要同时指定 --host`)
  }
  const port = text(options, 'port'), gatewayPort = text(options, 'gateway-port')
  return {
    host,
    port: port === undefined ? undefined : installPort(port, 'port', DEFAULT_PLATFORM_PORT),
    gatewayPort: gatewayPort ? installPort(gatewayPort, 'gateway-port', 0) : undefined,
    publicUrl: text(options, 'public-url'),
  }
}

async function installCommand(options: Options, _command: string) {
  const { installDeployment } = await import('./installation-engine.mts')
  const { withInstallationReportOutput } = await import('./fsutil.mts')
  const bundleRoot = text(options, 'bundle-root')
  if (!bundleRoot) throw new Error('install 需要 --bundle-root（install.sh 会自动传入）')
  const network = installNetworkOptions(options)
  const { resolveFullInstallationTargets } = await import('./workspace.mts')
  const { readManifest } = await import('./manifest.mts')
  const { bundlePaths } = await import('./bundle-layout.mts')
  const version = readManifest(join(bundleRoot, bundlePaths.manifest)).workspace?.directoryLayoutVersion
  const { prefix, dataRoot } = resolveFullInstallationTargets({ prefix: text(options, 'prefix'), dataRoot: text(options, 'data-root'),
    directoryLayoutVersion: version })
  const fromPrefix = text(options, 'from-prefix'), fromDataRoot = text(options, 'from-data-root')
  if (Boolean(fromPrefix) !== Boolean(fromDataRoot) || fromPrefix && !flag(options, 'update')) {
    throw new Error('--from-prefix 和 --from-data-root 须与 --update 一同指定')
  }
  const overwrite = text(options, 'overwrite')
  if (overwrite !== undefined && overwrite !== 'ask' && overwrite !== 'backup' && overwrite !== 'purge') throw new Error('--overwrite 必须为 ask、backup 或 purge')
  const json = flag(options, 'json')
  const report = await withInstallationReportOutput(json, () => installDeployment({
    bundleRoot: resolve(bundleRoot),
    prefix,
    dataRoot,
    canonical: true,
    fromPrefix, fromDataRoot,
    ...network,
    skipImage: flag(options, 'skip-image'),
    skipPrepare: flag(options, 'skip-prepare'),
    start: flag(options, 'start'),
    dryRun: flag(options, 'dry-run'),
    json,
    update: flag(options, 'update'), overwrite, yes: flag(options, 'yes'),
    backupDir: text(options, 'backup-dir'), keepBackups: backupCount(options), confirmDelete: text(options, 'confirm-delete'),
    noRollback: flag(options, 'no-rollback'), resume: flag(options, 'resume'),
  }))
  printInstallResult(report, json)
  return 0
}

const deploymentCommands: Readonly<Record<string, (options: Options, command: string) => Promise<number>>> = {
  'docker-resources-prepare': dockerResourcesCommand,
  'agent-runtime-update': agentRuntimeUpdateCommand,
  'agent-cleanup': agentCleanupCommand,
  'mcp-migrate': migrateMcpCommand,
  'validate-component-extensions': validateExtensionsCommand,
  'pack-component': packComponentCommand,
  'pack-platform-update': packPlatformUpdateCommand,
  'verify-platform-update': verifyPlatformUpdateCommand,
  'prepare-platform-update': preparePlatformUpdateCommand,
  'apply-platform-update': activatePlatformUpdateCommand,
  'recover-platform-update': activatePlatformUpdateCommand,
  'platform-update-status': platformUpdateStatusCommand,
  'account-recover': async options => (await import('./account-recovery.mts')).accountRecoveryCommand(
    resolve(text(options, 'data-root', defaultAssetRoot())!), text(options, 'username'), resolve(text(options, 'program-root', REPO)!)),
  'update': updateInstallationCommand,
  'lfx-prepare': prepareLfxCommand,
  'relocate': relocateInstallationCommand,
  'agent-artifacts': exportAgentArtifactsCommand,
  'agent-preview': agentPackageCommand,
  'agent-pack': agentPackageCommand,
  'agent-prepare': agentPackageCommand,
  'release-plan': releaseCommand,
  'release-prepare': releaseCommand,
  'lfx-artifact-export': exportLfxArtifactCommand,
  'pack': packPlatformCommand,
  'verify': verifyInstallationCommand,
  'backup': installationMaintenanceCommand,
  'restore': installationMaintenanceCommand,
  'uninstall': installationMaintenanceCommand,
  'install': installCommand,
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  try {
    const { command, options } = parse(argv)
    if (!command || command === '--help' || flag(options, 'help')) { console.log(usage); return 0 }
    if (command === 'update') await resolveDeclaredExtensionOptions(options)
    validateOptions(command, options)
    if (command.startsWith('runtime-image-')) return await runtimeImagesCommand(options, command)
    if (command === 'update' && (options.component !== undefined || options.bundle !== undefined || options.rollback !== undefined)) {
      if (['plugin-profile', 'plugin-release', 'expected-plugin-profile'].some(option => options[option] !== undefined)) {
        throw new Error('宿主插件批次须单独更新')
      }
      return await updateComponentCommand(options, command)
    }
    if (Object.hasOwn(deploymentCommands, command)) return await deploymentCommands[command](options, command)
    throw new Error(`未知命令：${command}`)
  } catch (error) {
    console.error(`dsh-deploy: ${error instanceof Error ? error.message : String(error)}`)
    return typeof error === 'object' && error && 'exitCode' in error && error.exitCode === 2 ? 2 : 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
