# hep-evaluation

H06 维护用例、评测与比较。`apps/cli/hep eval` 和管理 RPC 共用[公开合同](package.json)。H02 提交资产编辑，宿主适配器负责来源授权、挂载、启动与取消，H14 保存登记与归档。

- 比较前核对用例选择、冻结输入、执行代码和同批制品的摘要。读取 Run 时按所属程序根验证入口和证据。对历史回执沿用当次固定来源。
- 审读按同一原生会话核对材料读取、写入与回读。导出决策数据和下游留出共用同源分组规则，避免同源样本同时用于训练与独立评测。

见[评测与复核](../../../docs/platform-design/03_存储架构与数据契约.md#评测与复核)。

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
