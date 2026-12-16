# hep-assets

业务与管理资产操作（H02）。DSH 管理 Profile 通过根入口注册 `platformAssets`。Web 服务就绪后由本插件登记智能体资产路由，卸载时撤下路由并取消在途请求。变体、评测和 MCP 管理视图通过 Cordis 服务提供，单项服务缺席时资产路由可继续工作。

- `./source` 提供业务来源解析、Git 固定版本、目录快照、文件读取与编辑事务。
- `./assets` 提供业务资产操作、管理请求、预览、语法检查、固定资产读取和文档整理。管理路由与 CLI 也通过此入口发现任务能力、预览和执行资产装配。
- `./agent-actions` 提供已停用研究动作的判定，供管理请求和助手动作目录共用。
- `./business-asset-contract` 可在编译前读取并验证业务仓工作树或固定提交的合同。兼容范围由本包 `package.json` 中的 `hepAssetContract` 声明。
- `./local-capabilities` 解析业务资产 `dsh/managed/role-tool-matrix.yaml` 中的本地工具和模型路由声明，供实例装配、模型投影和评测读取冻结证据时使用。
- `./candidate-files` 枚举候选文件、计算快照摘要，并校验装配文件。同步和异步快照记录文件内容与执行位。
- `./harness-runtime-config` 解析 `harness.yaml` 的模型、Preset、角色指令与工作区声明，供独立 SDK 和来源目录使用。
- `./harness-runtime` 核对固定来源身份和引用文件，并保留原解析出口。
- `./harness-preset-projection` 按已解析的 Harness 将 Preset 和角色模型绑定写入托管或独立运行的副本，保留来源文件。
- `./version-source` 从指定 Git 提交读取固定的历史 EXP 和 VAR，复用 `./version-id` 的身份规则。当前业务来源继续使用 `./source`。
- `./asset-rpc` 校验资产请求的名称、字段和仓库相对路径，使管理接口返回一致的错误码和详情。
- `./asset-error` 提供冷源码和已构建服务共用的 `AssetOperationError`。`./asset-files` 提供工作区路径检查与原子写入，`./candidate-path` 核对固定 Candidate 的文件和目录，`./business-module` 读取工作区登记的业务公开导出并核对摘要。
- 包内文档事务测试覆盖引用检查、幂等和失败恢复。程序仓的 H02 集成测试执行原生装载、身份拒绝、预览与真实写入、摘要冲突及卸载。业务来源与资产合同用例复用程序仓的共享 Git 夹具。

在程序仓使用当前工作树运行 H02 源码回归。

```bash
source ../tools/hep-env.sh --inherit
"$HEP_NODE" --experimental-transform-types --test packages/host/hep-assets/tests/*.test.mjs tests/platform/hep-assets/*.test.mjs
```

`C-CON-04` 从该测试目录校验业务仓提供的合同样例。合并后的插件装配回归使用 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin`。
