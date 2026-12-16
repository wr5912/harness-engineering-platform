# Harness工程平台

让智能体真正可用，持续变好。

Harness工程平台（Harness Engineering Platform，简称 HEP）是面向专业开发者与交付团队的业务智能体工程平台。

用成熟的原生 AI 执行能力，把领域知识、工具和业务流程建设成可验证、可持续改进、可移交运行的智能体工程。

[快速开始](#快速启动) · [接入已有智能体](docs/platform-design/27_跨框架接入使用说明.md#登记与访问) · [独立部署智能体](docs/platform-design/23_离线一键打包与安装.md#单智能体独立运行包) · [平台验收入口](docs/acceptance.md)

## 平台价值

1. **业务能力能够持续建设。** 技能、工具、插件、知识和配置沉淀为可维护资产，支持后续扩展与复用。
2. **每次改进都有业务依据。** 关联智能体版本、实际运行记录和评测结果，帮助团队判断业务效果的改善与回归。
3. **成果能够进入实际运行与交付。** 支持托管运行，符合打包条件的版本可导出独立运行包。团队可按明确的依赖范围部署、移交和维护。
4. **原生 AI 参与整个工程过程。** 用户提出目标，管理助手调用平台能力推进构建、评测和改进，并呈现可核对的结果。

## 当前能力

| 能力 | 用途与边界 |
|---|---|
| 智能体构建与迁移 | 从需求新建，或将已有工程迁入为可维护的 Harness 资产，用关键任务验证行为。 |
| 知识与工具复用 | 知识保留来源，能力按版本继承或融合；通过 MCP 与 OpenAPI 接入、组合和调试工具。 |
| 跨框架智能体接入纳管、安全评估与策略授权 | 已有 DSH、AgentScope、OpenCode 等实例可保留原 Runtime。平台管理访问入口和指定资源权限，原系统负责远端进程。 |
| 评测与持续改进 | 固定版本和用例逐例比较，区分业务效果与源码诊断，历史运行保留当时口径。 |
| 算力变体与验证 | 中算力可训练决策模型，低算力尝试代码执行；比较任务质量与资源证据，不预设等效或节省成本。 |
| 运行与独立交付 | 通过 Web 或官方 TypeScript SDK 使用；按需运行平台托管实例，或导出符合打包条件的独立运行包。 |

![平台六项能力全景](docs/assets/capabilities/overview.svg)

能力名称与展示规格由[前端设计规范](docs/platform-design/26_前端设计规范与原则.md#56-登录页特性轮播)维护。

测试命令和运行证据见[平台验收入口](docs/acceptance.md)。

## 快速启动

准备 Node.js `^24.22.3 || >=26.13.1`、pnpm、与[插件兼容声明](packages/tooling/hep-deploy/platform-support/plugin/package.json)匹配的系统全局 DSH，以及 Python 3.10+ 和 PyYAML。工作区控制工具只需要 Node.js 和 Git。业务实例另需 Docker 和匹配的标准 Runtime 镜像；目标架构与依赖准备见[源码主机部署](docs/platform-design/23_离线一键打包与安装.md#源码主机部署)。

```bash
git clone https://github.com/wr5912/harness-engineering-platform.git
cd harness-engineering-platform
./packages/tooling/hep-deploy/platform-support/dsh-platform start
```

五仓联合开发从工作区控制仓进入。`tools/hep-lab workspace init` 按固定提交准备四个独立子仓及开发 Skill。已有工作区可用 `workspace sync` 同步开发上下文，通过 `tools/hep-lab-repos status` 查看控制仓和四个子仓。 [工作区控制仓](https://github.com/wr5912/hep-lab)

Bootstrap 入口获取控制仓，并由控制仓的 `.hep/workspace.lock.yaml` 准备四个子仓。

```bash
./packages/tooling/hep-deploy/platform-support/hep-lab-bootstrap.sh --destination "$HOME/hep-lab"
```

打开终端给出的 `/hep/` 地址，按首次引导连接、克隆配套数据仓库或创建空白工作区。默认端口 `18120`；已有部署保留账号和配置。私有仓库使用主机已有 Git 认证；日志只记录初始化入口文件位置，不输出访问凭据。PyYAML 缺失时可先进入初始化页，平台准备阶段会提示补齐。

登录账号保存在数据根 `.hep/state/credentials/admin.json`；修改后重启生效，旧登录会话失效。查询和编辑不需要模型密钥；使用管理对话前，在“设置 → 模型”配置模型。管理助手的 DSH HOME 和 Session 位于工作区的 `platform-manager-dsh-home/`，启动和准备会保留；`.hep/state/` 的运行状态默认被 Git 忽略，凭据可按根级规则随所属配置提交，新主机须恢复必要状态或重新配置。完整条件见[平台接入合同](docs/platform-design/02_系统架构与部署设计.md#当前最小平台接入合同)。

使用配套数据后，在评测中心查看安全运营专家的 `U-INS-001` 与历史 Run：当前用例和运行时冻结预期分别显示，无需发起模型请求。空白工作区没有历史样例，可先连接配套数据。

```bash
./packages/tooling/hep-deploy/platform-support/dsh-platform status
./packages/tooling/hep-deploy/platform-support/dsh-platform start --dry-run
./packages/tooling/hep-deploy/platform-support/dsh-platform stop
```

Linux 主机可用同一个入口设置用户级自启动，AMD64 与 ARM64 使用相同的 systemd 文本单元：

```bash
source packages/tooling/hep-deploy/platform-support/tool-env.sh
./packages/tooling/hep-deploy/platform-support/dsh-platform autostart enable
./packages/tooling/hep-deploy/platform-support/dsh-platform autostart status
./packages/tooling/hep-deploy/platform-support/dsh-platform autostart disable
```

启用会固定当前程序根和 `HARNESS_ASSET_ROOT`，并启用用户驻留；不会重启当前平台。使用离线安装包的一键运行命令 `./install.sh --start` 时，安装器会在平台启动成功后自动执行同一自启动配置。主机仍需具备对应架构的 Node.js、Python、DSH 和其他运行依赖。自启动单元由 `~/.config/systemd/user/harness-engineering-platform.service` 管理。

源码更新使用 `./packages/tooling/hep-deploy/platform-support/dsh-deploy update --dry-run` 核对来源、制品与在途任务，再执行 `update`。生命周期、监听地址、打包安装和恢复见[部署说明](docs/platform-design/23_离线一键打包与安装.md)。

## 按任务查找

| 任务 | 入口 |
|---|---|
| 描述需求、构建、评测或改进智能体 | 首页或管理对话，见[核心服务接口](docs/platform-design/04_核心业务闭环与服务接口.md) |
| 接入已有框架的运行实例 | 实例管理 → 接入实例；[登记与访问](docs/platform-design/27_跨框架接入使用说明.md#登记与访问) |
| 启动或评测 DSH 业务实例 | [容器适配器说明](packages/runtime/hep-business-runtime/adapter/README.md) |
| 接入 MCP、维护工具分组或组合编排 | MCP 管理；[平台设计入口](docs/platform-design/README.md) |
| 交付单个业务智能体 | 版本 → 更多操作 → 导出独立运行包；[使用说明](docs/platform-design/23_离线一键打包与安装.md#单智能体独立运行包) |
| 配置统一网关 | `/hep/#/gateway`，见[业务访问与运行控制插件规范](docs/platform-design/20_业务访问与运行控制插件开发规范.md) |
| 浏览和操作平台 PostgreSQL | 设置 → 通用 → 数据库浏览功能，见[连接与授权配置](docs/platform-design/23_离线一键打包与安装.md#数据库浏览) |
| 排查平台运行故障 | [平台故障排查 FAQ](docs/troubleshooting.md) |
| 检查数据工作区 | `node scripts/check/validate-repository.mts <数据目录>` 执行[确定性合同检查](scripts/check/validate-repository.mts)。管理助手可按指定范围体检、预览整理与恢复 |

## 开发与资料入口

平台通过系统全局 DSH 装载 Cordis 插件，复用已有 CLI。平台托管的业务智能体由独立的 DSH 容器实例执行，默认数据工作区为 `~/harness-engineering-platform-data`。

平台入口加载 `packages/tooling/hep-deploy/platform-support/tool-env.sh`，通过 `HEP_NODE`、`HEP_PYTHON`、`HEP_PNPM` 及对应 `HARNESS_*` 变量定位工具。独立包准备与导出校验 Node.js `^24.22.3 || >=26.13.1`，托管实例登记、平台评测和 LFX 等操作还使用 Python 3.10+。构建、实例、评测和部署子进程沿用已解析的工具路径。直接调用脚本前先 `source packages/tooling/hep-deploy/platform-support/tool-env.sh`，或使用平台入口。

统一命令入口为 `packages/tooling/hep-deploy/platform-support/hep`。`packages/tooling/hep-deploy/platform-support/hep platform|deploy|agent|eval|instance|mcp <参数>` 分发到现有子命令，`packages/tooling/hep-deploy/platform-support/hep test env-check|check|test-fast|test` 先加载同一环境再执行验证。工作区初始化和五仓状态使用控制仓的 `tools/hep-lab workspace ...`。原有 `packages/tooling/hep-deploy/platform-support/dsh-deploy`、`packages/runtime/hep-business-runtime/adapter/dsh-dev` 等脚本仍可直接调用。

程序仓检查使用 `./.hep/hooks/hep-check`，读取本仓登记和棘轮基线。规则和离线检查包位于 [scripts/check](scripts/check/README.md)。

程序仓库为 [wr5912/harness-engineering-platform](https://github.com/wr5912/harness-engineering-platform)，配套数据仓库为 [wr5912/harness-engineering-platform-data](https://github.com/wr5912/harness-engineering-platform-data)。已有部署可以继续使用原本地程序目录，数据根、插件包名和标准镜像名不随仓库更名而改变。

程序、通用工具和研发 Skill 在本仓库；管理助手 Skill 在独立 DSH HOME；业务智能体的策划、需求、验收标准和当前 Harness 在 [business-agents](https://github.com/wr5912/business-agents)；Experiment、Run、Decision、历史证据和运行状态在独立[数据仓库](https://github.com/wr5912/harness-engineering-platform-data)。平台从 `HARNESS_ASSET_ROOT` 定位数据，并通过数据仓 `config/repositories.json` 定位 business-agents，不能靠启动目录切换来源。业务用例只维护在 business-agents 各 Agent 的 `evaluation.md`，历史 Run 保留冻结口径和来源提交。

- [AGENTS.md](AGENTS.md)：研发协作与双仓边界。
- [平台设计](docs/platform-design/README.md)：当前合同及待实现设计。
- [平台验收入口](docs/acceptance.md)：能力验证与缺口。
- [规范来源](docs/standards/SOURCES.md)与[项目解释](docs/standards/PROJECT-INTERPRETATION.md)：采用范围。
- [项目审查原则](docs/项目审查原则.md)：审查方法。

项目与工具链检查、Experiment Evaluation、Research Release 复现分别取证，均不替代生产验收。
