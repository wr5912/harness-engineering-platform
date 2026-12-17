import { isIP } from 'node:net'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync } from 'node:fs'
import type { Arch } from './manifest.mts'
import { defaultAssetRoot, defaultUserDataRoot, expandUserPath, isHepLabRoot, resolveWorkspaceLocation, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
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
    'agent-pack': ['program-root', 'data-root', 'agent-id', 'source', 'arch', 'mode', 'resources-dir', 'image-archive', 'out', 'seed-file', 'target-platform-url', 'expected-candidate-sha256', 'expected-image-id', 'evidence-dir'],
    'agent-prepare': ['program-root', 'data-root', 'agent-id', 'source', 'arch', 'mode', 'resources-dir', 'image-archive'],
    'agent-artifacts': ['data-root', 'source', 'mode'],
    pack: ['out', 'program-root', 'data-root', 'assets-dir', 'artifacts-dir', 'knowledge-dir', 'image-archive', 'image-tag', 'image-id', 'image-fingerprint', 'arch'],
    'lfx-artifact-export': ['data-root', 'composition', 'artifacts-dir'],
    'release-plan': ['program-root', 'data-root', 'environment'],
    'release-prepare': ['program-root', 'data-root', 'environment', 'kind', 'agent-id'],
    'docker-resources-prepare': ['arch', 'out', 'source-directory', 'buildx-out', 'buildx-source-directory', 'base-image-out', 'base-image-source-directory'],
    'lfx-prepare': ['program-root', 'arch', 'python'],
    install: ['bundle-root', 'prefix', 'data-root', 'from-prefix', 'from-data-root', 'host', 'port', 'gateway-port', 'public-url', 'overwrite', 'backup-dir', 'keep-backups', 'confirm-delete'],
    backup: ['prefix', 'data-root', 'backup-dir', 'keep-backups'],
    restore: ['from'],
    uninstall: ['prefix', 'data-root', 'backup-dir', 'keep-backups', 'confirm-delete'],
    verify: ['prefix', 'data-root', 'url'],
    relocate: ['prefix', 'from-data-root', 'data-root', 'ssh'],
    'pack-component': ['component', 'commit', 'environment', 'out', 'program-root', 'data-root'],
    'validate-component-extensions': ['program-root', 'data-root'],
    update: ['component', 'bundle', 'prefix', 'data-root', 'remote-data-root', 'ssh', 'program-root', 'cancel-prepare', 'client-artifact', 'client-base-sha256', 'mcp-manager-artifact', 'mcp-manager-base-sha256', 'business-runtime-artifact', 'business-runtime-base-sha256', 'extension-id', 'extension-artifact', 'extension-base-sha256', 'extension-candidate-sha256', 'interrupt-session-id'],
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
    'docker-resources-prepare': ['offline'],
    'lfx-prepare': ['offline'],
    install: ['dry-run', 'skip-image', 'skip-prepare', 'start', 'update', 'yes', 'no-rollback', 'resume'],
    backup: ['dry-run', 'resume'],
    restore: ['dry-run'],
    uninstall: ['dry-run', 'backup', 'yes', 'resume'],
    verify: [],
    relocate: ['dry-run', 'resume'],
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

function usage(): string {
  return `用法：
  dsh-deploy agent-runtime-update --prefix <安装目录> [--program-root <目录>]

  dsh-deploy agent-cleanup --prefix <独立智能体安装目录>
    移除该安装的容器、网络和安装介质，保留标准镜像、Harness、HOME 和会话。

  dsh-deploy mcp-migrate [--program-root <目录>] [--data-root <目录>] [--dry-run] [--json]
    将当前 MCP 配置、组合与运行数据归拢到数据根 mcp；核对空闲后激活，失败恢复。

  dsh-deploy lfx-artifact-export --composition <已发布组合ID> [--data-root <目录>] [--artifacts-dir <目录>]
    写入已发布的冻结编排源制品和数据工作区内容锁。pack 可用同一 --artifacts-dir 读取。

  dsh-deploy runtime-image-{readiness|list|inspect|validate|register|import|select|sync|usage|update-instance|rollback|prune}
    管理本机标准 Runtime 镜像；只记录环境默认值和实例回执，不修改五仓源码。

  dsh-deploy update [选项]
    --program-root <目录>       当前已准备的本机源码工作区，默认当前仓库
    --data-root <目录>          当前受管平台的数据根，默认当前关联工作区
    --dry-run                   只核对身份、运行状态和更新范围，不构建或应用
    --interrupt-sessions        明确允许重载中断本机管理会话的在途执行，保留会话记录
    --client-only               仅热更新本机客户端，保留服务端及数据扩展，始终不启停
    --management-only           更新本机管理平台客户端和共享服务端制品，保留业务运行制品
    --client-artifact <文件>     使用指定制品热更新本机客户端
    --client-base-sha256 <摘要> 核对待替换制品的 SHA-256，须与上述选项同时指定
    --mcp-manager-artifact <文件> 使用指定制品热加载本机 MCP 管理插件
    --mcp-manager-base-sha256 <摘要> 核对待替换制品的 SHA-256，须与上述选项同时指定
    --business-runtime-artifact <文件> 仅替换本机源码平台共享的业务 Runtime 制品，不启停平台或实例
    --business-runtime-base-sha256 <摘要> 核对宿主现有制品的 SHA-256，须与上述选项同时指定
    --extension-id <ID> 选择当前数据工作区已登记的 MCP 扩展
    --extension-artifact <目录> 原生构建制品目录
    --extension-base-sha256 <摘要> 旧 plugin.js 的 SHA-256
    --extension-candidate-sha256 <摘要> 候选 plugin.js 的 SHA-256，四项扩展参数须同时指定
    --interrupt-session-id <ID> 定向更新仅允许中断此明确授权的在途原生会话，其他任务仍阻止应用
    定向扩展更新沿用原平台服务、启动与恢复分别等待就绪，不重建其他制品、不发布组合。
    --json                      输出更新回执
    源码更新保留配置、会话和实例；需要核对在途任务的更新在无法确认空闲时默认不应用。

  dsh-deploy update --prefix <目录> --remote-data-root <目录> [选项]
    --program-root <目录>       本地程序仓库，默认当前仓库
    --data-root <目录>          本地数据仓库，默认当前关联工作区
    --prefix <目录>             目标已安装程序根（必填）
    --remote-data-root <目录>   目标数据根（必填）
    --ssh <user@host>           SSH 目标；省略时更新本机安装目录
    --dry-run                   构建 HEAD 快照并核对增量，不更改目标安装文件
    --minimal-data              仅刷新管理身份、技能和参考资料，保留现场业务资产
    --install-deps              依赖变化时，在隔离目录补齐已准备的离线依赖增量
    --cancel-prepare <PID>      恢复时取消本工具卡住的离线准备进程，再继续更新
    --start                     核对空闲会话后重载管理平台并验证，保留业务容器
    仅传两仓已提交增量和变化制品；保留现场配置、会话和无关改动，冲突停止，失败回滚。
    不传镜像；默认不安装依赖、不重启，按实际变化显式启用。

  dsh-deploy pack-component --component <仓库> --commit <提交> --environment <环境> --out <ZIP>
  dsh-deploy update --component <仓库> --bundle <ZIP> [--dry-run] [--json]
  dsh-deploy update --component <仓库> --rollback [--dry-run] [--json]
    适用于完整离线安装中的 business-agents 或 harness-engineering-platform-data。

  dsh-deploy agent-preview|agent-pack|agent-prepare [选项]
    --agent-id <智能体>          明确的业务智能体
    --source business:<ID>[@<tag>]  业务仓当前 Harness 或固定 Git tag
    --arch amd64|arm64          独立包须与平台默认标准 Runtime 架构一致，省略时沿用平台默认
    --mode online|offline      部署方式，默认 online
    --resources-dir <目录>      目标运行资源，默认 .hep/state/deploy-assets/<arch>
    --program-root <目录>       程序根，默认当前仓库
    --data-root <目录>          数据工作区，默认当前关联工作区
    --out <目录>                agent-pack 输出目录
    --evidence-dir <目录>       导出证据目录，默认数据仓本地制品目录
    --seed-file <FILE>          agent-pack 连接与凭据种子；不传时保留原生资产配置和工作区环境
    --target-platform-url <URL>  agent-pack 使用目标平台发布入口；异站凭据在目标端配置
    --expected-candidate-sha256 <摘要>  agent-pack 核对先前预览的实际资产
    --expected-image-id <ID>    agent-pack 核对已确认的镜像 ID
    --current-runtime          使用当前源码对应的共享标准 Runtime，校验构建指纹
    --prefix <目录>             agent-preview 刷新已有独立预览的运行器；保留资产、配置、会话和镜像，随后用 ./dsh-dev up --replace 生效
    --update-assets             与 --prefix 合用，改为更新同版本 Harness 资产及投影；现场冲突停止，保留备份、连接、HOME 和镜像
    --image-archive <tar>       使用平台默认标准 Runtime 已登记归档的原件或同字节副本
    打包及准备复用平台默认标准 Runtime 镜像。

  dsh-deploy agent-artifacts --source business:<ID> --mode publish|prepare [--data-root <目录>]
    按业务制品组校验字节。publish 写数据工作区的制品库，prepare 在业务检出恢复原路径。

  dsh-deploy release-plan --environment <环境> [--program-root <目录>] [--data-root <目录>]
    解析 data/config/deployment.yaml 的文件引用并输出打包计划及配置摘要，不输出连接内容。

  dsh-deploy release-prepare --environment <环境> [--kind platform|agent|all] [--agent-id <智能体>]
    在打包机准备标准镜像及离线运行依赖，由 hep-lab package 自动调用；目标机安装不联网。

  dsh-deploy lfx-prepare [--program-root <目录>] [--arch amd64|arm64] [--offline]
    准备锁定 LFX 环境；平台 prepare 自动调用，与完整离线包共用依赖装配。

  dsh-deploy docker-resources-prepare --arch amd64|arm64 --out <目录> [--source-directory <已准备目录>] [--offline]
    只准备并校验目标架构的 Docker/Compose 静态资源；可跨主机复用，不构建 Web 或 Runtime 镜像。
    --buildx-out <独立目录>      同时准备打包机所需的固定 Buildx，不放入安装机 Docker 资源目录
    --buildx-source-directory <已准备目录>  离线导入该目录中的 docker-buildx，并核对固定架构和摘要
    --base-image-out <独立目录>  同时准备 source.lock.json 固定的目标架构 Node 基础镜像
    --base-image-source-directory <已准备目录>  离线导入该目录的 node-base.tar，核对 OCI 根摘要与架构

  dsh-deploy pack [选项]
    --out <目录>                 输出目录，默认 ./dist
    --program-root <目录>        程序仓库根，默认当前仓库
    --data-root <目录>           完整数据根，默认当前关联工作区
    --assets-dir <目录>          离线资源目录（node/pnpm/git/dsh/program 依赖）
    --knowledge-dir <目录>       已归档知识目录，按原始索引和摘要核对后复用
    --image-archive <tar>        预构建镜像归档；与 --image-tag 二选一
    --image-tag <tag>            从本机 Docker 导出镜像
    --image-id <sha256:...>      期望镜像 ID
    --image-fingerprint <值>     期望构建指纹
    --arch amd64|arm64           包架构，默认当前主机
    --no-image / --no-data       不包含镜像或数据根
    --allow-dirty                工作树有改动时仍打包 HEAD 快照（不包含未提交改动）
    --include-working-tree       包含两个仓库当前未提交的新增、修改和删除
    --keep-staging               保留暂存目录

  dsh-deploy relocate [选项]
    --prefix <目录>              已安装的程序根（必填）
    --from-data-root <目录>      当前数据根（必填）
    --data-root <目录>           目标数据根，默认 ${defaultUserDataRoot()}
    --ssh <user@host>            通过 SSH 在目标机执行本工具；远端路径须为绝对路径
    --dry-run                    只核对和展示迁移计划
    --resume                     目标和定位已就位时，按匹配回执恢复平台并核对
    保留原数据、会话和业务实例挂载；跨文件系统使用持久 bind 挂载，不复制全量数据。

  dsh-deploy verify [选项]
    --prefix <目录>              程序安装目录，默认当前程序根
    --data-root <目录>           数据根，默认统一环境中的当前数据根
    --url <地址>                 可选：核对受管进程与登录后的工作区清单

  dsh-deploy install [选项]
    --update                     备份原安装后全量更新，保留现场配置、凭据和运行状态
    --overwrite ask|backup|purge 已有安装的处理方式，默认交互询问
    --yes                        非交互确认指定的覆盖方式
    --confirm-delete DELETE      存在未推送提交时确认直接清除
    --backup-dir <目录>          备份保存在安装外的目录，默认用户目录下的 hep-lab-backups
    --keep-backups <数量>        每个工作区保留的备份数，默认 2
    --resume                     从未完成的覆盖安装事务继续
    --no-rollback                备份覆盖失败后保留事务，供人工恢复
    --bundle-root <目录>         解包后的安装包根目录（install.sh 会传入）
    --from-prefix <目录>         使用 --update 时指定旧程序根，迁入 ~/hep-lab
    --from-data-root <目录>      与 --from-prefix 一同指定旧数据根
    --host <IPv4>                平台监听地址，也是业务网关的缺省监听地址
    --public-url <URL>           NAT 或反代后的平台公开入口；默认与监听地址相同
    --port <端口>                平台端口，默认 ${DEFAULT_PLATFORM_PORT}
    --gateway-port <端口>        业务网关端口；并行部署时指定空闲端口
    --dry-run                    只校验和展示计划，不写入
    --skip-image                 不导入镜像
    --skip-prepare               不执行 prepare（仅用于诊断/分步安装）
    --start                      安装后启动并启用自启动（新安装默认执行）

  dsh-deploy backup [--prefix <程序根>] [--data-root <数据根>] [--backup-dir <目录>] [--dry-run]
  dsh-deploy restore --from <备份目录> [--dry-run]
  dsh-deploy uninstall [--prefix <程序根>] [--data-root <数据根>] [--backup] [--yes] [--dry-run]

可导入已准备的目标架构资源生成安装包；安装和运行须使用匹配架构的主机，AMD64 与 ARM64 不混用。`
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  try {
    const { command, options } = parse(argv)
    if (!command || command === '--help' || flag(options, 'help')) { console.log(usage()); return 0 }
    if (command === 'update') await resolveDeclaredExtensionOptions(options)
    validateOptions(command, options)
    if (command === 'docker-resources-prepare') {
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
    const { prepareBuildDependencies, prepareBuildEnvironment } = await import('./build/build-env.mts')
    if (command === 'agent-runtime-update') {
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
    if (command === 'agent-cleanup') {
      const prefix = text(options, 'prefix')
      if (!prefix) throw new Error('agent-cleanup 需要 --prefix')
      const { cleanupAgentInstallation } = await import('./agent/cleanup.mts')
      console.log(JSON.stringify(await cleanupAgentInstallation(resolve(prefix)), null, 2))
      return 0
    }
    if (command === 'mcp-migrate') {
      const { migrateMcp } = await import('./mcp-migrate.mts')
      const report = await migrateMcp({ programRoot: resolve(text(options, 'program-root', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!), dryRun: flag(options, 'dry-run') })
      console.log(JSON.stringify(report, null, 2))
      return report.status === 'busy' ? 1 : 0
    }
    if (command.startsWith('runtime-image-')) {
      const program = resolve(text(options, 'program-root', REPO)!), requestedDataRoot = text(options, 'data-root', defaultAssetRoot())!, environment = text(options, 'environment', 'lab')!
      const dataRoot = command === 'runtime-image-readiness' ? resolveWorkspaceLocation(expandUserPath(requestedDataRoot)) : resolve(requestedDataRoot)
      const arch = text(options, 'arch') ? archOf(text(options, 'arch')) : (process.arch === 'arm64' ? 'arm64' : 'amd64') as Arch
      const image = text(options, 'image')
      const { runtimeImageReadiness, listRuntimeImages, inspectRuntimeImage, registerRuntimeImage, importRuntimeImage, selectRuntimeImage, synchronizeRuntimeImageReferences, runtimeImageUsage, updateRuntimeInstance, rollbackRuntimeInstance, pruneRuntimeImages } = await import('./runtime-image.mts')
      let result: unknown
      if (command === 'runtime-image-readiness') result = await runtimeImageReadiness(program, dataRoot)
      else if (command === 'runtime-image-list') result = listRuntimeImages(program, dataRoot, environment, arch)
      else if (command === 'runtime-image-inspect' || command === 'runtime-image-validate') { if (!image) throw new Error(`${command} 需要 --image`); result = inspectRuntimeImage(program, dataRoot, image, environment, arch, text(options, 'evidence')) }
      else if (command === 'runtime-image-register') result = registerRuntimeImage(program, dataRoot, image ?? '', environment, arch, text(options, 'evidence'))
      else if (command === 'runtime-image-import') { const archive = text(options, 'archive'); if (!archive) throw new Error('runtime-image-import 需要 --archive'); result = importRuntimeImage(program, dataRoot, archive, environment, arch, text(options, 'evidence')) }
      else if (command === 'runtime-image-select') { if (!image) throw new Error('runtime-image-select 需要 --image'); result = await selectRuntimeImage(program, dataRoot, image, environment, arch, text(options, 'evidence')) }
      else if (command === 'runtime-image-sync') result = await synchronizeRuntimeImageReferences(program, dataRoot, environment)
      else if (command === 'runtime-image-usage') { const imageId = text(options, 'image-id'); if (!imageId) throw new Error('runtime-image-usage 需要 --image-id'); result = await runtimeImageUsage(dataRoot, imageId, program) }
      else if (command === 'runtime-image-update-instance') {
        const instance = text(options, 'instance'), imageId = text(options, 'image-id'), imageTag = text(options, 'image-tag'), fingerprint = text(options, 'fingerprint')
        if (!instance || !imageId) throw new Error('runtime-image-update-instance 需要 --instance、--image-id；标签和构建指纹用于诊断')
        result = await updateRuntimeInstance(program, dataRoot, instance, { id: imageId, tag: imageTag, fingerprint, arch }, environment, flag(options, 'dry-run'))
      } else if (command === 'runtime-image-rollback') { const instance = text(options, 'instance'); if (!instance) throw new Error('runtime-image-rollback 需要 --instance'); result = await rollbackRuntimeInstance(program, dataRoot, instance, environment) }
      else result = await pruneRuntimeImages(dataRoot, environment, flag(options, 'dry-run'), text(options, 'image-ids-json') === undefined ? undefined : JSON.parse(text(options, 'image-ids-json')!), program)
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    if (command === 'validate-component-extensions') {
      const { validateAppliedDataExtensions } = await import('./component-update.mts')
      const result = validateAppliedDataExtensions(resolve(text(options, 'program-root', REPO)!), resolve(text(options, 'data-root', defaultAssetRoot())!))
      console.log(JSON.stringify(result ?? null))
      return 0
    }
    if (command === 'pack-component') {
      const component = componentOf(text(options, 'component'))
      const commit = text(options, 'commit'), environment = text(options, 'environment'), out = text(options, 'out')
      if (!commit || !environment || !out) throw new Error('pack-component 需要 --commit、--environment 和 --out')
      const { packComponent } = await import('./component-update.mts')
      const report = await packComponent({ component, commit, environment, out: resolve(out),
        programRoot: resolve(text(options, 'program-root', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!) })
      console.log(JSON.stringify(report, null, 2))
      return 0
    }
    if (command === 'update' && (options.component !== undefined || options.bundle !== undefined || options.rollback !== undefined)) {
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
    if (command === 'update') {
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
      if (['ssh', 'prefix', 'remote-data-root', 'minimal-data', 'install-deps', 'start', 'cancel-prepare'].some(key => options[key] !== undefined)) {
        if (flag(options, 'interrupt-sessions')) throw new Error('--interrupt-sessions 仅适用于当前本机源码平台')
        if (flag(options, 'client-only')) throw new Error('--client-only 仅适用于当前本机源码平台')
        if (flag(options, 'management-only')) throw new Error('--management-only 仅适用于当前本机源码平台')
        if (preparedArtifact) throw new Error(`--${preparedArtifact.scope}-artifact 仅适用于当前本机源码平台`)
        const prefix = text(options, 'prefix'), dataRoot = text(options, 'remote-data-root'), ssh = text(options, 'ssh')
        if (!prefix || !dataRoot) throw new Error('update 需要 --prefix 和 --remote-data-root')
        const { updateRemote } = await import('./remote-update.mts')
        return updateRemote(ssh, { prefix, dataRoot, dryRun: flag(options, 'dry-run'), minimalData: flag(options, 'minimal-data'), installDeps: flag(options, 'install-deps'), start: flag(options, 'start'), cancelPrepare: text(options, 'cancel-prepare') === undefined ? undefined : Number(text(options, 'cancel-prepare')) }, resolve(text(options, 'program-root', REPO)!), resolve(text(options, 'data-root', defaultAssetRoot())!))
      }
      const { updatePlatform } = await import('./update.mts')
      const report = await updatePlatform({ programRoot: resolve(text(options, 'program-root', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!),
        dryRun: flag(options, 'dry-run'), interruptSessions: flag(options, 'interrupt-sessions'), clientOnly: flag(options, 'client-only'),
        managementOnly: flag(options, 'management-only'), preparedArtifact, interruptSessionId })
      console.log(JSON.stringify(report, null, 2))
      return report.status === 'busy' ? 1 : 0
    }
    if (command === 'lfx-prepare') {
      const arch = text(options, 'arch', process.arch === 'arm64' ? 'arm64' : 'amd64')
      if (arch !== 'amd64' && arch !== 'arm64') throw new Error('LFX 架构必须为 amd64 或 arm64')
      if (flag(options, 'offline')) process.env.HEP_OFFLINE = '1'
      await prepareBuildEnvironment(command, resolve(text(options, 'program-root', REPO)!))
      const { prepareLfxRuntime } = await import('./prepare.mts')
      const result = await prepareLfxRuntime({ programRoot: resolve(text(options, 'program-root', REPO)!), arch, python: text(options, 'python'), offline: flag(options, 'offline') })
      console.log(JSON.stringify(result))
      return 0
    }
    if (command === 'relocate') {
      const prefix = text(options, 'prefix'), fromDataRoot = text(options, 'from-data-root'), ssh = text(options, 'ssh')
      if (!prefix || !fromDataRoot) throw new Error('relocate 需要 --prefix 和 --from-data-root')
      const dataRoot = text(options, 'data-root', ssh ? undefined : defaultUserDataRoot())
      if (!dataRoot || ![prefix, fromDataRoot, dataRoot].every(path => path.startsWith('/'))) throw new Error('迁移路径须为绝对路径；SSH 执行须显式指定远端 --data-root')
      const input = { prefix, fromDataRoot, dataRoot, dryRun: flag(options, 'dry-run'), resume: flag(options, 'resume') }
      const { relocate, relocateRemote } = await import('./relocate.mts')
      if (ssh) return relocateRemote(ssh, input)
      console.log(JSON.stringify(await relocate(input), null, 2))
      return 0
    }
    if (command === 'agent-artifacts') {
      const source = text(options, 'source'), mode = text(options, 'mode')
      if (!source?.startsWith('business:') || (mode !== 'publish' && mode !== 'prepare')) throw new Error('agent-artifacts 需要 --source business:<智能体ID> 与 --mode publish|prepare')
      const { syncBusinessArtifacts } = await import('./agent/artifact-groups.mts')
      console.log(JSON.stringify(syncBusinessArtifacts(resolve(text(options, 'data-root', defaultAssetRoot())!), source, mode), null, 2))
      return 0
    }
    if (['agent-preview', 'agent-pack', 'agent-prepare'].includes(command)) {
      const agentId = text(options, 'agent-id'), source = text(options, 'source')
      if (!agentId || !source?.startsWith('business:')) throw new Error('独立包需要 --agent-id 和 --source business:<智能体ID>[@<Git tag>]')
      const mode = text(options, 'mode', 'online')
      if (mode !== 'online' && mode !== 'offline') throw new Error('--mode 只能是 online 或 offline')
      const assetRoot = resolve(text(options, 'data-root', defaultAssetRoot())!)
      const requestedArch = text(options, 'arch')
      const prefix = command === 'agent-preview' ? text(options, 'prefix') : undefined
      const arch = requestedArch === undefined ? undefined : archOf(requestedArch)
      const currentRuntime = flag(options, 'current-runtime')
      const { platformAgentArch, prepareAgentResources, selectAgentRuntime } = await import('@harness-engineering-platform/hep-deploy/agent-prepare')
      const input = {
        programRoot: resolve(text(options, 'program-root', REPO)!), assetRoot,
        agentId, experimentId: source, arch: prefix || currentRuntime ? archOf(arch) : platformAgentArch(assetRoot, arch), mode,
        resourcesDir: text(options, 'resources-dir'), out: text(options, 'out'), expectedCandidateSha256: text(options, 'expected-candidate-sha256'),
        expectedImageId: text(options, 'expected-image-id'), currentRuntime,
        evidenceDir: text(options, 'evidence-dir'), imageArchive: text(options, 'image-archive'),
      }
      const offline = mode === 'offline' || process.env.HEP_OFFLINE === '1'
      if (command !== 'agent-pack' && !offline) await prepareBuildEnvironment(command, input.programRoot)
      if (command === 'agent-preview') {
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
          const projected = await project({ agent_id: input.agentId, experiment_id: input.experimentId }, controller.signal)
          seed = projected.seed
          for (const notice of projected.notices) console.error(`agent-pack: ${notice}`)
          console.error('agent-pack: 已收集当前业务 MCP 配置；自定义模型连接可通过 --seed-file 携带，或安装后使用 ./dsh-dev configure 重新配置。')
        }
        const { packAgent } = await import('@harness-engineering-platform/hep-deploy/agent-pack')
        const result = await packAgent({ ...input, seed }, hooks)
        console.log(JSON.stringify({ archive: result.archive, size: result.size, sha256: result.sha256,
          agentId, experimentId: input.experimentId, arch: input.arch, mode: input.mode }, null, 2))
        return 0
      } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
    }
    if (command === 'release-plan' || command === 'release-prepare') {
      const environment = text(options, 'environment')
      if (!environment) throw Error('release-plan 需要 --environment')
      const programRoot = resolve(text(options, 'program-root', REPO)!), dataRoot = resolve(text(options, 'data-root', defaultAssetRoot())!)
      const kind = text(options, 'kind', 'platform'), agentId = text(options, 'agent-id')
      if (command === 'release-prepare' && !['platform', 'agent', 'all'].includes(kind!)) throw new Error('--kind 只能是 platform、agent 或 all')
      if (command === 'release-prepare' && kind !== 'platform' && !agentId) throw new Error('独立包需要 --agent-id')
      const { assertAgentResourceLayout, assertPlatformResourceLayout, releasePlan } = await import('./release-config.mts')
      if (command === 'release-plan') {
        console.log(JSON.stringify(releasePlan(programRoot, dataRoot, environment), null, 2))
        return 0
      }
      const { businessAgentsRoot } = await import('../../host/hep-context/contracts/workspace.ts')
      const { readBusinessAssetContract, verifyBusinessAssetCatalog } = await import('@harness-engineering-platform/hep-assets/business-asset-contract')
      const business = businessAgentsRoot(dataRoot)
      const workspace = isHepLabRoot(dirname(programRoot))
      if (readBusinessAssetContract(business) || workspace) verifyBusinessAssetCatalog(business)
      const plan = releasePlan(programRoot, dataRoot, environment)
      if (kind !== 'platform') assertAgentResourceLayout(plan)
      if (kind !== 'agent') assertPlatformResourceLayout(plan)
      if (kind !== 'agent' && workspace) {
        const { verifyWorkspaceBusinessArtifacts } = await import('./workspace-artifacts.mts')
        const { verifyFrozenCompositionSources } = await import('./frozen-compositions.mts')
        verifyWorkspaceBusinessArtifacts(business, dataRoot)
        verifyFrozenCompositionSources(dataRoot)
      }
      await prepareBuildEnvironment(command, programRoot)
      const { prepareRuntimeImage, preparePlatformResources, prepareBrowserTools } = await import('./prepare.mts')
      const controller = new AbortController(), cancel = () => controller.abort(new Error('资源准备已取消'))
      process.once('SIGINT', cancel); process.once('SIGTERM', cancel)
      try {
        const hooks = { signal: controller.signal, offline: process.env.HEP_OFFLINE === '1', onProgress: (value: any) => console.error(value.message) }
        const { prepareAgentResources } = await import('./agent/prepare.mts')
        const shared = await prepareRuntimeImage(programRoot, plan.arch, plan.platform.imageArchive, undefined, hooks, dataRoot)
        if (kind !== 'platform') {
          const { resourcesDir, mode, platformUrl } = plan.agent
          await prepareAgentResources({ programRoot, assetRoot: dataRoot, arch: plan.arch, agentId: agentId!,
            experimentId: 'business:' + agentId, resourcesDir, mode, platformUrl,
            currentRuntime: true, imageArchive: plan.platform.imageArchive, expectedImageId: shared.id }, hooks)
          const { prepareDockerResources } = await import('./docker-resources.mts')
          const hostResources = workspaceLocalPath(programRoot, 'docker-resources', plan.arch)
          await prepareDockerResources(plan.arch, hostResources, hooks)
        }
        if (kind !== 'agent') {
          await prepareBrowserTools(programRoot, plan.arch, hooks)
          await preparePlatformResources({ programRoot, dataRoot, ...plan.platform, arch: plan.arch, imageId: shared.id }, hooks)
        }
      } finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel) }
      console.log(JSON.stringify(releasePlan(programRoot, dataRoot, environment), null, 2))
      return 0
    }
    if (command === 'lfx-artifact-export') {
      const id = text(options, 'composition')
      if (!id) throw new Error('lfx-artifact-export 需要 --composition')
      const { exportFrozenCompositionSource } = await import('./frozen-compositions.mts')
      const artifacts = text(options, 'artifacts-dir')
      const result = exportFrozenCompositionSource(resolve(text(options, 'data-root', defaultAssetRoot())!), id, artifacts && resolve(artifacts))
      console.log(JSON.stringify(result, null, 2))
      return 0
    }
    if (command === 'pack') {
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
    if (command === 'verify') {
      const { verifyDeployment } = await import('./verify.mts')
      const prefix = text(options, 'prefix', REPO) as string
      const dataRoot = text(options, 'data-root', defaultAssetRoot()) as string
      const report = await verifyDeployment({ prefix, dataRoot, url: text(options, 'url') })
      if (flag(options, 'json')) console.log(JSON.stringify(report, null, 2))
      else for (const check of report.checks) console.log(`${check.status === 'ok' ? 'OK' : 'WARN'} ${check.id}: ${check.detail}`)
      if (!flag(options, 'json') && !report.onlineVerified) console.log('未完成在线工作区核验；请指定实际平台 --url')
      return 0
    }
    if (command === 'backup' || command === 'restore' || command === 'uninstall') {
      const { backupInstallation, restoreInstallation, uninstallInstallation } = await import('./installation-engine.mts')
      if (command === 'restore') {
        const source = text(options, 'from')
        if (!source) throw new Error('restore 需要 --from <备份目录>')
        console.log(JSON.stringify(await restoreInstallation(source, flag(options, 'dry-run')), null, 2))
        return 0
      }
      const input = {
        prefix: resolve(text(options, 'prefix', REPO)!), dataRoot: resolve(text(options, 'data-root', defaultAssetRoot())!),
        dryRun: flag(options, 'dry-run'), backupDir: text(options, 'backup-dir'), keepBackups: backupCount(options),
        yes: flag(options, 'yes'), confirmDelete: text(options, 'confirm-delete'), resume: flag(options, 'resume'),
      }
      console.log(JSON.stringify(await (command === 'backup' ? backupInstallation(input) : uninstallInstallation({ ...input, backup: flag(options, 'backup') })), null, 2))
      return 0
    }
    if (command === 'install') {
      const { installDeployment } = await import('./installation-engine.mts')
      const bundleRoot = text(options, 'bundle-root')
      if (!bundleRoot) throw new Error('install 需要 --bundle-root（install.sh 会自动传入）')
      const host = text(options, 'host')
      if (host && (isIP(host) !== 4 || host === '255.255.255.255' || Number(host.split('.')[0]) >= 224)) {
        throw new Error('--host 必须是 IPv4 地址')
      }
      if (text(options, 'port') && !host) throw new Error('--port 需要同时指定 --host')
      if (text(options, 'gateway-port') && !host) throw new Error('--gateway-port 需要同时指定 --host')
      if (text(options, 'public-url') && !host) throw new Error('--public-url 需要同时指定 --host')
      const { resolveFullInstallationTargets } = await import('./workspace.mts')
      const { prefix, dataRoot } = resolveFullInstallationTargets({ prefix: text(options, 'prefix'), dataRoot: text(options, 'data-root') })
      const fromPrefix = text(options, 'from-prefix'), fromDataRoot = text(options, 'from-data-root')
      if (Boolean(fromPrefix) !== Boolean(fromDataRoot) || fromPrefix && !flag(options, 'update')) {
        throw new Error('--from-prefix 和 --from-data-root 须与 --update 一同指定')
      }
      const overwrite = text(options, 'overwrite')
      if (overwrite !== undefined && overwrite !== 'ask' && overwrite !== 'backup' && overwrite !== 'purge') throw new Error('--overwrite 必须为 ask、backup 或 purge')
      const port = text(options, 'port')
      const report = await installDeployment({
        bundleRoot: resolve(bundleRoot),
        prefix,
        dataRoot,
        canonical: true,
        fromPrefix, fromDataRoot,
        host,
        port: port === undefined ? undefined : installPort(port, 'port', DEFAULT_PLATFORM_PORT),
        gatewayPort: text(options, 'gateway-port') ? installPort(text(options, 'gateway-port'), 'gateway-port', 0) : undefined,
        publicUrl: text(options, 'public-url'),
        skipImage: flag(options, 'skip-image'),
        skipPrepare: flag(options, 'skip-prepare'),
        start: flag(options, 'start'),
        dryRun: flag(options, 'dry-run'),
        json: flag(options, 'json'),
        update: flag(options, 'update'), overwrite, yes: flag(options, 'yes'),
        backupDir: text(options, 'backup-dir'), keepBackups: backupCount(options), confirmDelete: text(options, 'confirm-delete'),
        noRollback: flag(options, 'no-rollback'), resume: flag(options, 'resume'),
      })
      if (flag(options, 'json')) console.log(JSON.stringify(report, null, 2))
      else {
        console.log(`状态：${report.status}`)
        console.log(`程序：${report.prefix}`)
        console.log(`数据根：${report.dataRoot}`)
        console.log(`架构：${report.arch}`)
        if (report.backups) console.log(`原安装备份：${JSON.stringify(report.backups)}`)
        if ('backup' in report && report.backup) console.log(`安装备份：${report.backup}`)
        if ('plan' in report && report.plan) console.log(JSON.stringify(report.plan, null, 2))
        if (Object.keys(report.runtime).length) console.log(`运行时：${JSON.stringify(report.runtime)}`)
        console.log(`自启动：${report.autostart}`)
        if (report.image && (report.status === 'planned' || report.image.loaded || report.image.reused)) {
          const action = report.status === 'planned' ? '计划使用' : report.image.loaded ? '已导入' : '已复用'
          const selection = report.image.selected ? '，已设为新建实例的默认镜像' : ''
          console.log(`标准 Runtime 镜像：${action} ${report.image.tag ?? report.image.id ?? ''}${selection}`)
        }
        if (report.rewritten.length) console.log(`路径已重写：${report.rewritten.length} 个文件`)
        if (report.oldReferences.length) console.warn(`仍存在旧路径引用：${report.oldReferences.length} 处`)
        if (report.pendingInstances.length) console.warn(`待重建实例：${report.pendingInstances.join(', ')}`)
        for (const warning of report.warnings.filter(message => !report.image?.reused || message !== '复用主机上现有的所选 Runtime 镜像；未重复导入归档')) console.warn(`警告：${warning}`)
        if (report.sensitive) console.warn('安装包包含敏感数据根；请限制分发范围。')
      }
      return 0
    }
    throw new Error(`未知命令：${command}`)
  } catch (error) {
    console.error(`dsh-deploy: ${error instanceof Error ? error.message : String(error)}`)
    return typeof error === 'object' && error && 'exitCode' in error && error.exitCode === 2 ? 2 : 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main()
}
