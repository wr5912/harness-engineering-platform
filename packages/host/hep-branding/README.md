# 平台品牌配置

H13 通过 DSH 原生 Loader 装载 `@harness-engineering-platform/hep-branding`。原生设置页使用 `hep-branding` 名称空间管理平台名称和副标题。插件向宿主提供 `platformBranding`，供登录页和平台入口读取。名称和副标题通过 DSH 原生配置更新。

在当前包的对等依赖安装后，运行 `node --test packages/host/hep-branding/tests/plugin.test.mjs`，核对默认配置、名称校验、原生装载与卸载。
