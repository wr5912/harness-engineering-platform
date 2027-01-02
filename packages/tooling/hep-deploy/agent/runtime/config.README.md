# 独立智能体配置

可使用随包安装器 `./install.sh --archive <独立包.zip>`，也可解压 ZIP 后在包目录运行 `./dsh-dev install`。两种入口按 `manifest.json` 中的 Agent ID 安装到当前系统账户的 `~/standalone/<agent_id>`。安装时核对部署身份与目标目录。已登记实例在原目录执行 `./dsh-dev up`、停止和配置命令。缺少 Docker Engine 或 Compose 时使用 `host-resources/` 离线准备，首次准备需 root 和 systemd；运行时按需导入 `images/dsh-runtime.tar`。完整用法见 `./dsh-dev help`。

`deployment.env` 保存端口、访问主机、运行用户和容器项目名。同一主机部署多个 Web 副本时，分别设置 `AGENT_PORT`；容器项目名默认按安装路径区分，也可用 `COMPOSE_PROJECT_NAME` 指定。`AGENT_HOST` 设为 `localhost` 或 `127.*` 时，Web 端口仅发布到对应的宿主机回环地址，`localhost` 对应 `127.0.0.1`。启动器根据部署配置生成 `state/compose.yaml`，使用标准镜像并保持 HOME 可写。现场调整写入 `config/deployment.env`。

打包时读取业务 Harness 根下的 `deployment.env.example`，将选定的公开连接参数写入 `config/deployment.env`。巡检台账入口使用 `INSPECTION_ASSET_URL`，现场可直接调整该配置。凭据使用 `./dsh-dev configure` 设置。Web 环境配置变更后运行 `./dsh-dev up --replace`。

标准镜像不内置代理。可在 `deployment.env` 或包根 `.env` 中设置 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`（兼容小写），修改后重启。默认 bridge 网络连接宿主机代理应使用 `http://host.docker.internal:7897`，代理需监听容器可达的地址；使用 host 网络或容器内代理时才用 `http://127.0.0.1:7897`。`NO_PROXY` 中加入模型及 MCP 的内网地址可让这些请求直连。

默认 Harness 为包内 `harness/`，包含 `harness.yaml` 和原生 `dsh-home/`。可用 `--harness-root /绝对路径` 或 `AGENT_HARNESS_ROOT` 选择符合相同目录合同的外部 Harness 资产。安装目录的 `harness/dsh-home/` 是实例唯一的可写 HOME。Web 和 SDK 均将安装根的 `project-workspace/` 挂到 `/work/project`。首次运行用 `project_workspace.path` 指定的种子建工作区，无种子时建空目录，后续沿用其中的任务文件。执行暂存位于该工作区的 `.tmp/<UUID>/`。

独立 Web 实例默认使用可写工作区。在 `config/deployment.env` 设置 `AGENT_WORKSPACE_MODE=read-only`，再执行 `./dsh-dev up --replace`，即可将同一工作区切换为只读。本次执行的 `.tmp/<UUID>/` 仍可写。

`seed/standalone.json` 保存首次运行的模型与 MCP 配置。 `seed/environment.llm-api-key` 保存环境键与模型等连接凭据。Compose 仅将这两个文件作为初始化容器的 secrets；初始化会在 HOME 中为运行用户保存私有配置。包可能含凭据，应作为私有文件传递。初始化后，修改种子不会覆盖已保存配置。

网络安全运营专家的威胁研判子智能体和取证后推理共用 `deployment.env` 中的模型选择：

```dotenv
THREAT_ANALYSIS_MODEL_PROVIDER=local-qwen
THREAT_ANALYSIS_MODEL=Qwen3.8-27B
# 可选，目标模型支持的思考档位
THREAT_ANALYSIS_REASONING_EFFORT=off
```

前两项同时设置；同时留空则继承主智能体本次会话模型。Provider 名称须对应通过 `./dsh-dev configure --config-file config/模型配置.json` 导入的原生 `modelPatch`；模型地址与密钥在该 Provider 中统一配置。修改后运行 `./dsh-dev up --replace`，新的研判子任务使用新选择，已经运行的任务保持原选择。

JSON 配置使用 UTF-8、两空格缩进，中文直接保存为可读文字。手工修改后保持合法 JSON 即可。

