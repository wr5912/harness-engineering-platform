# harness-engineering-platform 项目协作说明

默认使用中文交流、写说明和提交；命令、接口字段、稳定 ID 和错误码保留原文。遵从用户明确指定的语言。

## 项目定位与工作方式

- 【判断】以现有任务和可见结果为目标。能直接可靠实现的需求直接开发，技术或效果不明时先验证。修复共同根因、直接调用链和失败恢复，保留已有正常路径及并行改动，仅交付当前任务需要的能力。
- 【判断】复用锁定 DSH 的原生会话、执行循环、交互和权限。管理身份、工具与业务能力使用原生 AGENTS、Skill、Preset、配置和公开插件入口；平台提供导航、容器及业务工具。禁止修改 DSH 源码、复制原生会话能力或给会话附加平台资格、白名单、审批及重复的上下文注入。既有“思考中”文案保留原生计时、动画、无障碍与交互。具体适用范围见[平台运行规则](packages/tooling/hep-deploy/platform-support/AGENTS.md)。
- 【判断】可恢复的数据、故障隔离、可重复安装升级和外部变化韧性是准生产的交付条件。保持单一 PostgreSQL 和审计表，复用现有账号角色及服务端授权，避免平行审批、租户或运行存储。[数据归属](docs/adr/0001-data-ownership.md)。
- 【判断】优先通过管理助手验证实际业务任务，只有源码、构建、审查和 Git 由研发工具直接维护。外部接口可用隔离 Mock，明确其边界与证据层。执行第三方脚本、写外部状态、发布和破坏性操作按用户授权及实际目标核对。
- 【判断】平台热更新、原生重载和页面刷新优先。业务实例按需定向重启；先核对在途任务、持久状态和影响范围，保留应有的 HOME、会话、端口和配置。构建或提交本身无需重启。远端操作以用户本次明确授权为准。
- 【判断】MCP 管理、Runtime 标准镜像和独立包边界分别按[镜像与 MCP 决策](docs/adr/0003-images-mcp.md)和[部署规则](packages/tooling/hep-deploy/AGENTS.md)办理。第三方故障只影响相应服务或可选能力。上游协议检查见 C-EXT-01、C-EXT-02。

## 程序与数据工作区

本仓维护平台程序、Runtime 适配器、MCP 框架、研究工具和平台测试。宿主在独立数据仓维护来源登记、组合编排及部署定义。平台与业务的独立发布插件分别由 dsh-platform-plugins、dsh-business-plugins 维护。business-agents 的 `agents/<id>/` 单处维护业务需求、设计、`evaluation.md` 和原生 Harness。管理身份、Skill、Preset 和 Profile 由 platform-manager-dsh-home 维护。开发工具阅读业务角色文件时保留研发身份。见[归属与迁移顺序](docs/adr/0001-data-ownership.md)。

## 开发对象与修改边界

【判断】业务资产的 schema、专属实现和行为测试由业务仓维护。平台通过版本化的业务资产合同校验及消费 Harness，通过 DSH 公开 API 装载插件。业务仓的提交检查使用可查版本的工具或本仓入口。见 [ADR-0006](docs/adr/0006-business-asset-contract.md)。

【判断】正式插件按功能节点分别维护 workspace 包，依赖统一经过所有者的公开出口。插件设计、评审和调试先读取官方 `cordis-plugin-development`，组合、Preset 和 Realm 调整先读取 `editing-cordis-compositions`。调整迁移、构建或验收方法，先核对本机 DSH 官方源码的对应规范、入口和门禁。以锁定 DSH Runtime 的实际接口为准，沿调用依赖选择验证范围。目录、装配、验收和 Skill 来源见 C-DOC-04 与 [ADR-0009](docs/adr/0009-dsh-plugin-packages.md)。

【判断】插件迁移从实际 CLI、Loader、Runtime 和部署入口查直接依赖及反向消费者，含仍加载旧路径的制品。先在当前工作树复现和通过最小的入口、装载或行为测试，共享依赖收口后运行全仓门禁。影响 18120 时，按共同依赖成组预检、`prepare` 和 `restart`。现场核对监听 PID 与启动时间、实际装载路径和候选摘要、readiness 及受影响功能。

【判断】工作区 ID、程序根、数据根、管理 HOME 与业务来源分别按实际入口解析。管理助手仅绑定 `manager-workspace/`，使用其中获授权的业务工作树。数据仓位于集成根，由宿主维护，管理助手通过平台接口查阅编排及其他授权数据。DSH Session、HOME、附件及缓存按运行生命周期管理，业务资产回到所属 Harness。Git 的来源锁见 C-SSOT-01，环境与端口见 C-CFG-01、C-CFG-05、C-PORT-01。

## 研究演进

