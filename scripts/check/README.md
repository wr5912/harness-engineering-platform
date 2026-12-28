# 仓库检查

七仓联合入口为 `tools/hep-lab check`，程序仓入口为 `packages/tooling/hep-deploy/platform-support/hep check`。`--changed` 缩小文件扫描范围，棘轮仍按整仓计数。`--json` 提供门禁发现的位置和每项耗时。`--strict` 立即按规则模式处理发现的问题。

`--inventory` 在 L 执行点盘点命中并保留门禁判定和退出码。报告包含未豁免命中、有效豁免覆盖和过期豁免登记。加 `--json` 可查看各文件计数、逐条位置、棘轮基线、检查器版本和工作树摘要。盘点期间工作树摘要变化会报错。盘点不写入棘轮基线。

文件级 ESLint 分析按文件内容和检查工具身份缓存。用 `--no-cache` 复查原始结果，JSON 的质量阶段记录耗时和命中数。全仓关系、棘轮和豁免每次重新计算。

`C-LFX-01` 核对当前草稿及发布制品的 Code 节点、嵌套流程和递归使用的业务模块。组合通过 `metadata.hep.modules` 登记 `.py` 文件，节点与共用模块通过 `hep_lfx.business("模块名")` 引用。检查使用 Python 语法树，覆盖仅修改共用模块的提交。发布入口复用同一校验并检查固定子组合。每个编排只保存当前草稿或当前发布。检查拒绝草稿和发布并存、历史版本记录、历史留存清单及无当前引用的冻结包或外置对象。已发布编排的在仓源码须与当前冻结包对应。

```bash
tools/hep-lab platform check --strict --id C-LFX-01 \
  --root "$PWD/harness-engineering-platform-data" --json
```

在集成工作区根目录复查数据仓与业务智能体仓。

```bash
tools/hep-lab platform check --inventory --strict --id C-REV-01 \
  --root "$PWD/harness-engineering-platform-data" \
  --root "$PWD/manager-workspace/business-agents" --json
```

```bash
pnpm --dir scripts/check install --frozen-lockfile
scripts/check/bootstrap-gitleaks.sh
scripts/check/bootstrap-quality.sh
packages/tooling/hep-deploy/platform-support/hep check --json
```

打包机可预缓存已锁定的 pnpm 依赖并追加 `--offline`。gitleaks 按系统和架构验证完整制品 SHA-256 后写入 `.hep/state/check-tools/`。现场预备的 gitleaks 可由 `HEP_GITLEAKS` 指定。

质量工具安装到程序仓的 `.hep/state/check-tools/quality/`。`C-CON-04` 使用当前 Node 和工作区 Python 分别运行两仓的资产合同测试。集成环境可从控制仓运行 `./tests/python.sh --run ./tools/hep-lab check`，使用隔离的测试依赖。

`tools/hep-lab workspace init` 为包含检查配置的工作树启用 `.hep/hooks`。`pre-commit` 检查暂存文件，`commit-msg` 检查提交说明，`pre-push` 调用同一全量检查入口。业务仓使用离线发布包，各仓完整工作区检查仍使用同一规则实现。其他子仓单独检出时可通过 `HEP_CHECK_PROGRAM_ROOT` 指定匹配的程序仓。

首批启用 H 和 L 执行点。L 检查在 2026-11-29 前报告告警，随后应用注册表规定的阻断或棘轮模式。命令或依赖错误立即返回失败。其他阶段接入时使用 `--point B|I|D|R` 选择对应规则。

各仓在 `.hep/checks.json` 选择适用规则。棘轮保存在 `.hep/ratchet.json`，全量检查会下调改善后的计数。首次增加度量时使用 `--init-ratchet` 建立基线，并把结果与规则一起提交。`C-REV-01` 使用 ESLint、Ruff、jscpd、Knip 和 Vulture 核对复杂度、超长源码、重复块、未使用声明与未处理 Promise。Knip 核对平台插件项目，Promise 检查使用平台插件的类型配置。现场预备的 Ruff 和 Vulture 可分别用 `HEP_RUFF`、`HEP_VULTURE` 指定。

同目录的 `.ts` 和 `.mjs` 同时进入检查时，检查器用锁定的 TypeScript 编译器重新生成输出。字节完全一致时，源码复杂度和重复块只计入 `.ts`。产物发生手工修改、编译报错或找不到纳入检查的 `.ts` 时，`.mjs` 继续接受源码检查。

聚合依赖的使用证据还包括原生插件链接计划、客户端入口的声明与实际导入、冷启动的物理引用，以及已选择 SDK 公开制品中的同根解析。检查按实际解析位置区分聚合供给与包私有副本。缺少消费者证据的依赖继续由 Knip 报告，包提供和安装锁由 `C-DEP-04` 核对。

