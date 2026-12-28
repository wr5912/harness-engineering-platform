import { defaultUserDataRoot } from '../../host/hep-context/contracts/paths.ts'
import { DEFAULT_PLATFORM_PORT } from '../../host/hep-context/contracts/environment-schema.ts'

export const usage = `用法：
  dsh-deploy agent-runtime-update --prefix <安装目录> [--program-root <目录>]

  dsh-deploy agent-cleanup --prefix <独立智能体安装目录>
    移除该安装的容器、网络和安装介质，保留标准镜像、Harness、HOME 和会话。

  dsh-deploy mcp-migrate [--program-root <目录>] [--data-root <目录>] [--dry-run] [--json]
    将当前 MCP 配置、组合与运行数据归拢到数据根 mcp；核对空闲后激活，失败恢复。

  dsh-deploy lfx-artifact-export --composition <已发布组合ID> [--data-root <目录>] [--artifacts-dir <目录>]
    写入已发布的冻结编排源制品和数据工作区内容锁。pack 可用同一 --artifacts-dir 读取。

  dsh-deploy runtime-image-{readiness|list|inspect|validate|register|import|select|sync|usage|update-instance|rollback|prune}
    管理本机标准 Runtime 镜像；只记录环境默认值和实例回执，不修改工作区源码。

  dsh-deploy pack-platform-update --release-root <HEAD 冻结安装介质目录> --signing-key <签名私钥> --out <制品 ZIP>
    从完整安装介质选取程序、平台插件和预置管理资产并签名。

  dsh-deploy sign-platform-update-catalog --input <出包回执中的 release 数组> --signing-key <签名私钥> --out <catalog.json>
    签发各架构和升级起点可用的版本目录。

  dsh-deploy verify-platform-update (--bundle <制品 ZIP> | --bundle-root <制品目录> | --bundle-url <HTTPS 地址>)
    --trusted-key <本机受信公钥> [--preview]
    核对签名、摘要及兼容性。预览列出程序改动、冲突和应保留的管理 HOME 覆盖。

  dsh-deploy prepare-platform-update --bundle <制品 ZIP> --trusted-key <本机受信公钥> [--transaction-id <UUID>]
    记录升级预检及在途任务，可携带原事务编号和同一份制品重试。
  dsh-deploy apply-platform-update (--bundle <制品 ZIP> | --bundle-root <制品目录> | --bundle-url <HTTPS 地址>)
    --trusted-key <本机受信公钥> --transaction-id <UUID>
    提交已预检的事务，由独立执行器切换并回读平台。
  dsh-deploy platform-update-status --transaction-id <UUID>
    查询升级阶段、回读和回退结果。
  dsh-deploy recover-platform-update --transaction-id <UUID>
    恢复中断事务的原程序和预置管理资产。
  dsh-deploy account-recover --username <admin|superadmin> [--data-root <路径>]
    在本机交互终端初始化或恢复管理员密码，输入内容不显示。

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
    --plugin-profile <platform|management> 选择一个宿主插件消费方
    --plugin-release <SHA256|none> 选择已保留的发布批次，或清除该消费方的选装
    --expected-plugin-profile <摘要> 应用预览中的批次、目标与现场装载记录
    --extension-id <ID> 选择当前数据工作区已登记的 MCP 扩展
    --extension-artifact <目录> 原生构建制品目录
    --extension-base-sha256 <摘要> 旧 plugin.js 的 SHA-256
    --extension-candidate-sha256 <摘要> 候选 plugin.js 的 SHA-256，四项扩展参数须同时指定
    --interrupt-session-id <ID> 定向更新仅允许中断此明确授权的在途原生会话，其他任务仍阻止应用
    定向扩展和宿主插件更新沿用原平台服务，启动与恢复分别等待就绪。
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
    --source business:<ID>[@<tag或commit>]  业务仓当前 Harness 或固定 Git 版本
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

  dsh-deploy relocate --workspace [--prefix <程序仓>] [--dry-run | --resume]
    按目录合同切换本机源码工作区的数据根，程序仓默认取当前工具所属仓。
    --dry-run                    只读核对新旧根与占用情况
    --resume                     恢复中断的事务，回到迁移前的布局

  dsh-deploy verify [选项]
    --prefix <目录>              程序安装目录，默认当前程序根
    --data-root <目录>           数据根，默认统一环境中的当前数据根
    --url <地址>                 可选：核对受管进程与登录后的工作区清单

  dsh-deploy install [选项]
    --update                     备份原安装后全量更新，保留现场配置、凭据和运行状态
    --overwrite ask|backup|purge 已有安装的处理方式，默认交互询问
    --yes                        非交互确认指定的覆盖方式
    --confirm-delete DELETE      存在未推送提交时确认直接清除
    --confirm-purge <摘要>        按全量更新预览确认永久清除旧版本的独占数据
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
