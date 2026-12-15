# 仓库检查

五仓入口为 `tools/hep-lab check`，程序仓入口为 `platform/hep check`。`--changed` 缩小文件扫描范围，棘轮仍按整仓计数。`--json` 提供全部位置和每项耗时。`--strict` 立即按规则模式处理发现的问题。

```bash
pnpm --dir platform/check install --frozen-lockfile
platform/check/bootstrap-gitleaks.sh
platform/check/bootstrap-quality.sh
platform/hep check --json
```

打包机可预缓存已锁定的 pnpm 依赖并追加 `--offline`。gitleaks 按系统和架构验证完整制品 SHA-256 后写入 `.hep/state/check-tools/`。现场预备的 gitleaks 可由 `HEP_GITLEAKS` 指定。

质量工具安装到程序仓的 `.hep/state/check-tools/quality/`。五仓环境同时从业务仓安装合同检查依赖，`C-CON-04` 使用该 Python 运行样例。

`tools/hep-lab workspace init` 为包含检查配置的工作树启用 `.hep/hooks`。`pre-commit` 检查暂存文件，`commit-msg` 检查提交说明，`pre-push` 调用同一全量检查入口。业务仓使用离线发布包，各仓完整工作区检查仍使用同一规则实现。其他子仓单独检出时可通过 `HEP_CHECK_PROGRAM_ROOT` 指定匹配的程序仓。

首批启用 H 和 L 执行点。L 检查在 2026-11-29 前报告告警，随后应用注册表规定的阻断或棘轮模式。命令或依赖错误立即返回失败。其他阶段接入时使用 `--point B|I|D|R` 选择对应规则。

各仓在 `.hep/checks.json` 选择适用规则。棘轮保存在 `.hep/ratchet.json`，全量检查会下调改善后的计数。首次增加度量时使用 `--init-ratchet` 建立基线，并把结果与规则一起提交。`C-REV-01` 使用 ESLint、Ruff、jscpd、Knip 和 Vulture 核对复杂度、超长源码、重复块、未使用声明与未处理 Promise。Knip 核对平台插件项目，Promise 检查使用平台插件的类型配置。现场预备的 Ruff 和 Vulture 可分别用 `HEP_RUFF`、`HEP_VULTURE` 指定。

需要登记阶段性例外时，编辑对应仓库的 `.hep/check-exemptions.yaml`。每条记录包含检查 `id`、匹配 `path`、说明 `reason` 和 `expires` 日期，期限最多 30 天。扫描日志、证据与纠错记录时只报告路径、行号和规则类型。

检查回归由平台 `hep test test-runtime` 发现，也可单独执行 `node --test platform/test/governance-check.test.mjs`。

## 变异抽样

从隔离检出的程序仓根目录，用本机已准备的 Stryker 9.4.0 运行 `stryker run platform/test/stryker.config.mjs`。`HEP_MUTATION_SAMPLE` 选择样本，缺省使用 `paths-env`。每组先运行所选原版测试，再变异指定源码范围。确认原版用例实际执行且通过，记录 JSON 中的杀死、存活、超时与异常。 [Stryker 配置](https://stryker-mutator.io/docs/stryker-js/configuration/)

| 样本 | 变异范围 | 现有测试 | 杀死 / 存活 / 超时 |
| --- | --- | --- | --- |
| `paths-env` | 路径优先级、env 端口范围 | `paths.test.mjs`、`env-config.test.mjs` | 14 / 5 / 0 |
| `store` | `store.mts` 的 PostgreSQL 连接文件类型与权限检查 | `core.test.mjs` 的独立工作区 PostgreSQL 初始化与恢复 | 2 / 2 / 0 |
| `installation-engine` | 已有安装的非交互覆盖确认 | `install.test.mjs` 的非交互拒绝和备份回滚 | 8 / 4 / 0 |
| `mcp-client-core` | MCP 服务身份与名称重复检验 | `mcp-group-v2.test.mjs` 从源码构建并连接本机模拟服务 | 5 / 5 / 0 |
| `mcp-target-identity` | MCP v2 分组目标摘要的重复服务拒绝 | `mcp-group-v2.test.mjs` 的正常分组和旧 v1/新 v2 兼容边界 | 8 / 0 / 0 |

安装组使用 `HEP_PYTHON` 指定已选定的解释器。Store 组须设置 `HEP_TEST_POSTGRES_IMAGE` 为本机已缓存的 PostgreSQL 17 镜像，Compose 不拉取镜像，测试使用独立工作区与环回端口。Store 和 MCP 组复用按锁准备的插件依赖，`platform/plugin/node_modules` 使用实体目录供 Stryker 链接到沙箱。JSON 回执位于 `reports/mutation/`，缺省组写入 `mutation.json`，其余以样本名称命名。

平台构建从原生管理入口提取 dispatch 供工具调用复用。Stryker 9.4.0 默认 TypeScript 打印器改写原文格式，会使该提取在未激活变异时失败。重放 MCP 样本时，在隔离的工具副本根运行 `patch -p1 < "$HEP_STRYKER_FORMAT_PATCH"`，该变量指向本批次回执的 `stryker-9.4.0-format-preserving.patch`。然后使用该副本中的 Stryker 运行。补丁在本机 Babel 7.28.6 上保留原文格式，变异位置、现有测试和程序源码保持原样。

Python 抽样使用 `mutmut.toml` 作为临时项目的 `pyproject.toml`，将 `workspace_paths.py` 和相应测试放入 `src/` 和 `tests/`，以 `*instance_belongs_to_workspace__mutmut_*` 抽样实例归属判断。mutmut 3.6.0 杀死 39/74 个，35 个存活。 [mutmut 配置](https://mutmut.readthedocs.io/en/latest/)

## 业务仓检查包

在已准备检查依赖和平台构建依赖的程序检出中运行
`node platform/check/distribute.mts --out-dir <新目录> --archive <hep-check.tar.gz>`。
包目录包含版本、平台来源提交、入口 `bin/hep-check` 以及用于 H、L 检查的同版规则与 Node 依赖。
检查版本使用 `hep check --version` 或包入口的 `--version`。
工作区同步按程序提交生成业务缓存，并将 `.hep/state/hep-check/current` 指向已准备版本。
独立检出的安装位置和本地检查见业务仓 README。
