# 仓库检查

五仓入口为 `tools/hep-lab check`，程序仓入口为 `platform/hep check`。`--changed` 缩小文件扫描范围，棘轮仍按整仓计数。`--json` 提供全部位置和每项耗时。`--strict` 立即按规则模式处理发现的问题。

```bash
pnpm --dir platform/check install --frozen-lockfile
platform/check/bootstrap-gitleaks.sh
platform/check/bootstrap-quality.sh
platform/hep check --json
```

打包机可预缓存已锁定的 pnpm 依赖并追加 `--offline`。gitleaks 按系统和架构验证完整制品 SHA-256 后写入 `.local/check-tools/`。现场预备的 gitleaks 可由 `HEP_GITLEAKS` 指定。

`tools/hep-lab workspace init` 为包含检查配置的工作树启用 `.hep/hooks`。`pre-commit` 检查暂存文件，`commit-msg` 检查提交说明，`pre-push` 调用同一全量检查入口。单独检出的子仓通过 `HEP_CHECK_PROGRAM_ROOT` 指定匹配的程序仓，便于复用同一规则实现。

首批启用 H 和 L 执行点。L 检查在 2026-11-29 前报告告警，随后应用注册表规定的阻断或棘轮模式。命令或依赖错误立即返回失败。其他阶段接入时使用 `--point B|I|D|R` 选择对应规则。

各仓在 `.hep/checks.json` 选择适用规则。棘轮保存在 `.hep/ratchet.json`，全量检查会下调改善后的计数。首次增加度量时使用 `--init-ratchet` 建立基线，并把结果与规则一起提交。`C-REV-01` 使用 ESLint、Ruff、jscpd、Knip 和 Vulture 核对复杂度、超长源码、重复块、未使用声明与未处理 Promise。Knip 核对平台插件项目，Promise 检查使用平台插件的类型配置。现场预备的 Ruff 和 Vulture 可分别用 `HEP_RUFF`、`HEP_VULTURE` 指定。

需要登记阶段性例外时，编辑对应仓库的 `.hep/check-exemptions.yaml`。每条记录包含检查 `id`、匹配 `path`、说明 `reason` 和 `expires` 日期，期限最多 30 天。扫描日志、证据与纠错记录时只报告路径、行号和规则类型。

检查回归由平台 `hep test test-runtime` 发现，也可单独执行 `node --test platform/test/governance-check.test.mjs`。

变异检查使用隔离副本。`platform/test/stryker.config.mjs` 抽样路径优先级和 env 端口范围，使用 `node:test` 执行现有测试。Stryker 9.4.0 本机样本杀死 14/19 个变异体，路径 3/3，env 11/16。用 `mutmut.toml` 作为临时项目的 `pyproject.toml`，将 `workspace_paths.py` 和相应测试放入 `src/` 和 `tests/`，以 `*instance_belongs_to_workspace__mutmut_*` 抽样 Python 实例归属判断。mutmut 3.6.0 杀死 39/74 个，35 个存活。保持存活样本作为后续用例的覆盖线索。 [Stryker 配置](https://stryker-mutator.io/docs/stryker-js/configuration/) · [mutmut 配置](https://mutmut.readthedocs.io/en/latest/)
