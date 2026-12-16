# hep-mcp

MCP 管理与组合发布（H03）。DSH 管理 Profile 按公开包名装载 `src/index.ts` 的制品，各项共享服务通过所属包的公开入口取得。当前装配按包清单生成链接。旧磁盘制品使用的聚合包出口随制品换代复核。

`./http` 提供服务端请求和错误详情，`./openapi-http` 处理 OpenAPI 服务级传输策略。两个公开子路径共用 HTTP 连接池和错误类型。

`./client-http` 提供 MCP 客户端传输、分页和请求关联。`./limits` 发布 [发现预算和响应上限](contracts/limits.ts)，供网关与目录发现共用。

`./client-configuration` 提供客户端配置校验和每次请求的运行快照。管理制品共用公开的客户端传输，业务制品内联所需实现。

[原生设置入口](src/manager-ui/native-client.tsx)随 H03 维护，向 DSH 的 `plugins.item` 注册 `mcp-session-manager`，复用平台客户端使用的管理页面和配置写入合同。完整构建仍生成 DSH 装载的 `dsh-web-mcp-manager` 浏览器制品。

`./native-manager-artifact` 声明原生 MCP 的宿主、浏览器和制品路径。[装载清单模板](resources/native-manager/manifest.json)随 H03 维护，由部署工具写入制品目录的 `package.json`，并纳入构建摘要和更新快照。

`./management-dispatch` 提供管理请求解析和分派。原生装配传入当前连接及工具和资源处理能力，并保留原有路由和会话授权。

托管 SDK 通过管理 Host 的私有发布服务核对当前组、原始工具名、实际目标、参数和 Schema。普通原生工具及 OpenAPI GET 经 H04 专用只读执行，出站前复核当前许可，回执返回时复核发布。签发组合须接通逐叶的机器派发前检查才可在托管 SDK 使用。

`./discovery` 负责发现任务的合并、并发控制和取消。MCP 原生客户端、OpenAPI 和平台探测共用这一实现。

`./openapi-client` 提供规范读取、Schema 转换与请求构造。`./openapi-manager` 从已登记的服务发现工具和资源，并通过已配置的传输执行请求。

`./client-core` 通过锁定的 DSH Runtime 装载 Scope 和原生工具定义，管理连接及会话生命周期。`./group-server` 使用 MCP SDK 提供分组协议。`./platform-gateway` 装配服务端 OpenAPI 和分组协议。独立运行使用同一客户端核心及分组实现。纯组合组的公布范围由当前组选择和业务授权共同约束。

`./native-client-loader` 为管理、托管和独立运行从同一 DSH 包的依赖闭包装载 Scope、工具定义和 schema 校验。`./mcp-configuration-scope` 为工作区 CLI、管理宿主、网关及业务 Runtime 读取 MCP 配置和共享 Token。H03 负责磁盘投影，H14 保存权威登记。

单来源发布凭据和请求范围由 H03 管理装配持有。它按同一配置视图检查来源启用、请求范围和撤权。业务控制在执行请求时检查该范围，继续处理签名实例与 Session。每次装配拥有自己的来源请求状态，并随路由一起结束。 [发布授权合同](../../../docs/adr/0003-images-mcp.md)

`packages/tooling/hep-deploy/platform-support/hep mcp probe [服务 ID] --json` 读取已启用服务的 OpenAPI 规范或 MCP 目录。探测仅进行发现。登记、分组和凭据的迁移及恢复见[存储架构](../../../docs/platform-design/03_存储架构与数据契约.md)。

`./resource-address` 发布 [资源地址合同](contracts/resource-address.ts)。配置读取、浏览器和业务 Runtime 复用这个纯 TypeScript 文件。冷启动入口直接读取已声明的公开文件。

`./connections` 发布 [连接合同](contracts/connections.ts)。打包、运行实例和 MCP 发布复用相同的连接投影与保留名称规则。合同可以在构建前读取，业务制品内联所需函数。

`./harness-connections` 按原生 Profile 的顺序读取 MCP 服务器、组合组和工具选择。独立 Runtime 和部署种子共用该入口。Profile 中的 YAML 表达式标量按原文读取。

