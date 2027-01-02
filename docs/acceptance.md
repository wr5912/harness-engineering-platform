# 平台验收入口

七仓端到端验收在专用隔离环境中运行 `tools/hep-lab workspace test journeys`。从固定批次开始，按各阶段的起点、活动、完成条件和交接要求核对实际回执。[七仓 01–12 核心用户旅程与运行方法](https://github.com/wr5912/hep-lab/blob/main/tests/README.md)

七仓正式发布通过控制仓 `tools/hep-lab release` 核对七仓来源、插件发布原件、同一候选的 12 条必验旅程及逐项证据，通过后生成正式发布回执。

平台套件回归在七仓工作区运行。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test core --environment acceptance-amd64 --report .hep/evidence/core.json
```

单项修订可执行 `tools/hep-lab workspace test <套件> --report <路径>`。套件及环境参数见 `tools/hep-lab workspace test --help`。

运行生成 JSON、HTML 和简要 Markdown。Markdown 摘要包含套件结果、时间和原始回执摘要，JSON 记录来源版本并区分通过、失败、受阻与证据不足。各阶段按完成条件核对安装和恢复回执、实际装载版本、业务 Run 与原生运行证据。套件结果只证明其实际执行范围。历史项目编号可从归档索引恢复。

`evaluation-feedback` 是核心套件中的评测反馈回归。程序仓可用 `packages/tooling/hep-deploy/platform-support/test.sh test-feedback` 直接运行当前工作区的反馈取证、管理复核和用例写入测试。浏览器扩展使用同一生产构建入口在内存中生成，随后验证原生评分和回传重试。阶段 06「业务试用与评测体系完善」还需在隔离平台从启用反馈模式的开发实例提交真实反馈，经确认后写入并回读 `evaluation.md`，对新增或修改的开发评测用例补跑原版本基线评测。

`packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 包含数据库导航、端点权限和 SQL 解析回归。使用本机已有 PostgreSQL 17 测试镜像时，同套件还在隔离容器验证目录授权、分页、查询限额、变更事务及断连恢复。

在程序仓可用 `./packages/tooling/hep-deploy/platform-support/hep test resilience --scenario module-start --scenario async-reject --scenario evidence-disk --json` 验证管理模块启动、异步失败隔离和证据盘写满。三个场景直接读取当前源码。证据盘场景在私有挂载命名空间使用 64 KiB tmpfs。韧性入口按所选场景准备制品。加 `--level quick` 执行快速诊断，首次失败即停止。定向回归和选定场景都不能用于签发。正式回执使用干净检出、不筛选场景，指定 `--runtime-image <Image ID> --report <文件>`，八项断言、进程退出与夹具清理须在同次运行中全部通过。自动恢复验证平台进程、HTTP 就绪和原有 DSH 实例的连续性，耗时随回执记录。

`packages/tooling/hep-deploy/platform-support/test.sh test-composition-runtime` 使用固定回执验收编排运行，包含 Node 驱动的 LFX Worker 环回协议和数据仓资产发现原生图用例。`packages/tooling/hep-deploy/platform-support/test.sh test-lfx-native` 由 Node 执行 H03 的 Graph、Component、并发和取消回归，通过已准备的锁定解释器调用官方 LFX 引擎。回调走本机 stdio 夹具，各案使用独立运行上下文。

当前设计与操作说明见[平台设计入口](platform-design/README.md)，历史验收过程见[文档归档](ARCHIVE.md)。
