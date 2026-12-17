# hep-compute-variants

算力变体（H16）。DSH 管理 Profile 按公开包名装载，`src/index.ts` 注册能力。读取资产使用 H02 的公开合同，冻结构建证据与准备依赖使用 H05 和部署工具的公开出口。

`platformInstanceVariantSources` 绑定当前数据根，读取 Git 登记和固定提交的 Harness，为实例来源目录提供变体、运行方式和模型绑定。插件卸载会终止目录读取。现有 `./variants` 与冷 `./declarations` 继续提供原有入口。

`platformAssetVariantView` 向 H02 提供当前工作区的固定来源、智能体和变体名称。原生 `computeVariants` 路由通过管理权限接入 `compute-variants/*` 和 `training-servers/*`，由 `createComputeVariantRequest` 提供同一请求实现。卸载时取消已派发的管理请求。

训练服务从选定程序根读取 `./training-provider`，管理 HOME 使用该入口及 `./training-ssh` 的命令帮助定位实际命令。训练准入继续调用现有训练计划 CLI；服务器、计划摘要和回执的归属不随文件迁移改变。训练与 SSH 行为回归继续由 `packages/tooling/hep-deploy/platform-support/test.sh test-research` 发现。

`./kev-serving` 提供 `emit` 和 `probe`。入口读取锁定 Kev checkout，生成供官方 `serve.app` 装载的扩展和可原样发送的探针正文。Serving 测试核对出具摘要、原生协议与拒绝行为，由 `test-research` 发现。

离线数据工具通过本包 `contracts/` 提供命令入口，覆盖轨迹审计、样本复核、四分区准备、编码检查和训练发令。平台评测数据通过 H06 的来源分组合同接入。安全路由复用 `./trace-routing-profile` 构造器。[命令与验证](docs/kev-data.md)

从程序仓运行 `node packages/tooling/hep-deploy/dsh/typecheck.mts --package H16` 核对整包类型。该命令按机器目录解析当前源码和锁定 DSH 声明。

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
