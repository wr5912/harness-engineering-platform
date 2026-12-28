# hep-feedback

平台反馈与候选（H15）。DSH 管理 Profile 通过包根注册 `platformFeedback`，`./feedback` 提供管理复核及原生回执接收，`./record` 声明反馈记录和存储合同。

宿主将当前工作区的存储句柄交给反馈处理器，从 R03 公开证据合同校验原生回执。正式用例修改沿用 H06 已有的复核和确认流程。

反馈节点在装配时直接声明证据、控制和存储的所属包。历史编译制品所用的聚合入口随对应制品换代复核。

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
