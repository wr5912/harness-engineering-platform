# hep-sdk

受控 SDK（H09）。DSH 管理 Profile 从包根注册 `platformSdk`，管理入口与本机 CLI 共享公开的 `./operations`。宿主 Worker 随包构建并从操作实现所在目录启动，已接受的操作由后台进程继续处理，回执保存到工作区的 SDK 操作目录。

SDK 指南和调试的模型投影沿用 H02 给出的资产根。草稿变体可以查看本身的说明和示例，新建调试操作需使用已冻结的 Git 提交。

调用前按[公开合同](package.json)核对实例、操作代次、当前发布组与实参。每次派发只消费一次许可，连接中断或结果被拒后重新授权。组合逐叶复核，拒绝时不返回部分结果。获准根智能体使用原生 `run_code` 时，子调用独立授权，根结果等隔离 Worker 回收后再提交。见[通道回归](../../runtime/hep-business-runtime/adapter/test_sdk_ptc_control.mjs)和[原生执行回归](../../runtime/hep-business-runtime/adapter/test_sdk_ptc_runtime.mjs)。

实例入口与宿主 Worker 都使用持久化停止请求判定终态。若原生回执证实本次操作的容器已停，辅助停止命令失败也可登记 `stopped`。缺少停妥证据时登记 `unknown`，其他代次的终态回执会被丢弃。已取消运行的最终文本不写入操作回执或标准输出。 [实例停止回归](../../runtime/hep-business-runtime/adapter/test_sdk_runtime.mjs) · [Worker 停止回归](../../../tests/platform/hep-sdk/operations.test.mjs)

| 功能 | 入口与用例 |
| --- | --- |
| 管理 Profile 装载和卸载 | [原生插件装配](tests/plugin.test.mjs) |
| SDK 调试、回读及停止 | [公开操作入口的真实 Worker 验收](../../../tests/platform/hep-sdk/operations.test.mjs) |
| 托管 SDK 启动和代次核对 | [Runtime 命令验收](../../runtime/hep-business-runtime/adapter/test_managed_sdk_run.mjs) |
| 旧制品退役和回滚 | [部署更新验收](../../tooling/hep-deploy/test/update.test.mjs) |

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