[`./standalone-connections`](contracts/standalone-connections.ts) 供独立启动补齐原生连接及迁移历史配置。已配置直连继续使用当前配置，缺失的发布分组采用交付时绑定的地址，未绑定地址的分组保持禁用。历史内嵌组合的服务、分组和失效挂载引用在同一次迁移中退出。

`./workflow-sequence` 提供平台组合和受控生成工作流共用的顺序图编译。业务工作流通过 SDK 使用。

`./fixed-composition` 为工作流 SDK 注册固定版本工具，并在同一异步作用域内传递原生调用身份。

`./workflow-imports` 解析登记的工作流源码目录、导入别名和允许范围。草稿加载与数据仓扩展构建使用同一合同。

`./local-state-path` 根据当前数据仓配置定位 MCP 执行回执与连接状态，并沿用历史目录的读取约定。运行宿主和部署工具使用同一目录解析。

`./connection-readiness` 发布 [连接就绪校验](contracts/connection-readiness.ts)。它为配置页面和运行前检查提供相同的缺项提示。

`./contract-catalog` 发布 [工具目录合同](contracts/contract-catalog.ts)。探测、工具发布和 PostgreSQL 存储共用目录摘要、兼容性判断和错误分类。

`./contract-probe` 为宿主和 CLI 提供 MCP 及 OpenAPI 的合同探测。管理插件负责监控的启动、取消与释放，并通过 H14 保存观察结果。

组合发布协议校验请求、固定版本和工具范围。`./signed-read` 持有签发读取的请求作用域，组合目录和执行前检查共用该作用域。

含平台编排来源的发布分组仅提供其显式选择的具名工具。分组协议、工具发现、执行和托管或独立客户端按同一规则关闭资源能力与资源派生别名。普通分组继续实现选中的原生资源合同。平台原生直连制品从 `src/native-gateway-entry.ts` 装配。

组目录为已选 OpenAPI GET 公布来源、操作名和相对请求路径。客户端随 V2 调用带回该证明时，发布端核对当前工具与原发现一致再派发。普通 V2 和签名业务 V2 沿用各自原有权限检查。

`./configuration-shape` 校验可公开的 MCP 服务和分组字段，供平台配置存储、原生 Profile 和部署迁移共用。

[`./postgres-registry`](contracts/postgres-registry.ts)负责登记编解码、投影修订摘要和按所选程序根装载热写入器。现行根的登记出口漏声明、清单损坏、缺件或链接越界时停止，已冻结历史程序继续装载本版本入口。[`./credential-projection`](contracts/credential-projection.ts)核对工作区身份与权限后读取和更新磁盘投影。PostgreSQL 锁与事务由 H14 持有。

Profile 准备与原生 HOME 迁移使用部署工具的 [配置准备入口](../../tooling/hep-deploy/mcp-store-prepare.mts)，共用本包的配置锁与运行态投影。`hep data migrate-domain mcp` 和 `hep data reconcile mcp` 由产品 [登记 CLI](../../../apps/cli/mcp-registry.mts)分派。

`./composition-config` 校验组合配置与提供方引用，保留已发布配置的归一化字段和顺序。`./draft-bindings` 保存实际实例与固定来源的联调绑定。管理路由和草稿发现共用一次请求的作用域。

`./composition-catalog` 管理组合目录、固定版本、发布指针和目录写入。构建前可读取 v1 及 v2 目录。严格校验历史合同和实际输入输出时，`./composition-contract` 使用程序准备阶段为 H03 投影的 Ajv。`./composition-queries` 定义管理查询工具元数据，`./json-canonical` 提供现有摘要的规范编码。

`./lfx-frozen-assets` 和 `./lfx-source-lock` 供部署和验收读取固定工作流、发布摘要与内容寻址制品。`./lfx-authoring` 供离线工具按当前草稿编译，或显式写入按摘要固定的制品。发布指针由管理操作维护。TypeScript 在每次运行时登记根流程与各冻结子流程的组件，锁定的 LFX Worker 只转发当前绑定。固定源清单和历史包保留原始内容。

[`lfx-worker.ts`](src/lfx-worker.ts) 管理锁定 LFX Worker 的启动、就绪和退出。同一宿主上的并发请求共享启动结果。Worker 退出时释放宿主清理监听器，下一次调用重新准备进程。每次 Run 单独管理回调连接和结果。

