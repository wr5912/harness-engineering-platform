# hep-gateway

业务网关（H10）。由 DSH 管理 Profile 按公开包名装载，根入口注册 `platformGateway`。监听、路由和卸载由包内网关实现，业务实例入口与就绪核验经 `./entry` 复用。

路由快照由 [H07 实例包](../hep-instances/README.md) 的 `./route-projection` 持有。H10 的 `./projection-path` 为已编译的 H12 提供同源转发。当前网关依赖经 H04、H07 等所属包的公开出口装配。

| 功能 | 验收入口 |
| --- | --- |
| 原生装载、监听和卸载 | [插件装配](tests/plugin.test.mjs) · [平台监听验收](../../tooling/hep-deploy/platform-support/plugin/test/platform-entry.test.mjs) |
| 独立包依赖 | [当前链接计划](../../tooling/hep-deploy/platform-support/plugin/test/gateway-dependencies.test.mjs) |
| 实例入口诊断 | [回环网关验收](../../tooling/hep-deploy/platform-support/plugin/test/business-entry.test.mjs) |
| 停机时读取业务入口 | [Runtime 维护命令与错误边界](../../runtime/hep-business-runtime/adapter/test_business.mjs) |

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
