import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { programIoEntry } from '../../host/hep-context/contracts/program-io.ts'

export const cliApplicationEntries = ['apps/cli/hep', 'apps/cli/hep.mts', 'apps/cli/package.json', 'apps/cli/retired-instance.mts'] as const
const cliDataReconcile = 'apps/cli/data-reconcile.mts'
const retiredDataImports = ['apps/cli/data-import.mts', 'packages/tooling/hep-deploy/platform-support/store/audit-import-cli.mts', 'packages/tooling/hep-deploy/platform-support/store/instance-import-cli.mts'] as const
const cliAgentEntries = ['apps/cli/agent.mts', 'apps/cli/agent-management.mts'] as const
const retiredAgentEntries = ['packages/tooling/hep-deploy/platform-support/plugin/src/agents/cli.ts', 'packages/tooling/hep-deploy/platform-support/plugin/src/agents/index.ts'] as const
const managerTaskContract = './contracts/manager-task-files.ts'
const retiredTaskEntries = ['platform/task-files.mts', 'platform/manager-task-paths.mts'] as const
const retiredMcpEntries = ['platform/mcp-cli.mts'] as const
const retiredCutoverEntries = ['packages/tooling/hep-deploy/platform-support/store/cutover-cli.mts'] as const
const retiredBacklogEntries = ['packages/tooling/hep-deploy/platform-support/store/runtime-audit-backlog-cli.mts', 'packages/tooling/hep-deploy/platform-support/store/runtime-audit-backlog.mts'] as const
const retiredGcEntries = ['gc.mts', 'gc-docker.mts', 'gc-audit.mts', 'gc-references.mts'].map(file => `packages/tooling/hep-deploy/platform-support/store/${file}`)
const currentDatabaseEntry = 'apps/cli/db.mts'
const legacyDatabaseEntry = 'packages/tooling/hep-deploy/platform-support/store/cli.mts'
export type CliApplicationLayout = 'apps-cli-v1' | 'apps-cli-v2'

export const deployToolDirectory = 'packages/tooling/hep-deploy'
export const legacyDeployToolDirectory = 'platform/deploy'
export const deployToolLayout = 'tooling-deploy-v1'
export const installedToolBin = '.hep/toolchain/installed/bin'
export { installedGitDirectory } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
export const installedDshRoot = '.hep/toolchain/installed/dsh'
export const installedDshCli = installedDshRoot + '/apps/cli/lib/bin.js'
export const platformKnowledgeDirectory = '.hep/state/artifacts/knowledge/offline'

export function deployToolDirectoryForManifest(manifest: { schemaVersion: number; package: { deployLayout?: unknown } }): string {
  if (manifest.schemaVersion !== 1) throw new Error('无法识别部署工具的安装清单版本')
  if (manifest.package.deployLayout === deployToolLayout) return deployToolDirectory
  if (manifest.package.deployLayout === undefined) return legacyDeployToolDirectory
  throw new Error('安装清单的部署工具布局无效')
}

export function platformLifecycleEntry(program: string): string {
  const root = realpathSync(program)
  const descriptor = join(root, deployToolDirectory, 'package.json')
  const current = join(root, deployToolDirectory, 'platform-lifecycle.mts')
  const historical = join(root, 'platform/lifecycle.mts')
  const info = (path: string) => lstatSync(path, { throwIfNoEntry: false })
  const manifest = info(descriptor)
  if (manifest && (!manifest.isFile() || realpathSync(descriptor) !== descriptor)) throw new Error('目标程序的部署工具声明须为实体文件')
  const metadata = manifest ? JSON.parse(readFileSync(descriptor, 'utf8')) : {}
  const declared = metadata?.exports?.['./platform-lifecycle']
  const modern = declared !== undefined || Boolean(info(current) || info(join(root, 'apps/cli/platform.mts')))
  if (modern && (metadata?.name !== '@harness-engineering-platform/hep-deploy'
    || declared !== './platform-lifecycle.mts' || info(historical))) {
    throw new Error('目标程序的生命周期入口声明无效或同时含旧实现')
  }
  const source = modern ? current : historical
  if (!info(source)?.isFile() || realpathSync(source) !== source) throw new Error('目标程序缺少生命周期入口实体文件')
  return source
}