LFX Code 节点及其调用的业务函数、共用模块全部使用 Python。草稿在 `metadata.hep.modules` 按名称登记本组合的 `.py` 文件，跨组合文件可用 `@mcp/shared/` 引用数据仓同名目录。节点和模块通过 `hep_lfx.business("模块名")` 使用同一冻结包内的模块，嵌套批次沿用根流程模块。输入输出合同在 `metadata.hep.contract` 声明。`C-LFX-01` 与发布入口复用 Python 语法和依赖校验。发布还检查固定子组合并回读流程、模块、合同及固定子版本。历史包和回滚按原冻结合同执行。

需要在 Run 受理时冻结业务输入或在执行后生成报告时，用 `metadata.hep.hooks` 登记 `prepare` 和 `artifacts` 对应的 `模块名.函数名`。受理钩子返回快照对象，可以通过宿主调用已绑定的 MCP 连接。产物钩子接收校验后的业务结果和 Run 快照，返回带名称、MIME 类型及正文的产物列表，由宿主保存和交付。

报告模板等 UTF-8 静态资源通过 `metadata.hep.resources` 显式登记。路径适用同一归属规则，内容随版本冻结，业务代码通过 `hep_lfx.resource("资源名")` 读取。动态调用固定子组合时使用 `hep_lfx.fixed_composition`，宿主核对本版本登记的组合 ID、版本及输入。

宿主声明 `batch_item_failure` 时，H03 生成单项失败回执并复用节点摘要的脱敏和长度限制。LFX 原生 Worker 保持调度、结果顺序和取消语义。未声明该能力的宿主继续使用原有回执格式。

[`./lfx-runtime-layout`](contracts/lfx-runtime-layout.ts) 从所选程序根定位 [LFX 原生资源](resources/lfx/)。Worker 启动、解释器准备、组合实现摘要和部署源快照使用同一位置。固定历史程序按本根的旧布局读取。在役旧制品仍通过 `packages/tooling/hep-deploy/platform-support/mcp/lfx/server.py` 链接启动 Worker，由 Python 从 H03 资源目录加载同目录模块。原生 Graph 的 [回归和夹具](tests/lfx/) 随本包维护。

冷启动合同由 `package.json` 的同名 `./contracts/<名称>.ts` 明确声明。类型解析、组合实现摘要和程序更新快照读取该声明。`C-DOC-04` 核对物理文件、命名和出口形式，业务制品的允许输入由 `C-DEP-01` 核对。

管理组构建、工作区执行和独立 SDK 使用同一份[实现摘要输入](contracts/implementation-files.ts)。当前程序根使用 H01 目录、声明的原生包源码和实际运行依赖。旧聚合转发只供同代制品装载，并由制品索引核对其摘要。历史程序根仍按本根的源码清单读取。

[`./workflow-action`](contracts/workflow-action.ts) 维护通用工作流调用、冻结连接指纹和瞬时读取重试。草稿编译、类型检查和测试从 [`./workflow-imports`](contracts/workflow-imports.ts) 读取同一具名导入表。旧版编译器仍按自己的布局读取 `action-api.ts`，该旧路径仅供这类制品回读。

数据仓工作区登记的扩展可通过自己的 `workflow-imports.json` 声明具名 TypeScript 文件。编译器核对扩展入口、声明文件和源码的目录归属，拒绝重名和符号链接。业务导出仍由所属包和登记摘要核对，已冻结版本按原制品装载。

## 测试入口

提供方合同、工作流回执和 LFX Worker 行为随本包维护于 [tests](tests/)。依赖平台装配、原生会话或数据库的场景位于 [MCP 跨包测试](../../../tests/platform/hep-mcp/)。`test-composition-contract` 执行提供方合同，`test-composition-runtime` 执行冻结版本和实际 LFX Worker。`test-lfx-native` 由 Node 调度 Graph 和 Component 用例，使用工作区锁定的 LFX Python 引擎。数据库用例使用隔离 PostgreSQL。

先从程序仓加载 `source ../tools/hep-env.sh --inherit`。可直接用 `node --experimental-transform-types --test tests/platform/hep-mcp/mcp.test.mjs` 验证当前源码。`packages/tooling/hep-deploy/platform-support/hep test test-plugin` 执行全量插件套件。