【判断】当前 Harness 从业务仓工作树或 Git tag/commit 解析，历史 Experiment/Candidate 只作历史证据。保持历史身份、Run、决定和原始输入。当前评测口径见业务仓 `evaluation.md`，每次 Run 冻结完整输入、实际来源提交和摘要；口径变化后重跑受影响的比较。独立核对来源解析、实际装载、运行效果与可复现性。具体方法由[管理助手研究方法](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/docs/harness-research/README.md)与[数据契约](docs/platform-design/03_存储架构与数据契约.md)维护。

## 文档与数据质量

- 文档归档、相对链接和行为测试见 C-DOC-01、C-DOC-02、C-DOC-03。生成物和记录分别见 C-SSOT-06、C-SEC-01。
- 【判断】执行[七仓文档原则](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md#文档保留与退役)。已实现功能优先用命名、类型、诊断和测试讲清行为。审查新增与保留材料，精简为边界、设计理由、必要操作与恢复条件。见[设计入口](docs/platform-design/README.md)、[术语](docs/项目术语表.md)及[归档](docs/ARCHIVE.md)。
- 【判断】业务文档先定位其 Agent，再经统一的[归属及校验合同](docs/platform-design/03_存储架构与数据契约.md#业务文档归属与校验)写入或导出。技能、组合与数据索引遵循[管理 HOME 的层级入口](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/AGENTS.md#层级索引与按需阅读)。
- 【判断】密码、Token、API Key（含 LLM API Key）、证书和私钥可按任务需要随所属配置提交。每份凭据仅有一个所有者，平台内部密钥不得注入业务实例。普通日志、研究证据、Memory 和纠错记录保持无凭据。C-SEC-01。
- 【判断】Memory 仅辅助当前可信研发上下文。易变事实回到源码或现场核对；长期规则和运行记录各写其事实源。用户指出错误并要求修正时，按 `.agents/skills/ai-correction-log/SKILL.md` 追加一条适用经验，原记录保持原样。

## 文件与命名

【判断】Agent ID、Skill 和目录用小写 kebab-case。历史版本和 Run 以固定来源身份读取，保留既有 ID；当前业务来源使用 `business:<agent-id>[@<tag或commit>]`。测试 Harness 使用 `zz-test-<runid>` 和 `ephemeral`；只创建有真实内容及明确归属的资产。

## 分支与开发工作流

【判断】新建分支使用 `<feat|fix|docs|refactor|test|chore>/<PLATFORM|AGENT>-<topic>`，对象按主要任务，主题用小写 kebab-case，已知业务对象时包含 Agent ID。平台用 [dsh-platform-development](.agents/skills/dsh-platform-development/SKILL.md)，业务 Harness 用[管理助手 workspace-management](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/skills/workspace-management/SKILL.md)。不追溯重命名其他分支，跨对象按实际影响验证。

【判断】提交前逐仓核对暂存范围、实际验证以及直接消费者。标题写动作与对象，正文交代原因、影响和验证。按用户授权推送到约定的目标分支 后核对远端 SHA；无相关变化时只核对状态。C-COMMIT-01。

## 开始工作前

【判断】确认用户要讨论、审查还是实施，核对真实对象、工作树和直接消费者。审查代码、方案、文档和 Harness 前读取[七仓审查原则](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md)，查直接相关的[纠错记录](docs/AI纠错记录/)和[规范适用范围](docs/standards/SOURCES.md#适用范围)。

## 界面交付质量

【判断】前端变更沿[插件目录规则](packages/tooling/hep-deploy/platform-support/plugin/AGENTS.md)完成实际页面、交互、异常和恢复核验。

## 验收层级

- 受影响套件见[平台验收入口](docs/acceptance.md)，报告与证据见 [ADR-0007](docs/adr/0007-acceptance-evidence.md)。完成前执行 `hep check`，失败先修复或登记附理由、期限的豁免。[执行点](docs/adr/0002-checks.md)。
- 【判断】区分文件与构建、静态与 Mock、实际 DSH 和页面、真实业务 Run、现场部署与远端同步。写清每项已验证结果、失败和未知，保留回执。界面、运行、部署的具体交付规则分别见[插件](packages/tooling/hep-deploy/platform-support/plugin/AGENTS.md)、[运行时](packages/runtime/hep-business-runtime/adapter/AGENTS.md)和[部署](packages/tooling/hep-deploy/AGENTS.md)。
- TypeScript 新增代码见 C-TS-01，测试发现见 C-TEST-01，复杂度见 C-REV-01，异步与外壳依赖隔离见 C-ISO-01、C-ISO-02。

七仓集成时，从本仓启动 Codex 先读 `../AGENTS.md` 的「研发任务分流」，按控制仓路径读取相应 Skill。其余研发沿本仓规则执行。控制仓入口见 [hep-lab](https://github.com/wr5912/hep-lab/tree/feat/PLATFORM-quasi-production-20261122)。
