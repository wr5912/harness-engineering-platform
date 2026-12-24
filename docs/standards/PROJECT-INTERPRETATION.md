# 项目规范解释

本文说明受控来源在 `harness-engineering-platform` 平台开发与研究工具实现中的适用范围，区分当前合同、设计输入与后续能力。管理助手的业务方法与原则由独立 DSH HOME 维护；本文保留程序需要兼容的资产与证据合同。来源版本和本地术语修订身份由 `SOURCES.md` 维护。

## 1. 当前权威顺序

1. 根级 [`AGENTS.md`](../../AGENTS.md) 定义当前项目定位、平台开发与 Harness 研究的边界及协作原则。
2. 本文解释受控来源如何适用于平台建设及对应研究任务。
3. 《Harness Repo 目录结构设计说明（v1.1）》和《Harness Asset Repository 规范（v1.0）》作为目录与资产模型的设计输入；保留来源版本、原摘要与本地修订摘要，不要求把其中每个生产化目录都物化。
4. `agent-engineering-spec` 锁定提交提供任务分流、多轮澄清和外部资产复用参考；本项目通过现有开发技能采用适用部分，不直接继承其生产交付合同。

项目以平台建设和实际需求为主线，技术不确定时开展必要研究并将有效成果转化为功能。Research Mode 是业务 Harness 研究的方法；平台功能、工具和适配器按项目路径实施与验证，不以完成全部研究阶段为前提。

受控来源中的稳定 Baseline、生产 R1/R2/R3、审批、安全控制映射和部署流程不自动成为当前要求。只有实际使用需求涉及这些能力时才明确范围与合同，并复用已有资产、来源和证据，不因项目定位变化重做已验证能力。

管理助手 HOME 原生技能目录中的 `skills/workspace-management/` 是新建、迁移、修改和优化 Harness 的对话入口。它按需求清晰程度组织澄清、计划、执行与验证，并复用资产清点和研究评估技能。当前 Harness 写回业务仓，比较、观察与判断按当前 Run 和证据合同保存。

### 平台设计输入的适用关系

平台设计的维护入口为 [platform-design/README.md](../platform-design/README.md)。现行研发规则由根级 AGENTS.md 维护，实际验收与阶段资料按 [ADR-0007](../adr/0007-acceptance-evidence.md)定位。R0–R5 和原始项目修改草案属于[历史设计](../ARCHIVE.md)。数据合同见 [03](../platform-design/03_存储架构与数据契约.md)，当前工程实施以需求、授权及可观察的验收条件为准。

## 2. Baseline、Experiment 与 Decision

当前比较用 `business:<agent-id>` 或固定 Git tag/commit 选择业务来源，不创建 Experiment/Candidate。以下 Baseline 和 Experiment 字段用于定位既有只读记录。

历史 Baseline 记录比较起点：

- `git:<40 位 commit>`：以某个 Git 提交为对照；
- `release:<agent-id>-v<semver>`：以已有 Research Release 为对照；
- `none:first-experiment`：首次实验没有既有对照。

历史 `evolution/experiments/<id>/` 记录包含同代主线、特性和变体身份。迁移后的旧身份及 Run 按固定来源只读解析，参见[存储架构与数据契约](../platform-design/03_存储架构与数据契约.md)。典型记录包括：

- `change.yaml`：Experiment 身份、Baseline 引用、状态，以及完成后的结果；
- `hypothesis.md`：为什么修改、预期观察和停止条件；
- `candidate/`：本次要比较的 Harness 工作树；
- `evaluation/`：方法、观察、证据或总结；
- `decision.md`：`adopt`、`continue`、`reject` 或 `inconclusive` 的理由。

研究失败、停止和证据不足都是有效结果。只有实际运行值得复现时才创建 Run；只有某个研究版本值得独立保存和复用时才创建 Research Release。

## 3. 评估规模和事实边界

Evaluation 的规模由假设和拟得出的结论决定，不设固定 Case 数、固定输入数、R1/R2/R3 或全局安全用例门槛。

