# 仓库测试

本目录保存稳定、确定、可重复的机器合同测试。它们覆盖项目验收矩阵中的部分 `PA-xx`，不替代真实 DSH、浏览器、模型、MCP 或 Experiment 行为观察。

## 运行方式

```bash
# 研究合同和锁定 KEV 原生对照
packages/tooling/hep-deploy/platform-support/test.sh test-research

# TypeScript 合同测试，包括离线预构建、Profile 和原生 Preset
packages/tooling/hep-deploy/platform-support/test.sh test-unit

# DSH 适配层的 Node 测试（统一环境由 with-env 入口加载）
../tools/with-env.sh node --test packages/runtime/hep-business-runtime/adapter/test_startup_vector.mjs \
  packages/runtime/hep-business-runtime/adapter/test_tree_identity.mjs \
  packages/runtime/hep-business-runtime/adapter/test_module_boundary.mjs
```

业务 Harness 的测试随资产保存在业务仓库 `manager-workspace/business-agents/agents/security-operations-expert/tests/`。仍由 pytest 驱动的业务 Harness、管理助手 Skill 和 LFX 测试统一运行工作区 `tools/test/python.sh`。

[平台生命周期回归](platform/lifecycle.test.mjs)由 `test-runtime` 调度，使用[共享私有程序根夹具](support/resilience-program.mts)验证产品入口、初始化、重启和恢复。

`test_home_submounts.mjs` 读取容器内 `/proc/self/mountinfo`，只在核验容器中执行，不加入宿主机的 Node 批量测试。

## 测试与实机验证的边界

| 内容 | 放置位置 | 能证明什么 |
|---|---|---|
| schema、路径、摘要、状态转换、失败分支 | `tests/` 或 owning module 邻近测试 | 对应机器合同没有回归 |
| Docker 挂载、镜像与实际 DSH 装载 | 适配层探针和 Experiment evidence | 声明环境中的技术事实 |
| Web 工作区、Session、消息和结果 | `PA-08` 的浏览器 E2E 或人工实录 | 完整用户路径在该环境可用 |
| Harness 变化 | 对应 Experiment 的 Run 和 Decision | 声明输入、模型和环境下的研究观察 |
| Research Release 复现 | 静态清单测试加实际重新装载 | 该具体研究版本可恢复 |

自动化测试成功不表示 Harness 改动有效，也不表示生产可用。反过来，一次实机记录也不能替代稳定解析器和状态机的回归测试。
