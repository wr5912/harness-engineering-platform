# 平台验收入口

五仓端到端验收在专用隔离环境中运行 `tools/hep-lab workspace test journeys`。从固定批次开始，按各阶段的起点、活动、完成条件和交接要求核对实际回执。[五仓 01–12 核心用户旅程与运行方法](https://github.com/wr5912/hep-lab/blob/main/tools/test/README.md)

五仓正式发布通过控制仓 `tools/hep-lab release` 核对同一候选包的 12 条必验旅程及逐项证据，通过后生成正式发布回执。

平台套件回归在五仓工作区运行。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace test core --report .hep/evidence/core.json
```

单项修订可执行 `tools/hep-lab workspace test <套件> --report <路径>`。套件及环境参数见 `tools/hep-lab workspace test --help`。

运行生成 JSON、HTML 和简要 Markdown。Markdown 摘要包含套件结果、时间和原始回执摘要，JSON 记录来源版本并区分通过、失败、受阻与证据不足。各阶段按完成条件核对安装和恢复回执、实际装载版本、业务 Run 与原生运行证据。套件结果只证明其实际执行范围。历史项目编号可从归档索引恢复。

`evaluation-feedback` 是核心套件中的评测反馈回归。程序仓可用 `platform/test.sh test-feedback` 运行原生反馈、人工复核和用例写入测试。阶段 06「业务试用与评测体系完善」还需在隔离平台从启用反馈模式的开发实例提交真实反馈，经业务人员确认后写入并回读 `evaluation.md`，对新增或修改的开发评测用例补跑原版本基线评测。

`platform/test.sh test-plugin` 包含数据库导航、端点权限和 SQL 解析回归。使用本机已有 PostgreSQL 17 测试镜像时，同套件还在隔离容器验证目录授权、分页、查询限额、变更事务及断连恢复。

`platform/test.sh test-business-access` 在指定本机已有的 `HEP_TEST_POSTGRES_IMAGE` 时，用原生定时工具、回环网关和隔离数据库验证一次性及固定间隔任务的创建与登记。同一请求编号须关联会话同步、归属保存和归属确认；预检失败不得写入任务。固定间隔入口仅在业务来源声明后装载；传 3 分钟时，首发应为受理后 180 秒，不能接收绝对时间或时区。默认不等待投递；显式设置 `HEP_TEST_SCHEDULE_DELIVERY=1` 时，用固定文本观察两次真实到期投递，不访问模型或业务服务。测试任务在隔离环境中清理。日志解读见[自动化任务归属排查](troubleshooting.md#schedule-ownership)。

当前设计与操作说明见[平台设计入口](platform-design/README.md)，历史验收过程见[文档归档](ARCHIVE.md)。