- 早期探索可以使用一个或少量高价值输入。
- 要扩大结论范围时，补充覆盖、反例和必要回归。
- 同一次比较运行期间保持 Harness、输入和判断口径稳定；口径变化后重新运行受影响部分。
- 每个 Agent 的当前业务测试只在 `evaluation.md` 维护；同一 Case 的名称、用户输入和预期结果聚合在一起。Experiment 不保存本地评测计划；Run 锁定所选 Case 的完整快照，作为不可编辑的执行事实而不是维护投影。
- 版本与变体共用的业务预期、稳定 API 能力命名及环境适配，统一遵循管理助手 HOME 的[评测口径与输入](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/docs/harness-research/evaluation-and-evidence.md#口径与输入)；平台用例工具与生成说明引用该口径。
- 原始观察不得为了形成漂亮结论而静默改写；重新执行使用新的 `run_id`。

当前运行记录位于：

```text
evolution/runs/run-<UUIDv4>/
```

Run 至少记录实际来源、Git 提交及 dirty 状态、输入、逐项观察、失败和限制。静态检查或技术探针只能支撑其直接覆盖的结论。

## 4. Candidate 与 Research Release

`candidate/` 是历史 Experiment 使用的工作树目录。当前开发在业务仓编辑原生 Harness，固定 Git 来源为只读。

Research Release 位于：

```text
releases/<agent-id>-v<semver>/
```

它用于保存值得复用的研究版本，必须自包含、不可变、可校验，并至少包含：

- `manifest.yaml`：身份、来源 Experiment、来源提交、评估引用、Runtime 兼容范围和制品摘要；
- `harness.yaml` 与实际 Harness 资产；
- `runtime.yaml`：重建所需的非秘密 Runtime 条件；
- `artifact-manifest.json`：逐文件摘要；
- `README.md`：用途、复现步骤、已知限制和非生产声明。

Research Release 不表示生产可用、上线批准或已经完成生产安全治理。Git Tag 不是 Release 制品；Release 也不能包含 Session、缓存、附件、LLM API Key 或整个 `$DSH_HOME`。平台和实例凭据如需版本管理，保存在 Agent 的实例专用路径，不打包为 Harness Release。

本项目不维护 `evolution/baselines/` 和 `agents/<agent-id>/current/`。前者与 Git/Release 重复保存版本，后者会制造可变别名和第二份镜像；删除这两层后，具体引用仍能精确恢复研究版本。

## 5. DSH 装载与运行状态

Harness 资产说明“要装载什么”，DSH Runtime 负责实际装载和执行。源码修改不等于当前 Session 已经生效；需要用新进程或新 Session 核对实际来源和用户可见行为。

宿主开发会话可以修改授权范围内的业务 Harness，DSH 被测容器只读装载所选来源。参考答案和判断材料留在评测端。

Runtime 的 Session、设置、缓存和附件位于独立数据根，不进入 Candidate 或 Research Release。平台和实例凭据（包括 LLM API Key）可以随所属配置纳入 Git，并由环境或凭据文件注入；不按凭据类型或文件名设置提交禁令，具体遵循根级规则。

当前平台通过系统全局 DSH 装载 Cordis 扩展，提供首页、管理对话、智能体管理、评测中心、实例管理及 MCP 管理。页面从业务 Harness 和固定 Run 读取事实，运行操作复用 `dsh-dev`、`packages/tooling/hep-deploy/platform-support/hep eval` 与 Run 工具。组合、启动、插件和独立 HOME 见[平台设计方案](../platform-design/02_系统架构与部署设计.md#当前最小平台接入合同)，验证入口见[当前套件](../acceptance.md)。

## 6. 三层验证

本项目只维护以下三层结论：

| 层级 | 结论对象 | 主要证据 |
|---|---|---|
| 项目与工具链验证 | 仓库规则、CLI、来源解析、容器接入、全局 DSH 平台接入 | [当前套件](../acceptance.md)的实际报告与技术探针 |
| Experiment Evaluation | 某项 Harness 变化在声明范围内的效果 | 假设、输入、Run、观察、Decision |
| Research Release 复现 | 某个不可变研究版本能否恢复并重新装载 | Release 清单、摘要、复现记录 |

三层不能互相替代，也都不构成生产部署验收。进程存在、端口监听、HTTP `200`、`/health`、文件可见或机器校验通过，只能证明对应局部事实。

## 7. 命名与物化

- Agent ID、技能名和普通目录使用小写 kebab-case。
- 当前业务版本以 Git tag 或提交固定，历史版本与变体保留原身份。见[文件与命名](../../AGENTS.md#文件与命名)。
- Research Release 使用 `<agent-id>-v<semver>`。
- Run 使用 `run-<UUIDv4>`。
- 只有出现真实资产、观察或复用需求时才创建目录；不使用空文件或占位报告伪造完整性。
- 外部来源原貌和迁移记录放在 `evolution/history/imports/`，不作为现行 Harness 的第二份可编辑事实源。

## 跨框架已有实例接入

2026-11-02 的明确需求将已有实例登记和统一访问扩展到 DSH、AgentScope、OpenCode。管理助手、默认 Harness 与 Research Mode 仍使用 DSH；接入对象保留原框架，不通过迁移 Candidate、伪造 manifest 或假定源码摘要接入。平台适配、机器凭据与模拟资源按工程验收验证，不自动创建业务 Experiment。本期采用真实框架模拟远程实例和模拟业务资源，不代表真实远程部署或业务服务兼容已经验证。具体合同由[核心接口](../platform-design/04_核心业务闭环与服务接口.md#cross-framework-access)及其引用维护。
