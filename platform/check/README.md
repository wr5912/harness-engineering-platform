# 仓库检查

五仓入口为 `tools/hep-lab check`，程序仓入口为 `platform/hep check`。`--changed` 缩小文件扫描范围，棘轮仍按整仓计数。`--json` 提供全部位置和每项耗时。`--strict` 立即按规则模式处理发现的问题。

```bash
pnpm --dir platform/check install --frozen-lockfile
platform/check/bootstrap-gitleaks.sh
platform/hep check --json
```

打包机可预缓存已锁定的 pnpm 依赖并追加 `--offline`。gitleaks 按系统和架构验证完整制品 SHA-256 后写入 `.local/check-tools/`。现场预备的 gitleaks 可由 `HEP_GITLEAKS` 指定。

`tools/hep-lab workspace init` 为包含检查配置的工作树启用 `.hep/hooks`。`pre-commit` 检查暂存文件，`commit-msg` 检查提交说明，`pre-push` 调用同一全量检查入口。单独检出的子仓通过 `HEP_CHECK_PROGRAM_ROOT` 指定匹配的程序仓，便于复用同一规则实现。

首批启用 H 和 L 执行点。L 检查在 2026-11-29 前报告告警，随后应用注册表规定的阻断或棘轮模式。命令或依赖错误立即返回失败。其他阶段接入时使用 `--point B|I|D|R` 选择对应规则。

各仓在 `.hep/checks.json` 选择适用规则。棘轮保存在 `.hep/ratchet.json`，全量检查会下调改善后的计数。首次增加度量时使用 `--init-ratchet` 建立基线，并把结果与规则一起提交。T02 的度量覆盖源码的认知复杂度、嵌套、函数长度和文件长度。

需要登记阶段性例外时，编辑对应仓库的 `.hep/check-exemptions.yaml`。每条记录包含检查 `id`、匹配 `path`、说明 `reason` 和 `expires` 日期，期限最多 30 天。扫描日志、证据与纠错记录时只报告路径、行号和规则类型。

检查回归由平台 `hep test test-runtime` 发现，也可单独执行 `node --test platform/test/governance-check.test.mjs`。
