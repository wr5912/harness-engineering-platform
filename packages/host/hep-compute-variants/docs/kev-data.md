# KEV 离线数据工具

使用显式输入文件整理离线轨迹、复核数据和训练输入身份。编码检查默认使用本地分词器缓存，下载由 `--allow-tokenizer-download` 显式启用。

## 调用

从平台 context 获取 `program_root`。下列脚本位于程序根的 `packages/host/hep-compute-variants/contracts/`，可用工作区 Node 执行。实际原生编码通过选定的 Python 环境加载 Kev 和分词器。命令帮助使用 `--help`，机器回执使用 `--json`。

- `node audit-trace.ts TRACE [TRACE ...] --out NEW_DIR` 只读核对轨迹结构、原生耗时和调用配对，保存脱敏证据。
- `node trace-samples.ts discover|extract TRACE ... --out NEW_DIR` 只读生成决策发现清单或待复核样本，输出中文 `report.md`、机器产物与 `stage-status.json`。
- `node dataset-compile.ts annotate --samples FILE --annotations FILE --out NEW_DIR` 合并样本标签。`node dataset-compile.ts compile --input FILE [FILE ...] --out NEW_DIR` 使用同一编译规则导出审核样本与隔离记录。
- `node split-dataset.ts --input FILE --out NEW_DIR` 按来源闭包和编译标签切成四份，用原有 `--seed` 重放历史分区分配。以 `split-manifest.json` 核对实际分区。
- `node audit-dataset.ts --dataset-dir DIR --out NEW_DIR` 检查四个非空分区的编译记录、原生输入和来源关联，保存 `dataset-audit.json`、`stage-status.json` 和 `report.md`。
- `node legacy-native.ts inspect|build|audit` 保留原生 KEV 数据身份，重放原始输入和复核证据以确认四分区。
- `node training-plan.ts prepare|commands` 复核数据与模型摘要，保存训练方案或返回命令卡。固定参考从 `HARNESS_MANAGER_DSH_HOME` 读取。
- `node check-encoding.ts --plan FILE --kev-root DIR --out NEW_REPORT.json` 复核冻结计划、原生 Kev checkout、标签、洗牌和编码长度，汇总分区统计并写报告。指定的 Python 环境调用固定 Kev 和分词器，逐次返回原生测量。
- `node platform-export.ts MANIFEST.json --out NEW_DIR` 核对平台冻结导出清单与回执，保留分组、来源、复核证据及四个原用途。退出 0 表示转换就绪，退出 1 表示阻断或文件操作异常，退出 2 表示参数无效。转换检查明细保存在 `platform-bridge-report.json` 和 `report.md`。

输入与输出使用绝对路径，输出必须是新的空目录。原始轨迹和既有原生数据工具通过 `stage-status.json` 提供 `completed`、`requires_review`、`blocked` 和 `reason_codes`。退出 0 仍可能需要复核，退出 2 表示已报告阻断，退出 1 表示输入或 I/O 异常。未知状态先读取原输出，已有结果保留。方法与业务解释由调用 Skill 的引用资料维护。

## 原始轨迹与既有原生数据合同

训练方案复用本包的分区审计、原生输入身份和既有原生数据重放。`human-report.ts` 为轨迹、训练准备和编码检查统一生成中文报告及回执，独立调用时从标准输入读取 JSON 请求。管理助手通过 `HARNESS_PROGRAM_ROOT` 指定已核对的程序根。函数参数和返回字段以源码及测试为准。

## 安全路由合同

安全路由通过包的 `./trace-routing-profile` 出口使用构造器，配置读取 [security-routing-contract.json](../assets/kev-data/security-routing-contract.json)。回执仍使用 `assets/security-routing-contract.json` 表示该合同，并记录实读文件的摘要。固定上游校验器及许可的来源、提交和摘要见 [upstream/README.md](../assets/kev-data/upstream/README.md)。

## 验证

从程序根执行 `node --test packages/host/hep-compute-variants/tests/kev-data/test_*.mts`，或使用 `packages/tooling/hep-deploy/platform-support/test.sh test-research` 统一调度。原生输入和平台回执的固定上游对照从统一环境入口读取 `KEV_UPSTREAM_ROOT` 和 Python，并核对锁定提交。
