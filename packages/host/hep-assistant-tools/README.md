# hep-assistant-tools

管理助手工具（H11）。DSH 管理 Profile 从包根装载，`src/index.ts` 注册路由、投影和工具。`src/assistant.ts` 处理请求和操作，`src/assistant-projection.ts` 从原生 Session 事件恢复会话状态，`src/assistant-output.ts` 负责脱敏与模型回执。文档读取保留 H11 的会话与路径约束，解析使用[共享文档工具](../../tooling/hep-document-parser/README.md)。

`./business-cases` 定义管理助手提交业务用例的输入字段和校验，使用 H02 的用例编号合同。C01 读取 `./assistant-view` 与 `./repositories` 的公开合同。H11 包类型检查直接覆盖三项公开合同。

H11 通过 H01 公开合同装载原生 DSH 模块、解析程序和本地工作区路径，以及核对登记仓库的远端身份与可选传输地址。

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
