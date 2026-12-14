# hep-context

绑定管理助手的真实工作区、业务仓和锁定 Runtime 身份。沿用原生 DSH Loader ID `hep-context` 和已公开的 Cordis 服务。包内测试由平台 `test-plugin` 套件发现。

`platformContext.workspaceId` 与 `platformContext.mcpCompositionsConfigPath()` 读取启动时绑定的工作区。工作区身份变化后，这两个入口会拒绝读取。

`./platform-entry` 负责管理入口校验、进程代次和工作区投影。独立启动与部署直接读取同一公开源码，管理宿主通过包公开出口加载。

`./workspace` 解析管理工作区、业务来源根和会话目录归属。`./manager-home` 解析管理 HOME。`./manager-task-files` 管理任务目录和活动记录，`./manager-task-retention` 按同一合同盘点与清理到期目录。任务 CLI、部署和宿主共用这些源码入口。

`./repository-remotes` 核对 Git 来源身份，按本机网络选择已登记业务镜像的尝试顺序，并保留自定义来源地址。工程迁入和管理助手仓库操作共用此合同。

`./paths` 解析程序根、数据根、工作区定位和实例状态目录。冷启动、安装与镜像准备可直接读取同一份公开源码。未提供程序根环境变量时，从该合同在程序树中的位置解析程序根。

`./environment` 读写平台与实例的字面量环境文件，合并配置层与命令覆盖。`./environment-schema` 维护默认值、作用域与校验，`./config-lock` 提供配置写入共用的文件锁。冷 CLI、部署、宿主和实例登记读取相同合同。

`./listen-address` 供管理启动与初始化校验 IPv4、发现默认监听地址并检查端口占用。`./runtime-environment` 组装管理 HOME、扩展和模型凭据环境，按照调用方的 `PATH` 查找解释器，并在同一进程中委托启动。两项均可在构建前由冷 CLI 装载。

[`./model-credential`](contracts/model-credential.ts) 按环境来源绑定受管凭据文件和模型提供方。平台启动仅注入所属提供方的原生引用。托管实例、独立交付、评测及 SDK 子进程使用同一合同去除原启动进程标记的平台注入值，并保留调用方显式提供的原生凭据。

[`./strict-json`](contracts/strict-json.ts) 供启动、评测、部署和研究工具读取 JSON 对象。拒绝同一对象中的重复键。文件入口检查字节数和 UTF-8 编码。

[`./program-io`](contracts/program-io.ts) 按所选程序根解析 CLI 与包的公开源码入口。实例登记、MCP 登记和业务权威复用该合同，现行根的声明缺失或入口无效时停止装载。历史入口仅从所属程序根读取。

[`./business-default`](contracts/business-default.ts) 供管理设置、托管和独立入口读取当前业务默认模型及实例覆盖。配置保存按当前修订校验，模型变更与启动共用策略锁。历史格式仍可用于读取迁移所需信息。

`./applied-platform` 读取已准备的平台启动绑定，校验工作区身份、数据根和业务来源。管理启动、工作区合同与部署准备沿用同一个读取入口。

[`./sha256-file`](contracts/sha256-file.ts)分段读取文件并返回 SHA-256，备份证据和部署清单使用同一入口。

[`./source-tree-digest`](contracts/source-tree-digest.ts)按调用方声明的源根、文件顺序、相对路径和字节计算实现摘要。MCP 扩展构建使用这个公开入口。
