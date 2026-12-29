---
name: dsh-platform-development
description: 实施已授权的 DSH Harness 工程平台、通用 CLI 和 Runtime 适配器开发，按需研究技术并将有效成果融入功能，复用现有接入并验证受影响路径。业务 Harness 语义变化转入 workspace-management；仅编写页面开发任务清单使用 dsh-platform-task-list。
---

# DSH 平台开发

任务分类与分支选择遵循[根级分支与开发工作流](../../../AGENTS.md#分支与开发工作流)。本技能用于按实际需求建设平台和通用工具；已有可靠路径时直接实现，技术或效果不确定时先做必要研究或 POC，并在受影响路径验证后纳入功能。设计输入本身不构成具体任务的实施授权。

## 确定范围

- 阅读根级 `AGENTS.md`、`docs/standards/SOURCES.md` 和[平台验收入口](../../../docs/acceptance.md)，确定受影响的测试套件或用户旅程，以及可观察的完成条件。
- 核对目标入口、调用方、配置、构建与现有测试，检查 Git 工作树并保留已有改动。平台任务从[平台设计维护入口](../../../docs/platform-design/README.md)定位对应设计；涉及装载时读取[当前最小平台接入合同](../../../docs/platform-design/02_系统架构与部署设计.md#当前最小平台接入合同)。以当前源码和实际装载核实能力，不把计划当作实现。
- 涉及运行环境时先核对目标主机、工作树、实例、进程／端口与实际来源；按根级入口检索相关经验与术语。
- 需求足够明确时直接形成最小修改范围并实施，已有授权不重复确认；只有会改变目标或完成条件的缺失信息才需要澄清。
- 关键设计仍有可行的不同方案时，按同一输入、约束和验收条件比较，最后验证选定方案的集成入口。可独立核对的部分明确来源、范围及证据后并行处理。

## 实施与接入

管理助手接入按[平台运行规则](../../../packages/tooling/hep-deploy/platform-support/AGENTS.md)核对原生交互、工作区与插件边界；修改原生展示适配时核对对应行为测试。

优先复用 DSH 和本仓库已有能力。按根级工程语言取向维护源码与构建制品，检查同一变化直接影响的调用方、配置与消费者。

设计、评审或调试 Cordis 插件时，使用 DSH 官方 `cordis-plugin-development`。调整 Loader 装配、Preset 或 realm 时，使用 `editing-cordis-compositions`，按需查阅 `cordis-composition-reference`。版本及适用范围见 [DSH 插件分包规则](../../../docs/adr/0009-dsh-plugin-packages.md#硬校验与验收)。在目标 Runtime 核对服务键、装载位置和卸载行为。

打包、部署、增量更新或安装目录迁移使用[部署入口](../../../packages/tooling/hep-deploy/AGENTS.md)。先在真实工作树验证受影响路径，再按固定来源构建和验收受影响的安装或回退路径。

涉及 MCP 组合编排资产开发时，通过管理助手 HOME 的 [mcp-composition 公开入口](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/skills/mcp-composition/SKILL.md)交接业务目标、允许范围及当前编排身份，由其返回资产变更与分层验证回执。通用执行器、装载或接口缺口由研发处理，再回到管理助手复验；未知回执先查询原结果，不重放调用。接口、组件及执行事实以源码和实际回执为准，不读取业务 Skill 的私有方法或另存一套。

修改平台接入时，从 `apps/cli/` 和程序仓的插件目录合同核对启动入口与插件，从管理 HOME 核对管理 Profile，从 `business:<agent-id>[@<tag或commit>]` 核对容器实际装载的业务 Harness。

平台页面、启动器和通用工具按各自入口验证。业务 Harness 语义变化使用管理助手 HOME 的 [`workspace-management`](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/skills/workspace-management/SKILL.md)，保留业务比较与对应 Run。仅编写页面开发任务清单时使用 [`dsh-platform-task-list`](../dsh-platform-task-list/SKILL.md)。

## 验证与交付

运行受影响的现有确定性检查与测试。涉及 DSH 插件构建或装载时，核对构建产物和实际加载来源，按[项目工作方式](../../../AGENTS.md#项目定位与工作方式)优先热更新或原生重载。界面变更按[界面交付质量](../../../AGENTS.md#界面交付质量)核对受影响的浏览器操作、保存回读和失败路径。静态规则与文档按其直接消费者验证。

完成前按[七仓审查原则](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md)检查差异、链接和配置。项目验证用[验收入口](../../../docs/acceptance.md)指定的报告，研究事实引用对应 Run。按根级规则核对提交、推送和发布的授权范围。

导出或安装验收结束时，按[验收环境收尾](../../../docs/platform-design/23_离线一键打包与安装.md#验收环境收尾)清理临时服务并核对端口；保留会话、Run 和失败证据不要求保留运行服务。仍需用户验收的入口明确列出用途及清理时点，不能把遗漏的服务默认为保留项。
