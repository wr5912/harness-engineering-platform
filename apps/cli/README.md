# 平台 CLI

`apps/cli/hep` 是产品命令入口。入口选择运行环境，随后由 `hep.mts` 负责参数分派、工作目录、子命令输出和退出码。各子命令在所属模块实现。

`packages/tooling/hep-deploy/platform-support/hep` 为已安装脚本、控制仓和运维文档提供单一兼容入口。两条命令共享同一套参数和 JSON 回执。`data` 和 `mcp` 的相对文件参数以调用目录解析，其余领域使用程序根。

平台生命周期通过 `manager-start.mts` 解析启动参数并输出预览。部署工具的 `./manager-launch` 解析程序根、数据根及管理 HOME，校验原生 Skill 发现根，并在私有工作区直接启动锁定的 DSH。

首次启动需要浏览器初始化时，部署工具从所选程序根运行 `manager-initialize.mts`，通过原私有描述符接收实际数据根。应用调用部署工具的 `./bootstrap-preflight` 与 `./bootstrap-server`，安装与浏览器共用工作区初始化实现。

`hep config` 由 `config.mts` 分派校验、解释和保存，复用 H01 的环境文件、默认值和写锁合同。平台与控制仓入口均可直接用 Node 读取配置。

`hep paths` 和冷启动共用 `paths.mts`。冷启动从所选程序根的应用清单解析 `./paths`。入口缺失、声明失效或指向另一程序根时停止。

`hep eval` 以 Node.js 调用评测适配器，`agent cases/*`、`agent eval/*`、`agent runs/*` 和 `agent datasets/*` 各自使用评测侧的现有接口。`hep data reconcile instances` 和 `hep data reconcile audit` 使用当前 PostgreSQL，平台停止时也可执行。评测域维护和 Decision 的登记与导出复用 H06 接口与 H14 存储合同。

业务控制对账由 `business-reconcile.mts` 分派，H04 提供业务控制接口，H14 核对 PostgreSQL 登记和投影。

新安装介质声明 `apps-cli-v2`，核对可执行入口、应用清单和数据对账入口。历史介质用于核对旧部署证据。

`hep data task-files` 的参数和回执由 `task-files.mts` 处理，管理工作区身份、任务目录和文件摘要由 H01 提供。用 `inspect` 查看任务的 `expires_at`，用 `prune` 盘点到期目录，符合在线空闲、目录锁、进程占用和挂载条件时可用 `prune --apply` 清理。`hep mcp` 和 `hep data doctor` 由 `mcp.mts` 分派，配置、合同和对账由对应插件通过公开入口提供。版本化介质按其实际分派核对对应文件。

`hep db`、`hep data cutover-check` 和 `hep data audit-backlog` 由应用分派。H14 提供 PostgreSQL 连接、迁移和持久化合同。`hep db` 通过部署工具的 `./database-lifecycle` 调度本地数据库，宿主启停、备份和恢复分别复用 `./postgres-core` 和 `./postgres-archive`。

数据库恢复先核对安装回执、归档和目标 PostgreSQL 的归属，再从所选程序根的 `./postgres-projections` 重建投影。

`hep gc --dry-run` 列出可清理的工作区资源，以及宿主上保留的容器、镜像及原因（`retained`）。`hep gc --apply` 逐项复核归属、保留期、Run 和发布回退引用后执行。使用 `dsh-deploy runtime-image-prune --dry-run` 预览共享 Runtime 回收，同时核对其他工作区和已停止容器的镜像引用。`hep doctor storage` 只读汇总各类文件的容量。

`hep instance` 通过 Node.js 分派实例操作。`hep instance --help` 列出公开命令和简要说明。启动和重载的选项分别用 `hep instance up --help` 和 `hep instance reload --help` 查询。

托管实例运行适配器从所选服务根读取 `./instance-io` 的声明，调用 `instance-io.mts` 处理登记子进程的参数和回执。H14 提供数据库事务，H07 提供登记后的投影。登记、评测与介质文件按照 H01 的公开合同选择各自入口，声明缺失或文件越界时停止。

评测 Run 的存储子进程从所选服务根解析 `./evaluation-io`，冻结 Run 时记录实际入口及声明的摘要。核对已冻结 Run 时使用其记录的程序根和摘要。

产品命令及兼容路径的本地验收用例位于 [CLI 测试](tests/cli.test.mjs)，目录与兼容转发由 `hep check --id C-DOC-04` 检查。

`hep agent` 从本应用的 `agent.mts` 分派资产、工程、算力变体、评测和 SDK 动作。`agent-management.mts` 调用各所有者的公开操作合同，保持本地命令和管理路由的动作语义一致。
