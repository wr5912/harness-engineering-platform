# hep-web

装配管理站点、会话、认证和平台 RPC 的宿主插件。沿用原生 DSH Loader ID `hep-web` 和已公开的 Cordis 服务。包内测试由平台 `test-plugin` 套件发现。

管理宿主从包根装载。管理助手等调用方通过 `./host-services` 访问路由注册、模块状态与降级处理。冷部署命令通过 [H01 地址合同](../hep-context/contracts/platform-entry.ts)读取与核对管理站点入口。

可信部署在运行数据根的 `.hep/state/credentials/admin.json` 指定管理员。顶层 `username` 和 `password` 用于主账号及无人值守验收。`additionalAdministrators` 可登记其他管理员，每项填写独立的 `username` 和 `password`。宿主启动时读取名单。登录会话按账号保存，浏览器授权继承发起登录的账号。主账号可读取尚未登记归属的管理会话历史。

可信部署可为指定负责人声明 `role: "superadmin"`。该角色可在工作区内查阅其他账号的管理助手会话。列表、搜索、详情和附件读取写入 PostgreSQL 审计，审计服务可用后才返回内容。发送消息、接续会话和导出分别检查会话归属。附件读取同时核对原生会话中的实际引用。

智能体 RPC 沿用 `agents/` 路径。资产、工程、算力变体和评测插件各自通过 Cordis 注册对应处理器。相关插件缺席或卸载时，其动作返回 `unavailable`，其他已装载域继续处理请求。

实例列表监听 [H07 路由投影合同](../hep-instances/contracts/route-projection.ts)提供的文件路径。投影被原子替换时，管理站点发出实例刷新通知。

管理站点通过 H01 公开合同解析 DSH Runtime、工作区和本地路径，通过 [H14 评测登记合同](../hep-persistence-postgres/contracts/evaluation-registration.ts)选择评测事件监听目录。监听器只读取配置和文件事件。

| 功能 | 验收入口 |
| --- | --- |
| 登录与原生服务端挂载 | [页面与 CSP](tests/login-page.test.mjs) · [真实 HTTP 登录](../../../tests/platform/hep-web/login-http.test.mjs) · [原生鉴权与会话撤销](../../../tests/platform/hep-web/native-auth.test.mjs) |
| 原生 RPC 与模块卸载 | [插件装载](../../../tests/platform/hep-web/plugin-entry.test.mjs) · [RPC 注册](../../../tests/platform/hep-web/rpc-registration.test.mjs) · [业务路由与首页](../../../tests/platform/hep-web/platform.test.mjs) · [模块隔离](../../../tests/platform/hep-web/module-isolation.test.mjs) |
| 资产清单与评测存储降级 | [资产清单集成](../../../tests/platform/hep-web/inventory.test.mjs) |
| SSE 订阅、取消及实例刷新 | [客户端事件流](tests/realtime.test.mjs) · [服务端事件](../../../tests/platform/hep-web/realtime-server.test.mjs) · [路由投影监听](tests/external-instances-events.test.mjs) |
