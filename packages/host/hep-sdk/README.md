# hep-sdk

受控 SDK（H09）。DSH 管理 Profile 从包根注册 `platformSdk`，管理入口与本机 CLI 共享公开的 `./operations`。宿主 Worker 随包构建并从操作实现所在目录启动，已接受的操作由后台进程继续处理，回执保存到工作区的 SDK 操作目录。

SDK 指南和调试的模型投影沿用 H02 给出的资产根。草稿变体可以查看本身的说明和示例，新建调试操作需使用已冻结的 Git 提交。

受控操作预留会核对登记的原生发布组。每次私有通道请求都复核同一实例、操作代次及发布组。已登记发布组的受控 SDK 从 `list-tools` 读取当前只读目录并由 DSH 原生执行器在单个根 Session 内装载。目录版本、原生调用标识、实参及当前绑定一并用于 `authorize-tool`。`dispatch-tool` 消费当次许可，H04 在出站和结果返回前分别检查，连接断开或结果拒绝后许可仍已消费。发布组为空且主体未获 PTC 资格时，使用单次文本路径。

当前受控原生目录支持已登记的普通 MCP、OpenAPI GET 和带固定逐叶只读证明的内置组合。签发组合在每一叶实际出站前分别复核父许可及叶策略，失败时拒绝返回部分结果。受控 PTC 只向获准的根 Agent 装载 DSH 原生 `run_code`，子调用使用当次发布目录和独立许可。宿主校验当前镜像和实际程序摘要，并确认本次隔离 Worker 回收后才允许提交根结果。独立适配器从 V7 起提供 PTC 资格。原生路径和受控执行已通过锁定 DSH stdio 与本机 Mock 验收。 [通道回归](../../runtime/hep-business-runtime/adapter/test_sdk_ptc_control.mjs) · [原生执行回归](../../runtime/hep-business-runtime/adapter/test_sdk_ptc_runtime.mjs)

实例入口与宿主 Worker 都使用持久化停止请求判定终态。若原生回执证实本次操作的容器已停，辅助停止命令失败也可登记 `stopped`。缺少停妥证据时登记 `unknown`，其他代次的终态回执会被丢弃。已取消运行的最终文本不写入操作回执或标准输出。 [实例停止回归](../../runtime/hep-business-runtime/adapter/test_sdk_runtime.mjs) · [Worker 停止回归](../../../tests/platform/hep-sdk/operations.test.mjs)

当前注册入口、操作入口及私有 Worker 使用各领域包的公开出口。原生链接计划已移除聚合包依赖，现役磁盘入口使用的历史聚合地址随制品换代复验。

真实入口和回归对应关系

| 功能 | 入口与用例 |
| --- | --- |
| 管理 Profile 装载和卸载 | [原生插件装配](tests/plugin.test.mjs) |
| SDK 调试、回读及停止 | [公开操作入口的真实 Worker 验收](../../../tests/platform/hep-sdk/operations.test.mjs) |
| 托管 SDK 启动和代次核对 | [Runtime 命令验收](../../runtime/hep-business-runtime/adapter/test_managed_sdk_run.mjs) |
| 旧制品退役和回滚 | [部署更新验收](../../tooling/hep-deploy/test/update.test.mjs) |

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
