# 通用 MCP 配置管理器

此目录维护托管与独立智能体共用的 MCP 发现、工具调用、资源读取和分组调试。Harness 声明服务及工具选择；托管连接读取平台当前登记，独立连接读取安装目录中的配置。

`mcp-client-core.ts` 处理客户端连接与 DSH 工具注册。`mcp-group-server.ts` 使用官方 SDK 提供平台和独立包的 HTTP 分组。`mcp-platform-gateway.ts` 装配平台的 OpenAPI 后端。构建依赖由 [C-DEP-01](../../platform/plugin/business-boundary.mts) 校验，运行职责见[统一 MCP 管理与实际执行](../../docs/platform-design/02_系统架构与部署设计.md#83-统一-mcp-管理与实际执行)。

接入使用锁定 DSH 的原生 ToolDefinition 和官方 MCP SDK，不装载完整原生 MCP client supervisor。每次调用读取当前连接；已装载工具可在服务恢复后再次调用，发现失败的来源可在新会话重新发现。失败或取消的写请求不会自动重放。平台宿主提供现有 MCP 出口，代接容器无法直连的回环服务。
