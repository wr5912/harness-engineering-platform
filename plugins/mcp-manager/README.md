# 通用 MCP 配置管理器

此目录维护托管与独立智能体共用的 MCP 发现、工具调用、资源读取和分组调试。Harness 声明服务及工具选择；托管连接读取平台当前登记，独立连接读取安装目录中的配置。

业务入口使用 `core.ts`，平台入口通过 `index.ts` 注入 OpenAPI 后端。平台接入、组合编排与业务消费的职责及依赖约束，以[统一 MCP 管理与实际执行](../../docs/platform-design/02_系统架构与部署设计.md#83-统一-mcp-管理与实际执行)为准；新增能力时须先核对归属与实际构建依赖图。

平台入口同时通过 `platformFetchForServer` 注入 `platform/plugin/src/mcp/http.ts` 的服务端传输，以 Undici `request` 处理上游 HTTP(S)，不应用 Fetch 的端口禁止列表。已提供的业务分组签名传输继续优先使用；通用核心只声明注入接口，不导入平台 HTTP 实现。端口、证书、重定向和错误合同见上述设计，真实 HTTP/HTTPS 10080 验证见[专项验收](../../platform/plugin/test/evidence/mcp-http-ports-20261119/README.md)。

接入使用锁定 DSH 的原生 ToolDefinition 和官方 MCP SDK，不装载完整原生 MCP client supervisor。每次调用读取当前连接；已装载工具可在服务恢复后再次调用，发现失败的来源可在新会话重新发现。失败或取消的写请求不会自动重放。平台宿主提供现有 MCP 出口，代接容器无法直连的回环服务。
