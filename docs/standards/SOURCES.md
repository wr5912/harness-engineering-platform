# 规范来源锁定

规范按下列版本引用。原件恢复定位和本地修订摘要分别保存。

本地术语修订核对日期：2026-10-13。外部研发规范条目保留 2026-09-23 的锁定信息，本次未重新访问外部仓库。

## 数据仓库索引参考

[Karpathy 的 LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) 于 2026-11-05 查阅，作为数据仓库知识整理与导航的思想来源。数据维护规则见[数据仓研发指引](https://github.com/wr5912/harness-engineering-platform-data/blob/feat/PLATFORM-quasi-production-20261122/AGENTS.md)。

## 目录与资产模型参考

| 规范 | 受控副本 | 输入原版 SHA-256 | 当前副本身份 |
|---|---|---|---|
| Harness Repo 目录结构设计说明 v1.1 | [`Harness_Repo目录结构设计说明_v1.1.md`](./Harness_Repo目录结构设计说明_v1.1.md) | `47e91605ebff45baf269c7f85218ce69c58ada0a6cd78c8f7d8e5524bea44705` | 2026-10-13 本地术语修订版 |
| Harness Asset Repository 规范 v1.0 | [`Harness_Asset_Repository规范_v1.0.md`](./Harness_Asset_Repository规范_v1.0.md) | `9a83b79a4b48cac99f8f56e69f9b63e2d9c78bb3db5f75be6f7e4501685fd502` | 2026-10-13 本地术语修订版 |

上述摘要标识输入原版。两个修订前副本均可从 Git 提交 `6560e86291100d9bab89016e2194e64a19654d08` 的同路径恢复，并与原摘要核对。当前本地术语修订版的预期 SHA-256 只在仓库校验器的 `STANDARD_COPIES` 维护，校验器仍拒绝摘要漂移。术语说明保留原规范的历史架构和生产语义，其当前适用范围由项目解释确定。[仓库校验器](../../scripts/check/validate-repository.mts)

## 外部研发规范参考

- 仓库：`git@github.com:wr5912/agent-engineering-spec.git`
- 锁定提交：[`aa3f27ae0b785191d0a122a6857154640073d73b`](https://github.com/wr5912/agent-engineering-spec/commit/aa3f27ae0b785191d0a122a6857154640073d73b)
- 2026-09-23 核验记录：当时本地 `main`、`origin/main` 和上述提交一致，工作树无未提交变更。
- Tag 边界：`v1.2` 是一个 annotated tag；其 Tag Object 为 `f97358c964fc96f05e3b8202e127fcf5a5c038f1`，解引用后指向 Commit `fa51364796c6c338d45372527a1c6733d3236198`，不是当前锁定提交。不得以 `v1.2` 替代本文件记录的 Commit 引用。
- 保留方式：仅记录 Git 来源、Commit、采用文件和文件摘要，不在本仓库复制整套规范正文。

下表记录本次检查过的文件和摘要。当前只采用其中与研究范围一致的任务分流、多轮澄清和外部资产先清点后复用原则，具体执行入口是项目技能 `workspace-management`；固定 Case 数、R1/R2/R3、安全控制映射、候选基线和生产发布门禁仍仅作未来生产化参考。

| 参考文件 | SHA-256 | 内容索引 |
|---|---|---|
| `README.md` | `720d3e24827e49880208d7add9d9ed00c3d3d674acfc9508f239c6ff0f166457` | 使用入口、任务路径与文档导航 |
| `00_总纲.md` | `4d6c96da4c8be782b9f4956e72d41989a57ae8d12534d8e1b4f54672e85b0168` | 权威术语、角色、状态、风险与证据红线 |
| `01_研发流程与按需探索验证.md` | `d5608891aa951f9f07a63fefd0e8aa3bef203f1597498644b44caa553cebb867` | direct/exploration 路径、候选基线、复核与失败路由 |
| `02_需求定义与场景输入规范.md` | `b7e43ad8080dd164160370ba92ce539c9abdc59b6e03725582fd87f9785531c1` | `REQ-xxx`、`AC-xxx`、任务边界与输入覆盖 |
| `03_Harness开发与变更规范.md` | `5b3243040e3e32fbfbc2cf03a3a5efbddb2f28ea4184546d65f1fda555f41cc8` | Harness 设计、变更、迁移和冻结项 |
| `04_评估测试与回归规范.md` | `07e57b47cd3733f623bc985dceb61abd41cbbd76b85761a854eb389bf3d9b520` | 单一 Eval Set、正式范围、Case/Trial/Run 和机器结果契约 |
| `05_安全控制边界规范.md` | `ea33023ebf1dddf8ef5f9d4e0964c92930d16d9536d97b1b32a566d2d81d0f33` | 数据、工具、权限、审批、隔离和失败安全 |
| `06_交付评估与发布规范.md` | `ca7dfe7aa2ebb296ad8c3105c94973fc83db5812c684919a488cff1bcbf35afc` | 唯一交付目录、R1/R2/R3、发布验证和回滚 |
| `07_研发交付六件套模板.md` | `7c95b09bb15bc6acd3e588e9c209029a5bc6dfe7cb04f9faac7c70bffe12bb4d` | 六项交付内容、ID 生成与填写接口 |
| `08_最小实践示例_告警研判与处置.md` | `b5d1f6f57aaea547bd356f82f9e96684ba679a9d2b6696e04c9e7686659346c2` | 安全运营场景的完整研发、整改与发布示例 |
| `09_研发检查清单.md` | `f67cbe0c08d76a2555b460591e490dc151154db7db994cf6b4e505f6b8db293e` | 开发、交付和发布前的执行清单 |
| `10_外部资产复用与集成.md` | `e99d3a1e72b3415592dfb664d02eb74e6c669c7bf600c782e1a30c425cddbae0` | 外部资产盘点、选择性复用、适配与验证 |

## 适用范围

- [协作约定](../../AGENTS.md)规定平台研发边界。两份 Harness 规范用于理解资产与目录模型。实际目录按[目录合同](../../packages/host/hep-context/contracts/directory-layout.ts)校验。`agent-engineering-spec` 用于澄清任务、组织多轮沟通和复用资产，生产审批与部署阶段仅作未来生产化参考。
- [业务资产合同](../adr/0006-business-asset-contract.md)定义可编辑工作树和固定 Git 来源。旧 Experiment、Candidate 和 Research Release 只用于读取历史证据。当前按业务仓 `evaluation.md` 与[冻结输入](../platform-design/03_存储架构与数据契约.md)比较 Run，分别验证来源、实际装载与业务效果。
- 变更来源先锁定提交、比较差异并标明新版本和适用范围。保留旧摘要、恢复定位和已封存结论。业务口径改变后重跑受影响的比较。

## 智能体能力数据集建设参考

- 资料：《面向智能体能力构建的高质量数据集建设指南（2026 年）》，2026 年 10 月版。
- 来源：中国信息通信研究院、联想（北京）有限公司、中国人工智能产业发展联盟；[官方发布说明](https://aihub.caict.ac.cn/docs/cmows1Q7vcdE)。
- 核对输入：用户提供的同名 PDF，1,639,223 字节，79 个 PDF 页面；SHA-256 为 `0765fed2924ba437401d653c7e5419b396f81b276b529fead8fc7da274e75f47`。正文印刷页 1 对应 PDF 第 7 页。原文件保留在仓库外，不维护可编辑全文副本。
- 采用范围：正文第 10–13 页的任务过程与能力数据需求，第 22–30 页的场景构造和标注方法，第 31–33 页的质量评价与任务反馈，以及第 34–38 页的资产盘点、独立评测、版本和持续更新。

按[七仓审查原则](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md)核对任务、标注依据、数据独立性、实际消费与效果反馈。过程证据取可见输入、动作、工具结果及反馈。样本量、质量阈值与审批按具体任务约定，领域真值和真实评测另行核实。
