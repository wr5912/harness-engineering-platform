# ADR-0001 数据归属与 PostgreSQL

状态：已决策，按域迁移。每个域在完成对账、导入和验证后切换唯一写入方。

| 数据 | 所有者 | 保存方式 |
| --- | --- | --- |
| 智能体目录、Harness、业务设计、需求、评测标准和版本化依赖声明 | business-agents | Git 文件 |
| 七仓交付提交 | hep-lab | 工作区来源锁 |
| 独立发布的插件源码 | dsh-platform-plugins、dsh-business-plugins 分域维护 | Git 文件，消费方锁定版本与摘要 |
| MCP 分组、组合定义及当前制品、站点与部署定义 | 数据仓 | Git 文件 |
| 实例、端口、业务控制、Run、评测、MCP 服务登记与凭据、探针和审计 | [存储服务](../../packages/host/hep-persistence-postgres/README.md) | PostgreSQL |
| Session、HOME、附件及原生设置 | DSH | 原生文件或卷 |
| 轨迹、截图、规范快照和报告 | 生成制品的领域服务 | 文件系统，数据库存摘要、大小与保留类 |
| 网关路由与目录投影 | 生成该投影的模块 | 可重建的只读 `cache` |
| 平台启动参数、实例覆盖与模型密钥 | 部署者和相应配置所有者 | env 文件和 secrets 文件 |

持久数据由属主在领域合同记录用途、写入入口、失效条件和保留期限。随版本冻结的期望状态、实际装载及历史证据分别回读。现场迁移和永久清理按[七仓退役治理](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md#架构演进与退役治理)核对依赖、共享对象、权限、确认和恢复点。

## 任务文件与研发文件

管理会话的默认 cwd 为 `manager-workspace/`。任务中间文件与一次性交付件分别落在 `manager-workspace/.tmp/<任务ID>/tmp/` 和同级 `out/`。`packages/tooling/hep-deploy/platform-support/hep data task-files open|inspect|close` 分配目录、回读文件并记录任务状态，`inspect` 返回 `expires_at`。续作用原任务 ID，用户通过 DSH 原生文件入口领取交付件。完成后保留 7 天，其他任务自最后一次打开、收尾或文件修改中的最近时刻起保留 30 天。编排任务存档由原 DSH Session 保存，暂存回收后可在同一任务恢复已保存的源码与测试。

管理工作区的业务仓库和 `.tmp/` 文件对获授权的开发者共享。终端和助手使用各自已登记的暂存位置写入临时文件。原生会话与附件按会话归属授权，数据仓运行状态与凭据由宿主维护。浏览器文件预览、终端和助手工具按同一工作区范围访问文件。

`packages/tooling/hep-deploy/platform-support/hep data task-files prune` 只读列出到期目录，`prune --apply` 在在线平台空闲且目录锁、进程占用与挂载核对通过后删除。受管平台在启动后及每小时复用该入口。任务身份、路径与活动记录遵循 H01 管理任务文件合同，部署工具使用同一合同核对现场保留内容。见[管理任务文件合同](../../packages/host/hep-context/contracts/manager-task-files.ts)。

正式业务说明随其对象归入业务仓 `agents/<id>/docs/`，现有验收和 Harness 保持其各自装载合同。可复用管理方法归管理 HOME，数据定义和共享资料归数据仓，通用研发内容归程序仓，七仓来源、公共研发规则和发布编排归控制仓。允许有实际消费者的研发草稿、测试夹具及资产随分支迭代。生成物按真实生产者和可重建性判断，提交检查使用 C-SSOT-06。

管理任务区是现场可清理文件，缺失时按需创建。清空会使相关历史下载链接和部分续作素材失效。候选包和新灾备归档排除管理工作区根下的 `.tmp/` 和旧 `.local/tasks/`。数据仓的现场状态、DSH 原生 HOME 和会话、PostgreSQL 及正式交付沿用各自的备份合同。全量受管更新直接切换，两处任务文件随原安装留在回滚目录。旧目录先用 `hep-lab workspace doctor` 盘点，目标环境验收通过后按授权清理。

## 迁移和恢复

按部署清单逐项核对实例与端口、业务控制、评测、MCP 和审计的权威存储。每域先备份并对账，导入通过后冻结旧写入源，下一发布窗口清理旧文件。PG 默认随包运行，也可通过 `HEP_DATABASE_URL` 接入外部库。业务容器无需直连 PG。数据库不可用时，平台外壳与只读网关路由继续服务，依赖数据库的写入明确返回不可用。

PG 通过 `pg_dump` 备份，制品清单和 DSH 卷按各自所有者备份。审计默认保留 180 天，MCP 探针默认 30 天，LKG 按合同保留。Run 可固定保留或导出报告。

MCP 切换至 PostgreSQL 后，恢复数据库或显式刷新投影会从 PostgreSQL 重建私有登记投影，再结合 Git 中的分组定义重建业务运行目录。业务启动读取该目录，目录内容由平台生成。

PostgreSQL 的工作区归档保存 `hep` schema 及其权限记录。跨集群恢复前，按目标环境的权限配置准备归档所引用的角色。整套 schema 回退在单事务执行。缺少被归档引用的对象或角色时，工具输出 `SQLSTATE 42704`，并保留原 schema。
