# hep-assistant-tools

H11 将管理请求交给原生 DSH 会话，通过[注册入口](src/index.ts)装配工具。恢复状态以原生会话事件为准。读取文档与附件先核对会话、路径和工作区权限，再交[共享解析器](../../tooling/hep-document-parser/README.md)处理。

[公开合同](package.json)供界面和管理请求共用。业务用例编号沿用 H02 的约束。修改工具时核对真实可见范围、结果脱敏、冷会话恢复及卸载。

| 功能 | 验收入口 |
| --- | --- |
| 原生冷会话、路由与工具卸载 | [会话投影](tests/assistant-projection-cache.test.mjs) · [原生装载与冷会话](../../../tests/platform/hep-assistant-tools/native-entry.test.mjs) |
| 管理任务切换、原生权限与编排草稿 | [作用域集成](../../../tests/platform/hep-web/assistant-scope-switch.test.mjs) |
| 文档与附件读取、分页及作用域 | [文档读取](tests/assistant-documents.test.mjs) |
| 工具请求和管理资料 | [工具合同](tests/assistant-action-catalog.test.mjs) · [管理资产](tests/assistant-business-assets.test.mjs) |
| 决策抽取校验与原生工具作用域 | [原生作用域](../../../tests/platform/hep-assistant-tools/extraction-scope.test.mjs) |
| 仓库登记、来源身份与实际工作区切换 | [仓库登记](../../../tests/platform/hep-assistant-tools/assistant-repositories.test.mjs) |
| 浏览器输入、访问范围与驱动回执 | [包内策略](tests/browser-policy.test.mjs) · [驱动集成](../../../tests/platform/hep-assistant-tools/assistant-browser.test.mjs) |

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
