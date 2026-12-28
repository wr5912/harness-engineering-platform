# hep-business-control

H04 在[管理和业务入口](package.json)核对当前主体、实例与授权。H07 核验归属，H14 保存业务权限和审计。操作权限见[访问与运行控制](../../../docs/platform-design/20_业务访问与运行控制插件开发规范.md)。

- 管理 RPC 共用授权上下文，实例、交付与 SDK 入口核对 owner。卸载时撤下路由并取消在途请求。
- 受控 SDK 按登记的机器主体和 H03 当前发布描述复核目标、参数、风险与策略。等待期间发生登记、发布或控制服务变化，原判定失效。
- 下载业务报告时同时核对原会话、实例、受管服务和下载许可。

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
