# hep-engineering

工程迁入与构建（H05）。DSH 管理 Profile 通过包的根入口装载服务，注册位于 `src/index.ts`。受控资产构建、回执核验和评测冷审读共用公开子入口 `./asset-build`。评测专用构建携带该入口、编译器 `./asset-compiler` 和依赖核验 `./asset-dependencies`。管理端与托管实例的宿主进程共用依赖核验，编译器和依赖版本沿用平台现有锁。

业务工作流通过 `@harness-platform/workflow-runtime` 使用 H05 的私有 SDK 源码 `src/workflow-runtime.ts`。SDK 的模型角色校验位于同包 `src/workflow-model-roles.ts`，管理预览和构建回执记录实际编译来源和摘要。

冷审读从 [历史工作流原件](resources/historical-workflow-sources.json) 按回执路径和 SHA-256 读取已核对的七份输入，并核对原构建的编译器和依赖锁回执。原件所属工作树清单和旧编译器输入清单的摘要随资源保存。当前构建状态继续核对所选程序根、编译器、依赖锁和实际产物。

H01 提供工作区与构建环境合同，H02 提供资产读取。工程操作使用 H14 的公开持久化出口，管理请求与通知遵循 H04 的公开合同。

来源清点、固定摘要和归档只读行为由本包的 `tests/migration-source.test.mjs` 使用当前源码验证。五组外部框架样例存放于 `examples/cross-framework/fixtures/agent-migration/`。CLI 对旧迁入路由的拒绝与只读边界在程序仓的跨包入口测试验证。 [CLI 回归](../../../tests/platform/hep-engineering/retired-migrations.test.mjs)

历史来源只读清点由 `legacy/inspect` 启动。当前程序根从包清单解析 `./source-inspection` 公开入口，受信历史程序根沿用自身的旧入口。包测试核对目录、TAR、ZIP 及兼容入口。管理路由和资产构建依赖实际程序集成，由跨包测试验收。 [来源清点路由](../../../tests/platform/hep-engineering/source-inspection-route.test.mjs) · [资产构建和依赖](../../../tests/platform/hep-engineering/asset-build-dependencies.test.mjs)

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
