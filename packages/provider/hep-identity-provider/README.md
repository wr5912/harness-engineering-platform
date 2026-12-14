# 业务身份与信任提供方

`hep-identity-provider` 由 DSH 原生 Loader 装载，向业务控制服务登记认证与身份信任。登记服务使用 `providerPluginId: "hep-identity-provider"`，通过 `providerMode: "local"` 选择内置实现，或通过 `providerMode: "http"` 选择 HTTP 服务。已有模式标识 `hep-identity-local`、`hep-identity-http` 继续可用。实例通过服务登记标识独立选择实现。

使用同一批次的管理候选运行 `node --test packages/provider/hep-identity-provider/tests/plugin.test.mjs`，校验两种模式的注册和卸载，以及内置身份的受众与凭据撤销。
