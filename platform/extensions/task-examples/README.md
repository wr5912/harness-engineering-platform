# 任务智能体样例工具

现行运行源码位于业务仓 `shared/task-runtime.mjs`。业务仓的 `tools/build-task-runtime.mjs` 生成四个原生 Harness 的 `dsh/managed/task-runtime.mjs`。在业务仓执行 `node tools/build-task-runtime.mjs --check` 核对制品，并执行 `node --test tests/task-runtime.test.mjs` 验证原生 Profile、任务行为和报告回读。

旧 Experiment 样例源码与用例保存在平台仓提交 `e2ee6137ca393efad9dc756d0ffa9eb9e930dc94` 的本目录。旧代码变体的 `workflowTool` 配置属于该历史实现。当前 Profile 直接加载业务 Harness 制品，任务范围及验收依据见各业务智能体目录。