export function programDeployLayout(program: string, allowLegacy = false): typeof deployToolLayout | undefined {
  function readProfilePrepareSource(exports: Record<string, unknown> | undefined) {
    const directory = join(program, deployToolDirectory, 'profile')
    const legacy = join(program, 'packages/tooling/hep-deploy/platform-support/profile/prepare.mts')
    const info = (path: string) => lstatSync(path, { throwIfNoEntry: false })
    const selected = exports?.['./profile-prepare']
    if (selected === undefined && !info(directory)) return info(legacy)?.isFile() ? readFileSync(legacy, 'utf8') : ''
    const files = ['prepare.mts', 'applied-platform-prepare.mts', 'codex-retirement.mts', 'manager-context.mts',
      'native-store.mts', 'native-store-system.mts', 'program-links.mts', 'rendered-profile.mts', 'runtime-dsh.mts']
    if (selected !== './profile/prepare.mts' || !info(directory)?.isDirectory()
      || exports?.['./applied-platform-prepare'] !== './profile/applied-platform-prepare.mts'
      || !files.every(file => info(join(directory, file))?.isFile())) {
      throw new Error('平台 Profile 准备入口缺件或声明无效')
    }
    if (info(join(program, 'platform/applied-platform-prepare.mts'))
      || files.some(file => info(join(program, 'packages/tooling/hep-deploy/platform-support/profile', file)))) {
      throw new Error('平台 Profile 准备同时含旧实现')
    }
    return readFileSync(join(directory, 'prepare.mts'), 'utf8')
  }

  function checkNativeProfileReferenceLayout(prepareSource: string, profileExport: unknown) {
    const entry = join(deployToolDirectory, 'native-profile-references.mts')
    const routesMigration = prepareSource.includes(entry) || prepareSource.includes("'../native-profile-references.mts'")
    const tool = lstatSync(join(program, entry), { throwIfNoEntry: false })
    if (!routesMigration && !tool && profileExport === undefined) return
    if (!routesMigration || profileExport !== './native-profile-references.mts' || !tool?.isFile()
      || lstatSync(join(program, 'platform/native-profile-references.mts'), { throwIfNoEntry: false })) {
      throw new Error('原生 Profile 引用迁移入口缺件、声明无效或同时含旧实现')
    }
  }

  function checkBuildLayout(exports: Record<string, unknown> | undefined) {
    const directory = join(program, deployToolDirectory, 'build')
    const info = (path: string) => lstatSync(path, { throwIfNoEntry: false })
    const names = ['build-env', 'build-npm', 'pnpm-lock', 'source-build']
    if (!info(directory) && names.every(name => exports?.[`./${name}`] === undefined)) return
    if (!info(directory)?.isDirectory() || names.some(name => exports?.[`./${name}`] !== `./build/${name}.mts`
      || !info(join(directory, `${name}.mts`))?.isFile())) throw new Error('部署构建工具缺件或声明无效')
    if (info(join(program, 'platform/build-env.mts')) || info(join(program, 'platform/source-build.mts'))) {
      throw new Error('部署构建工具同时含旧实现')
    }
  }

  function checkWorkspaceExtensionLayout(entry: unknown) {
    const path = join(program, deployToolDirectory, 'extensions/entries.mts')
    const info = (path: string) => lstatSync(path, { throwIfNoEntry: false })
    if (entry === undefined && !info(path)) return
    if (entry !== './extensions/entries.mts' || !info(path)?.isFile()
      || realpathSync(path) !== join(realpathSync(program), deployToolDirectory, 'extensions/entries.mts')
      || ['entries.mts', 'entries.json'].some(file => info(join(program, 'platform/extensions', file)))) {
      throw new Error('部署工作区扩展入口缺件、声明无效或同时含旧入口')
    }
  }

  const current = join(program, deployToolDirectory)
  const legacy = join(program, legacyDeployToolDirectory)
  const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true
  const currentInfo = lstatSync(current, { throwIfNoEntry: false })
  if (currentInfo) {
    if (lstatSync(legacy, { throwIfNoEntry: false }) || !currentInfo.isDirectory() ||
      !['cli.mts', 'install.sh', 'package.json'].every(file => isFile(join(current, file)))) {
      throw new Error('程序的独立部署工具包缺件或同时含旧实现')
    }
    const descriptor = JSON.parse(readFileSync(join(current, 'package.json'), 'utf8'))
    if (descriptor.name !== '@harness-engineering-platform/hep-deploy') throw new Error('独立部署工具包的名称无效')
    const prepareSource = readProfilePrepareSource(descriptor.exports)
    const mcpPrepare = join(deployToolDirectory, 'mcp-store-prepare.mts')
    const declaresMcpPrepare = prepareSource.includes(mcpPrepare)
    const tool = lstatSync(join(program, mcpPrepare), { throwIfNoEntry: false })
    if ((declaresMcpPrepare || tool) && (!declaresMcpPrepare || !tool?.isFile()
      || lstatSync(join(program, 'platform/mcp-store-prepare.mts'), { throwIfNoEntry: false }))) {
      throw new Error('MCP 配置准备入口缺件或同时含旧实现')
    }
    checkNativeProfileReferenceLayout(prepareSource, descriptor.exports?.['./native-profile-references'])
    checkBuildLayout(descriptor.exports)
    checkWorkspaceExtensionLayout(descriptor.exports?.['./workspace-extensions'])
    if (descriptor.exports?.['./platform-lifecycle'] !== undefined || isFile(join(current, 'platform-lifecycle.mts'))
      || isFile(join(program, 'apps/cli/platform.mts'))) platformLifecycleEntry(program)
    return deployToolLayout
  }
  if (allowLegacy && isFile(join(legacy, 'cli.mts')) && isFile(join(legacy, 'install.sh'))) return undefined
  throw new Error('程序缺少声明的部署工具入口')
}

