# 平台文档归档

从程序仓的完整 Git 历史按表中提交和原路径读取。精简离线安装只带介质清单声明的版本，回读其他提交时使用完整研发仓。

## 设计原始输入

- 原始输入为 `~/Downloads/平台的概要设计与分阶段实施路线 v1.1.zip`，16,073,749 字节。
- ZIP SHA-256 为 `0c92eb727cb54002be6c4242d514287ccb4151ee2fce33d7fd7a6957d7cd7cf1`。
- 收录于 2026-10-11。
- 原包标注日期为 2026-10-12，引用的 v5.0 方案和 31 页 PDF 未提供，其内容和页码未核验。
- 任务清单、4 份项目修改草案及 11 张界面 PNG 为 2026-10-13 本地术语修订版。修订前内容可从 Git 提交 `6560e86291100d9bab89016e2194e64a19654d08` 的同路径恢复。原 ZIP 保存在仓库外，以上 ZIP 摘要仍标识输入原包。
- 补充图片为 `~/Downloads/平台Logo及相关图标.png`，独立于上述 ZIP 收录，输入 SHA-256 为 `06383515dbd6db9af5b977dcff0ed43c68e10ad05f83bfafb45921204fba0349`。仓库图片为同日本地术语修订版，原图可从上述 Git 提交的同路径恢复。名称与用途保存在界面设计文档。 [Logo 与图标说明](platform-design/06_界面与前后端渐进建设.md#logo-and-icons)

## 历史测试回执

程序仓提交 `eb45e549f600c0510940afbcb3d40649bd321a98` 的 `platform/plugin/test/evidence/` 保留 2,288 份原件。用 `git ls-tree -r --name-only eb45e549f600c0510940afbcb3d40649bd321a98 -- platform/plugin/test/evidence/` 枚举，再按提交与原路径读取。历史压缩对象的 SHA-256 为 `bc45995150988cbb55552225922a6582b3eb792681ce31eaa2f0ade1f983c5bc`。持有原包时先核对该摘要，再解到独立目录。

媒体的 Git 来源、原路径和字节摘要见[证据归档索引](evidence-archive-index.json)。

<a id="evidence-mcp-http-ports-20261119"></a>
2026-11-19 的 MCP 上游端口传输验收原件保存在程序提交 `9d838dd30a069d0a36f94c64e61f37b761ff98ef`。使用 `git show 9d838dd30a069d0a36f94c64e61f37b761ff98ef:platform/plugin/test/evidence/mcp-http-ports-20261119/README.md` 回读报告，使用 `git archive 9d838dd30a069d0a36f94c64e61f37b761ff98ef packages/tooling/hep-deploy/platform-support/plugin/test/evidence/mcp-http-ports-20261119` 取出完整记录。

设计文档引用以下归档成员。路径中的片段对应原报告小节。

- <a id="evidence-openapi-partial"></a>`platform/plugin/test/evidence/mcp-openapi-partial-20261118/README.md`
- <a id="evidence-mcp-layout"></a>`platform/plugin/test/evidence/stage1-mcp-layout-review-20261013.md`
- <a id="evidence-standalone-dual-arch"></a>`platform/plugin/test/evidence/dsh-rc5-20261102/README.md#双架构离线安装与运行`
- <a id="evidence-cross-framework-simplified"></a>`platform/plugin/test/evidence/cross-framework-simplified-20261103/README.md#限制`
- <a id="evidence-agentscope-defaults"></a>`platform/plugin/test/evidence/cross-framework-formal-20261103/runtime/agentscope-defaults-final.json`
- <a id="evidence-cross-framework-formal"></a>`platform/plugin/test/evidence/cross-framework-formal-20261103/README.md`

## 研究方法的历史来源

旧任务智能体样例工具和用例位于程序仓提交 `e2ee6137ca393efad9dc756d0ffa9eb9e930dc94` 的 `platform/extensions/task-examples/`。旧任务运行模块、派生构建及测试位于业务仓提交 `c6ffe13ff0645dd7abb70d22d7ae8b8844b13376` 的 `shared/task-runtime.mjs`、`tools/build-task-runtime.mjs`、`tests/task-runtime.test.mjs`。

管理助手 HOME 集中维护[决策样本](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/docs/harness-research/decision-samples.md)和[算力变体](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/docs/harness-research/compute-variants.md)研究方法。平台的决策样本读写、校验与导出见[当前数据契约](platform-design/03_存储架构与数据契约.md#当前决策样本与结构化阅读)。

| 历史研究正文 | 程序仓回读命令 |
| --- | --- |
| 决策样本构建研究 | `git show '550ab412ab04de9fcb598dd371534e2270620499:docs/platform-design/14_决策样本构建研究.md'` |
| 多形态 Harness 资产模型 | `git show '550ab412ab04de9fcb598dd371534e2270620499:docs/智能体多形态Harness资产模型设计方案.md'` |

## 文档与图稿索引

| 原路径 | 内容 | 查看命令 |
|---|---|---|
| <a id="evidence-mcp-openapi-https-20261117"></a>`docs/acceptance-reports/mcp-openapi-https-20261117.md` | 2026-11-17 HTTPS Swagger/OpenAPI 接入专项验收。原始报告、日志与截图见[证据归档索引](evidence-archive-index.json)中的 `platform/plugin/test/evidence/mcp-openapi-https-20261117/`。 | `git show 5678ef090564b76a9448acc627fd06f4152872a1:docs/acceptance-reports/mcp-openapi-https-20261117.md` |
| <a id="archived-21b297b629d9"></a>`docs/DSH-Harness研究管理CLI设计方案.md` | DSH-Harness研究管理CLI设计方案 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/DSH-Harness研究管理CLI设计方案.md'` |
| <a id="archived-45b30b409506"></a>`docs/DSH容器开发启动器设计方案.md` | DSH容器开发启动器设计方案 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/DSH容器开发启动器设计方案.md'` |
| <a id="archived-a7d82849a060"></a>`docs/DSH开发与评测启动器设计方案.md` | DSH开发与评测启动器设计方案 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/DSH开发与评测启动器设计方案.md'` |
| <a id="archived-53a0c0783fe1"></a>`docs/assets/capabilities/overview-4k.png` | 历史界面图稿 | `git show 0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/assets/capabilities/overview-4k.png` |
| <a id="archived-ea48b0557cbe"></a>`docs/gaps/智能体运行平台阶段差距审查-20261009.md` | 智能体运行平台阶段差距审查-20261009 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/gaps/智能体运行平台阶段差距审查-20261009.md'` |
| <a id="archived-5a09f36f8059"></a>`docs/harness-engineering-platform项目验收矩阵.md` | PA 验收记录及关联 Run | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/harness-engineering-platform项目验收矩阵.md'` |
| <a id="archived-39462c86a0b6"></a>`docs/platform-design/05_实施路线与迭代计划.md` | 05_实施路线与迭代计划 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/05_实施路线与迭代计划.md'` |
| <a id="archived-96ed8bf8ead5"></a>`docs/platform-design/07_关键POC验收与架构决策.md` | 07_关键POC验收与架构决策 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/07_关键POC验收与架构决策.md'` |
| <a id="archived-a08982c34be1"></a>`docs/platform-design/08_112项任务追溯矩阵.md` | 08_112项任务追溯矩阵 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/08_112项任务追溯矩阵.md'` |
| <a id="archived-c19a8ea944c9"></a>`docs/platform-design/09_首轮实施Backlog与工作切片.md` | 09_首轮实施Backlog与工作切片 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/09_首轮实施Backlog与工作切片.md'` |
| <a id="archived-41d863a037c5"></a>`docs/platform-design/10_项目核心声明与执行边界.md` | 10_项目核心声明与执行边界 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/10_项目核心声明与执行边界.md'` |
| <a id="archived-1de51a7545bd"></a>`docs/platform-design/13_个人工作台与决策样本实施.md` | 13_个人工作台与决策样本实施 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/13_个人工作台与决策样本实施.md'` |
| <a id="archived-5745fb472b10"></a>`docs/platform-design/15_独立数据工作区与管理助手实施.md` | 15_独立数据工作区与管理助手实施 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/15_独立数据工作区与管理助手实施.md'` |
| <a id="archived-7deb1b39aa11"></a>`docs/platform-design/16_完整闭环验收与恢复验证.md` | 16_完整闭环验收与恢复验证 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/16_完整闭环验收与恢复验证.md'` |
| <a id="archived-66cda659e49a"></a>`docs/platform-design/17_任务型智能体交付与验收.md` | 17_任务型智能体交付与验收 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/17_任务型智能体交付与验收.md'` |
| <a id="archived-003ecba436fd"></a>`docs/platform-design/18_LangGraph代码变体验收.md` | 18_LangGraph代码变体验收 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/18_LangGraph代码变体验收.md'` |
| <a id="archived-516386193bb6"></a>`docs/platform-design/19_决策模型数据集整改.md` | 19_决策模型数据集整改 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/19_决策模型数据集整改.md'` |
| <a id="archived-c01bdf8c2c74"></a>`docs/platform-design/21_统一网关与MCP控制实施验收.md` | 21_统一网关与MCP控制实施验收 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/21_统一网关与MCP控制实施验收.md'` |
| <a id="archived-067b88ddc744"></a>`docs/platform-design/archive/project-drafts/AGENTS.md_新增章节.md` | AGENTS.md_新增章节 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/archive/project-drafts/AGENTS.md_新增章节.md'` |
| <a id="archived-43c7d661c156"></a>`docs/platform-design/archive/project-drafts/PROJECT-INTERPRETATION.md_增补段落.md` | PROJECT-INTERPRETATION.md_增补段落 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/archive/project-drafts/PROJECT-INTERPRETATION.md_增补段落.md'` |
| <a id="archived-4791afca4b54"></a>`docs/platform-design/archive/project-drafts/README.md_新增段落.md` | README.md_新增段落 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/archive/project-drafts/README.md_新增段落.md'` |
| <a id="archived-b2a3f6af4d47"></a>`docs/platform-design/archive/project-drafts/docs/项目能力演进原则.md` | 项目能力演进原则 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/archive/project-drafts/docs/项目能力演进原则.md'` |
| <a id="archived-71cb4712e60c"></a>`docs/platform-design/imgs/01_智能体运行平台首页 dashboard.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/01_智能体运行平台首页 dashboard.png'` |
| <a id="archived-a095e52c453e"></a>`docs/platform-design/imgs/02_智能体管理.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/02_智能体管理.png'` |
| <a id="archived-5a299ebbb3b2"></a>`docs/platform-design/imgs/03_管理对话.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/03_管理对话.png'` |
| <a id="archived-0b7ce4291904"></a>`docs/platform-design/imgs/04_能力hub.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/04_能力hub.png'` |
| <a id="archived-66a3a1bac872"></a>`docs/platform-design/imgs/05_能力hub.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/05_能力hub.png'` |
| <a id="archived-d30679fcdb1a"></a>`docs/platform-design/imgs/06_算力变体.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/06_算力变体.png'` |
| <a id="archived-e4ddc3020dc3"></a>`docs/platform-design/imgs/07_DSH实例.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/07_DSH实例.png'` |
| <a id="archived-69dbba95cb24"></a>`docs/platform-design/imgs/08_智能体对话.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/08_智能体对话.png'` |
| <a id="archived-e813399eec16"></a>`docs/platform-design/imgs/09_反馈评估迭代.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/09_反馈评估迭代.png'` |
| <a id="archived-8503a8bfaa68"></a>`docs/platform-design/imgs/10_版本发布.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/10_版本发布.png'` |
| <a id="archived-f56abef546f6"></a>`docs/platform-design/imgs/11_设置与运维.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/11_设置与运维.png'` |
| <a id="archived-aeeaa13f1245"></a>`docs/platform-design/imgs/平台Logo及相关图标.png` | 历史界面图稿 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/imgs/平台Logo及相关图标.png'` |
| <a id="archived-95860e949669"></a>`docs/platform-design/sources/DSH智能体运行平台开发任务清单_2026-10-09.md` | DSH智能体运行平台开发任务清单_2026-10-09 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/sources/DSH智能体运行平台开发任务清单_2026-10-09.md'` |
| <a id="archived-886c93b94a7e"></a>`docs/platform-design/sources/Harness工程平台_跨框架智能体统一纳管与安全访问_策划设计方案_V0.6_2026-11-02.md` | Harness工程平台_跨框架智能体统一纳管与安全访问_策划设计方案_V0.6_2026-11-02 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/platform-design/sources/Harness工程平台_跨框架智能体统一纳管与安全访问_策划设计方案_V0.6_2026-11-02.md'` |
| <a id="archived-666478c24a86"></a>`docs/项目对抗审查与实机验收_2026-10-15.md` | 项目对抗审查与实机验收_2026-10-15 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/项目对抗审查与实机验收_2026-10-15.md'` |
| <a id="archived-f9170217c4f9"></a>`docs/项目对抗审查与实机验收_2026-10-16.md` | 项目对抗审查与实机验收_2026-10-16 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/项目对抗审查与实机验收_2026-10-16.md'` |
| <a id="archived-f6dafe9c1cc1"></a>`docs/项目对抗性审查_2026-11-03.md` | 项目对抗性审查_2026-11-03 | `git show '0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:docs/项目对抗性审查_2026-11-03.md'` |
| <a id="archived-61eb4edbcde7"></a>`platform/mcp/security-operations/tests/security-inspection-skill-contract.offline.test.mjs` | 已退役 Experiment 的文案断言 | `git show 0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:platform/mcp/security-operations/tests/security-inspection-skill-contract.offline.test.mjs` |
| <a id="archived-b5343ff0c496"></a>`platform/plugin/test/evidence/adversarial-guide-20261103/artifact-sha256.json` | 2026-11-03 对抗指南验收制品摘要 | `git show 0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:platform/plugin/test/evidence/adversarial-guide-20261103/artifact-sha256.json` |
| <a id="archived-a9cd4250be4c"></a>`platform/plugin/test/evidence/dsh-rc2-upgrade-20261019/hep-fork-rc2-artifacts.json` | 2026-10-19 DSH RC2 分支构建制品摘要 | `git show 0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:platform/plugin/test/evidence/dsh-rc2-upgrade-20261019/hep-fork-rc2-artifacts.json` |
| <a id="archived-92b602d2d810"></a>`platform/plugin/test/evidence/dsh-rc2-upgrade-20261019/hep-main-rc2-artifacts.json` | 2026-10-19 DSH RC2 主线构建制品摘要 | `git show 0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:platform/plugin/test/evidence/dsh-rc2-upgrade-20261019/hep-main-rc2-artifacts.json` |