需要登记阶段性例外时，编辑对应仓库的 `.hep/check-exemptions.yaml`。每条记录包含检查 `id`、匹配 `path`、说明 `reason` 和 `expires` 日期，期限最多 30 天。扫描日志、证据与纠错记录时只报告路径、行号和规则类型。

检查回归由平台 `hep test test-runtime` 发现，也可单独执行 `node --test packages/tooling/hep-deploy/platform-support/test/governance-check.test.mjs`。

## 变异抽样

从隔离检出的程序仓根目录，用本机已准备的 Stryker 9.4.0 运行 `stryker run packages/tooling/hep-deploy/platform-support/test/stryker.config.mjs`。`HEP_MUTATION_SAMPLE` 选择样本，缺省使用 `paths-env`。每组先运行所选原版测试，再变异指定源码范围。确认原版用例实际执行且通过，记录 JSON 中的杀死、存活、超时与异常。 [Stryker 配置](https://stryker-mutator.io/docs/stryker-js/configuration/)

| 样本 | 变异范围 | 现有测试 | 杀死 / 存活 / 超时 |
| --- | --- | --- | --- |
| `paths-env` | 路径优先级、env 端口范围 | `paths.test.mjs`、`env-config.test.mjs` | 14 / 5 / 0 |
| `store` | `packages/host/hep-persistence-postgres/contracts/postgres-credentials.ts` 的 PostgreSQL 连接文件类型与权限检查 | `core.test.mjs` 的独立工作区 PostgreSQL 初始化与恢复 | 2 / 2 / 0（历史回执） |
| `installation-engine` | 已有安装的非交互覆盖确认 | `install.test.mjs` 的非交互拒绝和备份回滚 | 8 / 4 / 0 |
| `mcp-client-core` | MCP 服务身份与名称重复检验 | `mcp-group-v2.test.mjs` 从源码构建并连接本机模拟服务 | 5 / 5 / 0 |
| `mcp-target-identity` | MCP v2 分组目标摘要的重复服务拒绝 | `mcp-group-v2.test.mjs` 的正常分组和旧 v1/新 v2 兼容边界 | 8 / 0 / 0 |

安装组使用 `HEP_PYTHON` 指定已选定的解释器。Store 组须设置 `HEP_TEST_POSTGRES_IMAGE` 为本机已缓存的 PostgreSQL 17 镜像，Compose 不拉取镜像，测试使用独立工作区与环回端口。Store 组从沙箱中的 H14 `resources/migrations/` 读取 SQL，并使用已准备的 H14 `node_modules` 解析 PostgreSQL 依赖和 H01 合同。Store 和 MCP 组均使用 `packages/tooling/hep-deploy/platform-support/plugin/node_modules`，这些依赖目录须为实体目录，供 Stryker 链接到沙箱。JSON 回执位于 `reports/mutation/`，缺省组写入 `mutation.json`，其余以样本名称命名。

平台构建读取 H03 的 TypeScript 分派入口。旧变异抽样回执使用过专用格式补丁，按原回执复核历史批次。

当前工作区路径和实例归属通过 `node --test packages/tooling/hep-deploy/platform-support/plugin/test/workspace-paths.test.mjs` 验证。用例运行 TypeScript 路径 API 与公开 CLI，覆盖分离的程序和数据根、来源归属、历史根、路径别名及无效定位文件。

历史工作区变异抽样使用 mutmut 3.6.0 对原 Python `instance_belongs_to_workspace` 变异，杀死 39/74 个，35 个存活。固定提交 `778bcb44a914deb7de0f652bd4153b6904ad78a2` 保存当时的 `platform/check/mutmut.toml` 配置。该结果保留为 Python 版本的历史记录。

## 业务仓检查包

在已准备检查依赖和平台构建依赖的程序检出中运行
`node scripts/check/distribute.mts --out-dir <新目录> --archive <hep-check.tar.gz>`。
包目录包含版本、平台来源提交、入口 `bin/hep-check` 以及用于 H、L 检查的同版规则与 Node 依赖。
`C-CON-05` 核对业务仓暂存的本地入口及各阶段的延期清单。集成工作区直接使用当前检查器。独立检出使用 1.0.5 或更新版本的检查包，业务 Git hook 在缺少适用版本时运行本仓检查并报告待补验规则。
检查版本使用 `hep check --version` 或包入口的 `--version`。
工作区同步按程序提交生成业务缓存，并将 `.hep/state/hep-check/current` 指向已准备版本。
独立检出的安装位置和本地检查见业务仓 README。