现场模型、MCP、凭据和会话保存在 `harness/dsh-home/`。使用 `./dsh-dev configure` 交互修改，或 `./dsh-dev configure --config-file /路径/config.json` 导入 `modelPatch`、`defaultModel`、`mcp`、`environment`。Web 配置修改后执行 `./dsh-dev up --replace`；SDK 后续任务自动使用新配置。原生设置页保存的模型配置在重启后保留。

MCP 服务及组合执行器在平台运行。这里仅保存原生 MCP 客户端连接；平台不可达时相关工具会报错，其他对话能力仍可使用。离线包包含运行镜像与本地 Harness；远程模型、MCP、语音或外部业务接口仍须网络可达。

`manifest.json` 记录包身份、来源、镜像及完整 Harness 摘要，供检查和资产更新使用。详细导出证据保留在平台数据仓。归档旁的 `.sha256` 用于传输校验。`./dsh-dev cleanup` 停止并移除该实例的容器、网络和安装介质，保留 Harness、配置、HOME、会话及已导入镜像。

SDK 包将运行器、模块链接、Preset、Profile 和 Bootstrap 放在 `runtime/sdk-adapter/`。启动前核验格式与完整目录摘要，任务容器将该目录只读挂载到 `/opt/dsh-adapter`。初始化和任务容器从同一目录读取 Bootstrap、Preset 与 Profile。固定镜像提供原生 DSH 和官方 SDK 依赖。

使用 `dsh-deploy agent-runtime-update --prefix <安装目录>` 刷新原生独立包的运行器。程序须支持同一恢复协议，并匹配随包 Runtime 构建指纹。等 SDK 任务结束后更新。刷新会核验已登记的镜像和离线归档，保留原镜像登记及现场配置。若刷新进程中断，下次运行 `./dsh-dev` 会恢复更新前的运行制品和清单，并提示重新执行命令。

`./dsh-dev sdk-prepare` 初始化 HOME、检查当前模型配置并生成 SDK 调用选项，成功返回 `{"prepared":true}`。这个命令无需输入文件，生成选项后即退出。模型配置缺失时先执行 `./dsh-dev configure`。`./dsh-dev sdk-run --input-file <JSON>` 会使用同一准备入口，然后提交任务。

普通 SDK 任务使用可写工作区。`./dsh-dev sdk-run --input-file <JSON> --read-only` 为本次任务只读挂载同一工作区，单次执行的 `.tmp/<UUID>/` 仍可写。使用前核对当前安装器的参数说明。

### 本地受控 SDK

由部署方启用 `SDK_CONTROL_MODE=local`，在安装目录的 `state/sdk-control/` 保留宿主控制配置和登记。目录权限为 `0700`。登记固定 Harness 摘要、来源提交、运行镜像、V6 SDK 适配器、运行 UID/GID、机器主体、提供方以及绑定修订。宿主从权限为 `0600` 的 `runtime.json` 读取 `dshManifest`。该字段填写锁定版 DSH 的实体 `apps/cli/package.json` 的绝对路径。原生凭据从该目录下的私有 `.credentials.yaml` 读取，文本操作和提供方在同目录的 `config/business-access.json` 中声明。

受控的 `sdk-run` 和 `sdk-example` 使用只读工作区开启新会话，沿同一 CLI 路径运行。宿主在确认本次任务容器成功退出后放行文本，并回收临时操作文件。任务通过只读挂载取得 V6 中冻结的 R02 与本次运行所需文件。

若冻结的 Profile 声明完整原生 MCP 发布组，安装登记中的 `nativeMcpGroupIds` 须和声明逐组吻合。宿主从私有 `config/mcp-manager.json` 读取 H03 v2 配置。每个选中组只发布明确选定的工具。工具目录派发沿 H04 策略复核，原生客户端只得到本次会话的获准工具。平台管理工具、资源接口、连接凭据和宿主配置留在业务模型的可见范围之外。

签发组合组还读取 `config/mcp-compositions.json` 与其版本文件，以及 `config/mcp-contracts.json`。合同文件使用 `{schemaVersion:1, services:[{serverId,status,catalog}]}`，每条记录保存此前由 H03 接受的合同和就绪状态，`status.lkgDigest` 须与合同目录摘要一致。声明、索引、版本文件和已接受合同使用宿主所有的 `0600` 实体文件。本次运行期间文件变更会使旧许可失效。签发只读组合的每个外部 GET 都须取得当次机器授权。
