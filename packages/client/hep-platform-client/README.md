# hep-platform-client

装配平台导航、管理页面和 DSH 原生浏览器槽位。沿用原生 DSH Loader ID `hep-platform-client` 和已公开的 Cordis 服务。包内测试由平台 `test-plugin` 套件发现。

`src/client.tsx` 是浏览器入口，管理页面、交互、共享组件和工作台样式位于本包。导航协议、RPC 类型、业务对象标识、MCP 和评测合同通过各所属插件的公开入口消费。浏览器产物为 `lib/client.js`，Node Loader 入口为 `lib/index.js`。两个入口由 Profile 及包清单声明。

本包的 `build.mjs` 按已声明的依赖装配客户端，拒绝聚合包及其源码和制品路径。随客户端交付[字体许可证](assets/OFL-Noto-Sans-SC.txt)和[二维码库许可证](assets/ISC-qrcode.react.txt)。

部署者可用 `hep config set HEP_PLATFORM_REMOTE_ACCESS_URL=https://platform.example/hep/` 配置分享地址。重启平台或用 `dsh-deploy update --client-only` 热更新本机客户端后，「设置 → 远程连接」显示该 HTTPS 地址及其二维码，扫码后使用平台账号登录。运行主入口由 `HEP_PLATFORM_PUBLIC_URL` 配置。

结构回归由 `hep check --id C-DOC-04 --strict` 执行。页面与交互测试随本包维护在 `tests/`。跨包装配测试使用本包的 `build.mjs` 在内存中加载当前工作树源码，验证锁定版 DSH 浏览器 Loader 的依赖解析、并发读取去重及聚合依赖拒绝，也用同一装配入口验证 MCP 编辑器交互。[跨包装配测试](../../../tests/platform/hep-client/)

受管源码更新在构建前后核对本包 `build.mjs`，装配变化时拒绝应用对应候选。在程序根运行 `node packages/tooling/hep-deploy/build/platform-bundles.mts --client-only --out-dir <验收目录>` 可在暂存目录写入浏览器产物。安装态验收查验锁定版 DSH 原生 Loader 的实际条目，并操作首页、管理导航与 MCP 页面。
