# hep-mcp

管理宿主装载 H03，提供连接、发现、分组发布和组合执行。公开入口见[包声明](package.json)，运行中的能力按当前工作区、实例、Session 和实际授权判断。

## 登记与连接

服务和凭据在切换后归 PostgreSQL，分组与编排定义由数据仓维护。原生 HOME 和客户端使用授权投影。见[登记合同](contracts/postgres-registry.ts)、[凭据投影](contracts/credential-projection.ts)与[连接合同](contracts/connections.ts)。

Profile 准备与原生 HOME 迁移使用部署工具的 [配置准备入口](../../tooling/hep-deploy/mcp-store-prepare.mts)，共用本包的配置锁与运行态投影。`hep data migrate-domain mcp` 和 `hep data reconcile mcp` 由产品 [登记 CLI](../../../apps/cli/mcp-registry.mts)分派。

`packages/tooling/hep-deploy/platform-support/hep mcp probe [服务 ID] --json` 读取已启用服务的 OpenAPI 规范或 MCP 目录。探测仅进行发现。工具实际可用性须另行核对。

## 调用与发布

按 [Harness 连接](contracts/harness-connections.ts)与[独立连接](contracts/standalone-connections.ts)解析授权范围。分组执行时重验目标、工具与凭据，撤权对后续操作生效。

含平台编排来源的发布分组仅提供其显式选择的具名工具。分组协议、工具发现、执行和托管或独立客户端按同一规则关闭资源能力与资源派生别名。普通分组继续实现选中的原生资源合同。平台原生直连制品从 `src/native-gateway-entry.ts` 装配。

组目录为已选 OpenAPI GET 公布来源、操作名和相对请求路径。客户端随 V2 调用带回该证明时，发布端核对当前工具与原发现一致再派发。普通 V2 和签名业务 V2 沿用各自原有权限检查。

## 编排

一个编排只保留当前发布或当前草稿。保存和读取通过平台接口进行，运行证据随各自 Run 留存。见[组合发布边界](../../../docs/platform-design/02_系统架构与部署设计.md#组合发布边界)与[冻结合同](../../../docs/platform-design/03_存储架构与数据契约.md#mcp-composition-contract)。

LFX Code 节点及其调用的业务函数、共用模块全部使用 Python。草稿在 `metadata.hep.modules` 按名称登记本组合的 `.py` 文件，跨组合文件可用 `@mcp/shared/` 引用数据仓同名目录。节点和模块通过 `hep_lfx.business("模块名")` 使用同一冻结包内的模块，嵌套批次沿用根流程模块。输入输出合同在 `metadata.hep.contract` 声明。`C-LFX-01` 与发布入口复用 Python 语法和依赖校验。发布还检查固定子组合并回读流程、模块、合同及固定子版本。

需要在 Run 受理时冻结业务输入或在执行后生成报告时，用 `metadata.hep.hooks` 登记 `prepare` 和 `artifacts` 对应的 `模块名.函数名`。受理钩子返回快照对象，可以通过宿主调用已绑定的 MCP 连接。产物钩子接收校验后的业务结果和 Run 快照，返回带名称、MIME 类型及正文的产物列表，由宿主保存和交付。

报告模板等 UTF-8 静态资源通过 `metadata.hep.resources` 显式登记。路径适用同一归属规则，内容随版本冻结，业务代码通过 `hep_lfx.resource("资源名")` 读取。动态调用固定子组合时使用 `hep_lfx.fixed_composition`，宿主核对本版本登记的组合 ID、版本及输入。

[Worker](src/lfx-worker.ts) 使用[锁定运行资源](contracts/lfx-runtime-layout.ts)。工作区执行、打包和验收按同一[实现摘要输入](contracts/implementation-files.ts)核对兼容性。

## 测试入口

提供方合同、工作流回执和 LFX Worker 行为随本包维护于 [tests](tests/)。依赖平台装配、原生会话或数据库的场景位于 [MCP 跨包测试](../../../tests/platform/hep-mcp/)。`test-composition-contract` 执行提供方合同，`test-composition-runtime` 执行冻结版本和实际 LFX Worker。`test-lfx-native` 由 Node 调度 Graph 和 Component 用例，使用工作区锁定的 LFX Python 引擎。数据库用例使用隔离 PostgreSQL。

先从程序仓加载 `source ../tools/hep-env.sh --inherit`。可直接用 `node --experimental-transform-types --test tests/platform/hep-mcp/mcp.test.mjs` 验证当前源码。`packages/tooling/hep-deploy/platform-support/hep test test-plugin` 执行全量插件套件。
