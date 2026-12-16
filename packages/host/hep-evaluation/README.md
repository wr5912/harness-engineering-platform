# hep-evaluation

评测与比较（H06）。DSH 管理 Profile 从根入口注册评测服务和证据下载，并随原生生命周期卸载。

本包维护评测文档合同、用例编辑、预览与任务生命周期，以及 Run 读取、证据、比较和决策数据处理。用例事务通过 H02 的公开写入入口提交，评测归档通过现有 PostgreSQL 接口读取。

路径和工作区身份通过 H01 公开合同解析，业务来源由 H02 读取，管理请求使用 H04 的权限与通知边界。Run 归档按所选程序根解析 H14 的公开登记、查询和归档出口。

- `./contract` 供资产编辑、管理界面和 Runtime 读取同一评测文档口径。
- `./evaluation` 和 `./source` 分别提供评测请求处理及资产读取，平台 CLI 使用同一实现。
- `./runs` 提供证据、索引和 Run 详情，`./run-owner` 提供首页资产清单使用的登记与冻结身份。读取通过 H01 的程序根合同校验 H14 清单。现行根出现漏声明、重复键、缺件或链接越界时停止读取。历史程序根可继续从同根读取历史入口。
- `./run-report` 根据结构化 Run 记录生成封存报告。
- `./evaluation-file` 和 `./run-evidence-files` 提供实体评测文件读取及 Run 证据校验。Runtime 与历史 Experiment 校验共用这两个合同。宿主的 `packages/runtime/hep-business-runtime/adapter/validate-experiment.mts` 绑定历史来源校验，`./experiment-validation` 核对结构、摘要及证据。
- `./comparison` 提供跨 Runtime 的冻结结果比较和封存报告，`./model-usage` 提供实际模型使用量核算。
- `./model-attempts` 提供模型尝试观察、用量归一化及交付回执，`./workflow-model-route` 提供代码及混合工作流的本地路由身份。
- `./frozen-input` 提供执行、封存和归档验证共用的用例选择与摘要。
- `./mcp-fixture` 供评测请求与 Runtime 共用 Mock 连接映射校验。
- `./scenario-analysis` 提供场景事实、证据和诊断校验。宿主适配器提供冻结 Harness 和模型路由核验，并负责容器与进程调度。
- `./decision-source-group` 为评测数据导出和下游隔离训练提供同一来源分组算法。
- `./platform-replay-input` 提供只读回放采集，`./ir-review` 用同一原生 Session 的材料读取、写入和回读证据生成审读结果。审读回执绑定实际执行的入口文件及源码摘要，历史回执按其固定程序根复核。

`apps/cli/hep eval`、管理 RPC、Run 记录和诊断共用 TypeScript 实现。`./frozen-input` 提供用例选择和冻结摘要，`./comparison`、`./scenario-analysis` 和 `./run-report` 提供比较、场景证据校验和封存报告。宿主适配器负责来源授权、实例挂载、启动、取消与持久化。运行代码和同批制品写入 Run 冻结摘要。`C-DOC-04` 检查现行入口与退役路径。

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