function checkRelocatedCliEntry(program: string, launcher: string, file: string, retired: readonly string[]): boolean {
  const routed = launcher.includes(`join(CLI_ROOT, '${file}')`)
  const entry = lstatSync(join(program, 'apps/cli', file), { throwIfNoEntry: false })
  if (!routed && !entry) return false
  if (!routed || !entry?.isFile() || retired.some(path => lstatSync(join(program, path), { throwIfNoEntry: false }))) {
    throw new Error(`CLI 的 ${file} 入口缺件或同时含旧实现`)
  }
  return true
}

function checkCliTaskFiles(program: string, launcher: string): void {
  if (!checkRelocatedCliEntry(program, launcher, 'task-files.mts', retiredTaskEntries)) return
  const context = join(program, 'packages/host/hep-context')
  const manifestPath = join(context, 'package.json')
  if (!lstatSync(join(context, managerTaskContract), { throwIfNoEntry: false })?.isFile()
    || !lstatSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('H01 的管理任务文件合同缺件')
  }
  const descriptor = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (descriptor.exports?.['./manager-task-files'] !== managerTaskContract) throw new Error('H01 的管理任务文件公开出口无效')
}

export function programDatabaseEntry(program: string): string {
  const entries = [currentDatabaseEntry, legacyDatabaseEntry].map(name => {
    const path = resolve(program, name)
    return { path, stat: lstatSync(path, { throwIfNoEntry: false }) }
  }).filter(entry => entry.stat)
  if (entries.length !== 1 || !entries[0].stat?.isFile()) {
    throw new Error('数据库命令入口缺失、并存或类型无效')
  }
  return entries[0].path
}

function checkCliDatabase(program: string, launcher: string): void {
  const routed = launcher.includes("join(CLI_ROOT, 'db.mts')")
  const current = resolve(program, currentDatabaseEntry)
  if (!routed && !lstatSync(current, { throwIfNoEntry: false })) return
  if (!routed || programDatabaseEntry(program) !== current) throw new Error('应用 CLI 未分派到数据库命令入口')
}

