# hep-web

装配管理站点、会话、认证和平台 RPC 的宿主插件。沿用原生 DSH Loader ID `hep-web` 和已公开的 Cordis 服务。包内测试由平台 `test-plugin` 套件发现。

管理宿主从包根装载。管理助手等调用方通过 `./host-services` 访问路由注册、模块状态与降级处理。冷部署命令通过 [H01 地址合同](../hep-context/contracts/platform-entry.ts)读取与核对管理站点入口。

新部署在运行数据根的 `.hep/state/credentials/admin.json` 初始化两个平台账号和独立的本机部署凭据。安装者运行 `dsh-deploy account-recover --username admin` 及 `dsh-deploy account-recover --username superadmin` 设置各自密码。命令在交互终端隐藏密码输入。已配置的管理员使用同一命令本机恢复。

用户亲自登录平台后，可在「账号设置」更改自己的密码。管理员也在此签发成员邀请和重置凭据。邀请有效期为 24 小时，重置凭据有效期为 15 分钟。受邀或重置者从登录页进入设置密码。成功设置后原凭据失效，改密还会撤销该账号的登录会话。账号标识、助手会话和资源归属沿用原值。

`superadmin` 可在当前工作区查阅其他账号的管理助手会话，普通成员可查阅本人的会话。列表、搜索、详情和附件读取的跨账号授权写入 PostgreSQL 审计后生效。发送消息、接续会话和导出分别检查会话归属。附件读取同时核对该会话中的原生引用。账号操作使用同一审计表。

平台事件订阅、Run 下载和安装包下载要求已认证的管理身份。退出登录或改密撤销该会话时，其事件订阅和进行中的下载随之结束。

智能体 RPC 沿用 `agents/` 路径。资产、工程、算力变体和评测插件各自通过 Cordis 注册对应处理器。相关插件缺席或卸载时，其动作返回 `unavailable`，其他已装载域继续处理请求。

实例列表监听 [H07 路由投影合同](../hep-instances/contracts/route-projection.ts)提供的文件路径。投影被原子替换时，管理站点发出实例刷新通知。

管理站点通过 H01 公开合同解析 DSH Runtime、工作区和本地路径，通过 [H14 评测登记合同](../hep-persistence-postgres/contracts/evaluation-registration.ts)选择评测事件监听目录。监听器只读取配置和文件事件。

| 功能 | 验收入口 |
| --- | --- |
| 登录与原生服务端挂载 | [页面与 CSP](tests/login-page.test.mjs) · [真实 HTTP 登录](../../../tests/platform/hep-web/login-http.test.mjs) · [原生鉴权与会话撤销](../../../tests/platform/hep-web/native-auth.test.mjs) |
| 原生 RPC 与模块卸载 | [插件装载](../../../tests/platform/hep-web/plugin-entry.test.mjs) · [RPC 注册](../../../tests/platform/hep-web/rpc-registration.test.mjs) · [业务路由与首页](../../../tests/platform/hep-web/platform.test.mjs) · [模块隔离](../../../tests/platform/hep-web/module-isolation.test.mjs) |
| 资产清单与评测存储降级 | [资产清单集成](../../../tests/platform/hep-web/inventory.test.mjs) |
| SSE 订阅、取消及实例刷新 | [客户端事件流](tests/realtime.test.mjs) · [服务端事件](../../../tests/platform/hep-web/realtime-server.test.mjs) · [路由投影监听](tests/external-instances-events.test.mjs) |
