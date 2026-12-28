# hep-assets

H02 负责业务与管理资产的读取、预览和写入。CLI 与管理请求使用同一[公开入口](package.json)。变更兼容范围时核对[业务仓合同](../../../docs/adr/0006-business-asset-contract.md)。

可编辑业务来源解析到授权工作树，固定提交只读。预览和提交核对来源、路径、引用及快照，避免覆盖并行修改。Preset 与模型绑定投影到运行副本，原始资产保留在来源仓。历史 EXP 和 VAR 只用于读取对应版本。

在程序仓使用当前工作树运行 H02 源码回归。

```bash
source ../tools/hep-env.sh --inherit
"$HEP_NODE" --experimental-transform-types --test packages/host/hep-assets/tests/*.test.mjs tests/platform/hep-assets/*.test.mjs
```

`C-CON-04` 从该测试目录校验业务仓提供的合同样例。合并后的插件装配回归使用 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin`。
