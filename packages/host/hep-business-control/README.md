# hep-business-control

业务访问与运行控制（H04）。由 DSH 管理 Profile 按公开包名装载，实现和能力注册位于 `src/index.ts`。工作区与环境读取依赖 H01 的公开合同，持久权威按程序根选择 H14 的公开合同。

`./runtime-transport` 负责业务上下文、签名信封、请求摘要和共享 Token 比对。H10 网关、R01 运行时与请求诊断共同使用这个合同。共享 Token 由平台的 MCP 配置作用域读取。

`./mcp-access` 供 H03 组装业务 MCP 的准入和控制。`./mcp-sessions` 是 H10 签发与 H04 核对凭据共同使用的运行入口，随发布装配卸载回收该批许可。`./mcp-operation` 负责调用范围校验和报告回执，`./management` 负责管理请求与配置变更。

托管 SDK 的工具判定从当前宿主查询 H03 的发布描述，使用登记的机器主体，核对只读动作的目标、参数、Schema、风险及策略。发布查找、风险评估或策略等待期间发生登记、发布或控制服务变化时，本次判定失效。该合同经 H09 私有通道使用。

`./managed-rpc` 供管理宿主的 RPC 入口共用。它在业务控制启用时检查管理身份，使用同一管理授权上下文派发，并依据操作发出界面变更通知。实例、交付和 SDK 入口只接受 owner，随宿主卸载撤下路由并取消在途请求。

`./configuration`、`./runtime-address` 和 `./secret-file` 为停机维护、安装和启动提供公开冷入口。实例归属由 H07 的 `./business-instance` 校验。

[`./postgres-authority`](contracts/postgres-authority.ts) 统一定位业务权威、权限审计、原生日程、外接调用和外接管理的 PostgreSQL 入口。现行程序根按 H14 的包清单装载，漏声明、重复键、缺件和链接越界会停止装载。仅历史程序根可以读取同根的历史入口。

`./runtime-reports` 负责登记和读取业务报告，按原 Session、实例和受管服务配置核对归属及下载许可。`./runtime-diagnostics` 提供 H10 和 R01 共享的请求标识及失败分类。

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
