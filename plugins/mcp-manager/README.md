# 通用 MCP 配置管理器

此目录维护托管与独立智能体共用的 MCP 发现、工具调用、资源读取和分组调试。Harness 声明服务及工具选择；托管连接读取平台当前登记，独立连接读取安装目录中的配置。

`mcp-client-core.ts` 处理客户端连接与 DSH 工具注册。`mcp-group-server.ts` 使用官方 SDK 提供平台和独立包的 HTTP 分组。`mcp-platform-gateway.ts` 装配平台的 OpenAPI 后端。构建依赖由 [C-DEP-01](../../platform/plugin/business-boundary.mts) 校验，运行职责见[统一 MCP 管理与实际执行](../../docs/platform-design/02_系统架构与部署设计.md#83-统一-mcp-管理与实际执行)。

平台入口同时通过 `platformFetchForServer` 注入 `platform/plugin/src/mcp/http.ts` 的服务端传输，以 Undici `request` 处理上游 HTTP(S)，不应用 Fetch 的端口禁止列表。已提供的业务分组签名传输继续优先使用；通用核心只声明注入接口，不导入平台 HTTP 实现。端口、证书、重定向和错误合同见上述设计。真实 HTTP/HTTPS 10080 的运行入口见 [Springfox 集成测试](../../platform/plugin/test/integration/mcp-springfox-https.mjs)。

接入使用锁定 DSH 的原生 ToolDefinition 和官方 MCP SDK，不装载完整原生 MCP client supervisor。每次调用读取当前连接；已装载工具可在服务恢复后再次调用，发现失败的来源可在新会话重新发现。失败或取消的写请求不会自动重放。平台宿主提供现有 MCP 出口，代接容器无法直连的回环服务。

启用平台 PostgreSQL 后，`platform/hep mcp probe [服务 ID] --json` 读取指定服务的 OpenAPI 规范或 MCP 工具目录，省略服务 ID 时检查所有已启用来源。平台每五分钟检查一次，保存来源连接配置后重新检查，支持目录变化通知的 MCP 会话收到通知后更新目录。探测不执行工具。

MCP 管理按服务展示不可达、授权失败、协议不兼容和规范漂移。兼容变化更新目录，破坏性变化保留受影响操作的上次可用快照并阻止相关组合发布。快照位于数据工作区的 artifacts 目录，探测和工具调用分类保留 30 天。平台日志记录服务、操作、耗时和分类。

迁移服务登记与凭据时，用平台服务的系统用户执行 `hep data migrate-domain mcp --dry-run`，按预览摘要导入和激活，再通过安装配置启用 `HEP_MCP_PG_ENABLED`。分组定义继续保存于 Git。数据服务暂时不可用时，读取使用已生成的工作区保护投影，保存需要 PostgreSQL。用 `hep data reconcile mcp` 核对投影，必要时可用迁移命令的 `--refresh-projection` 重建。