function checkCliColdHelpers(program: string, launcher: string, exports: Record<string, unknown> = {}) {
  programIoEntry(program, 'instance-io')
  const evaluation = programIoEntry(program, 'evaluation-io')
  if (evaluation?.descriptor && lstatSync(join(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation-io-cli.mts'), { throwIfNoEntry: false })) {
    throw new Error('评测存储 CLI 入口同时含退役路径')
  }
  const paths = lstatSync(join(program, 'apps/cli/paths.mts'), { throwIfNoEntry: false })
  const routed = launcher.includes("join(CLI_ROOT, 'paths.mts')")
  if (!Object.hasOwn(exports, './paths') && !paths && !routed) return
  if (exports['./paths'] !== './paths.mts' || !paths?.isFile() || !routed) {
    throw new Error('工作区路径 CLI 入口声明无效、缺件或未分派')
  }
  const legacy = join(program, 'platform/paths-cli.mts')
  const previous = lstatSync(legacy, { throwIfNoEntry: false })
  if (previous && (!previous.isFile() || readFileSync(legacy, 'utf8').trim() !== "import '../apps/cli/paths.mts'")) {
    throw new Error('历史路径入口须原样转发到产品 CLI')
  }
}

function checkManagerInitialization(program: string) {
  const file = (path: string) => lstatSync(join(program, path), { throwIfNoEntry: false })
  const deploy = 'packages/tooling/hep-deploy'
  const initializer = 'apps/cli/manager-initialize.mts'
  const workspace = 'bootstrap/workspace.ts'
  const dependencies = ['bootstrap-preflight.mts', 'bootstrap/server.mts', 'bootstrap/client.ts', workspace]
  if (file(`${deploy}/${workspace}`)?.isFile() && readFileSync(join(program, deploy, workspace), 'utf8').includes('./business-repository.ts')) {
    dependencies.push('bootstrap/business-repository.ts')
  }
  if (file(`${deploy}/platform-lifecycle.mts`)?.isFile()
    && readFileSync(join(program, deploy, 'platform-lifecycle.mts'), 'utf8').includes('./bootstrap/source-layout.mts')) {
    dependencies.push('bootstrap/source-layout.mts')
  }
  const manager = `${deploy}/manager-launch.mts`
  const launcher = file(manager)?.isFile() ? readFileSync(join(program, manager), 'utf8') : ''
  const routesInitialization = launcher.includes(initializer)
  const managerMount = launcher.includes('./manager-workspace-mount.mts')
  if (managerMount) dependencies.push('manager-workspace-mount.mts')
  if (!routesInitialization && !file(initializer) && !dependencies.some(path => file(`${deploy}/${path}`))) return
  const manifest = `${deploy}/package.json`
  const metadata = file(manifest)?.isFile() ? JSON.parse(readFileSync(join(program, manifest), 'utf8')) : {}
  if (!routesInitialization || !file(initializer)?.isFile() || !dependencies.every(path => file(`${deploy}/${path}`)?.isFile())
    || metadata.exports?.['./bootstrap-preflight'] !== './bootstrap-preflight.mts'
    || metadata.exports?.['./bootstrap-server'] !== './bootstrap/server.mts'
    || managerMount && metadata.exports?.['./manager-workspace-mount'] !== './manager-workspace-mount.mts'
    || ['start.mts', 'inspection.mts', 'server.ts', 'client.ts', 'workspace.ts'].some(path => file(`platform/bootstrap/${path}`))) {
    throw new Error('管理首次初始化入口或部署依赖缺失、声明无效或含退役路径')
  }
}

export function dataReconciliationCliLayout(launcher: string, entry: (path: string) => 'file' | 'other' | undefined): CliApplicationLayout {
  const reconciliation = entry(cliDataReconcile)
  const routesReconciliation = launcher.includes('data-reconcile.mts')
  if (retiredDataImports.some(path => entry(path) !== undefined)) {
    throw new Error('CLI 包含已退役的数据导入入口')
  }
  if (!routesReconciliation && reconciliation === undefined) return 'apps-cli-v1'
  if (!routesReconciliation || reconciliation !== 'file') throw new Error('CLI 的数据对账入口缺失或声明不一致')
  return 'apps-cli-v2'
}

export function programCliLayout(program: string): CliApplicationLayout | undefined {
  const entry = join(program, 'packages/tooling/hep-deploy/platform-support/hep')
  const info = lstatSync(entry, { throwIfNoEntry: false })
  const forwards = info?.isFile() && readFileSync(entry, 'utf8').includes('/apps/cli/hep')
  const files = cliApplicationEntries.map(path => lstatSync(join(program, path), { throwIfNoEntry: false }))
  if (!forwards && !files.some(Boolean)) return undefined
  if (!forwards || !info || !(info.mode & 0o100) || !files.every(file => file?.isFile()) || !(files[0]!.mode & 0o100)
    || lstatSync(join(program, 'platform/hep.mts'), { throwIfNoEntry: false })) {
    throw new Error('新程序布局缺少可执行 CLI，或仍含旧分派实现')
  }
  const descriptor = JSON.parse(readFileSync(join(program, 'apps/cli/package.json'), 'utf8'))
  const launcher = readFileSync(join(program, 'apps/cli/hep.mts'), 'utf8')
  checkCliColdHelpers(program, launcher, descriptor.exports)
  if (checkRelocatedCliEntry(program, launcher, 'platform.mts', ['platform/lifecycle.mts'])
    && descriptor.exports?.['./platform'] !== './platform.mts') throw new Error('CLI 的平台生命周期出口声明无效')
  checkManagerInitialization(program)
  checkCliDatabase(program, launcher)
  checkCliTaskFiles(program, launcher)
  checkRelocatedCliEntry(program, launcher, 'mcp.mts', retiredMcpEntries)
  checkRelocatedCliEntry(program, launcher, 'mcp-registry.mts', ['packages/tooling/hep-deploy/platform-support/store/mcp-credentials-cli.mts'])
  checkRelocatedCliEntry(program, launcher, 'business-reconcile.mts',
    ['apps/cli/business-import.mts', 'packages/tooling/hep-deploy/platform-support/store/business-import-cli.mts'])
  checkRelocatedCliEntry(program, launcher, 'evaluation-maintenance.mts',
    ['apps/cli/evaluation-import.mts', 'packages/tooling/hep-deploy/platform-support/store/evaluation-import-cli.mts'])
  checkRelocatedCliEntry(program, launcher, 'cutover-check.mts', retiredCutoverEntries)
  checkRelocatedCliEntry(program, launcher, 'gc.mts', retiredGcEntries)
  const backlog = checkRelocatedCliEntry(program, launcher, 'audit-backlog.mts', retiredBacklogEntries)
  if (backlog && !lstatSync(join(program, 'apps/cli/runtime-audit-backlog.mts'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('CLI 的审计积压核对实现缺件')
  }
  const agentFiles = cliAgentEntries.map(path => lstatSync(join(program, path), { throwIfNoEntry: false }))
  const routesAgent = launcher.includes("join(CLI_ROOT, 'agent.mts')")
  if ((routesAgent || agentFiles.some(Boolean)) && (!routesAgent || !agentFiles.every(file => file?.isFile()) ||
    retiredAgentEntries.some(path => lstatSync(join(program, path), { throwIfNoEntry: false })))) {
    throw new Error('CLI 的智能体入口缺件或同时含旧实现')
  }
  return dataReconciliationCliLayout(launcher, path => {
    const entry = lstatSync(join(program, path), { throwIfNoEntry: false })
    if (!entry) return undefined
    return entry.isFile() ? 'file' : 'other'
  })
}

/** 打包暂存路径。安装数据根由介质声明的目录版本决定。 */
export const bundlePaths = {
  program: 'harness-engineering-platform',
  data: 'manager-workspace/harness-engineering-platform-data',
  managerHome: 'platform-manager-dsh-home',
  business: 'manager-workspace/business-agents',
  install: 'install',
  manifest: 'install/manifest.json',
  offline: 'install/offline',
  images: 'install/images',
  hostResources: 'install/host-resources',
  repositories: 'install/repositories',
} as const
