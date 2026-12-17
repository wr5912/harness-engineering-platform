# 业务访问授权提供方

`hep-policy-provider` 由 DSH 原生 Loader 装载，向业务控制服务登记访问授权。登记服务使用 `providerPluginId: "hep-policy-provider"`，通过 `providerMode: "local"` 选择内置实现，或通过 `providerMode: "http"` 选择 HTTP 服务。已有模式标识 `hep-policy-local`、`hep-policy-http` 继续可用。实例通过服务登记标识独立选择实现。

安装锁定对等依赖后，运行 `node --test packages/provider/hep-policy-provider/tests/plugin.test.mjs`，校验两种实现的注册与卸载。
