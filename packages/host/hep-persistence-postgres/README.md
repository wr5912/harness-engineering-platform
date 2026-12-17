# hep-persistence-postgres

管理工作区 PostgreSQL 服务的注册和连接池释放。沿用原生 DSH Loader ID `hep-persistence-postgres` 和已公开的 Cordis 服务。包内测试由平台 `test-plugin` 套件发现。

`platformPersistence.saveMcpRegistry` 从使用方加载当前程序根的 MCP 登记写入函数。加载期间若工作区、程序根或 PostgreSQL 连接变化，写入停止。[MCP 合同存储](contracts/mcp-contract-store.ts)由管理服务与停机 CLI 共用，由调用方提供目录比较和摘要函数。[MCP 合同类型与冲突异常](contracts/mcp-contracts.ts)可独立装载。

[`./mcp-registry`](contracts/mcp-registry.ts)负责工作区登记锁、凭据存取、修订版本比较及未知提交结果。[历史导入和激活](contracts/mcp-registry-migration.ts)复用登记事务，凭据编解码、投影和旧配置读取由各自调用方提供。

[实例登记](contracts/instance-registration.ts)按选定程序根选择 PostgreSQL 或文件登记。当前 PostgreSQL 读写分别按 H14 `./instance-database` 与 H07 `./postgres-registry` 声明装载根内文件。清单无效、入口缺失或链接越界时停止。历史程序装载该版本根内的原登记入口。[实例操作回执](contracts/instance-operations.ts)使用同一 PostgreSQL 权威检查并按尝试 ID 结算。

[`./postgres-credentials`](contracts/postgres-credentials.ts)读取并校验凭据文件，供数据库工作台和存储入口共用。[`./postgres-store`](contracts/postgres-store.ts)提供连接配置、连接池和迁移入口。冷命令使用 `withReadStore` 在操作结束后释放连接，管理宿主按工作区生命周期复用连接池。[迁移 SQL](resources/migrations/)随包保留原文件名与字节，`C-DATA-03` 校验已提交的迁移只能追加。[`./audit`](contracts/audit.ts)提供审计写入、查询和旧记录导入。当前调用按程序根读取公开审计入口，固定历史介质按自身目录读取原有实现。

管理宿主直接使用本包的[实例查询与归属核验](contracts/instance-database.ts)、[评测配置](contracts/evaluation-registration.ts)、[近期 Run 查询](contracts/evaluation-runs.ts)、[反馈存储](contracts/feedback-store.ts)和[训练回执](contracts/training-requests.ts)。反馈记录类型供 H15 使用，H15 负责原生接收和用例处理。

包内生命周期测试从当前源码装载。跨包测试按程序清单将源码交给原生 Cordis Loader，在私有程序根验证真实 PostgreSQL 的连接轮换、卸载、已受理查询和训练回执。 [跨包测试](../../../tests/platform/hep-persistence-postgres/platform-persistence-postgres.test.mjs)

存储套件从程序仓测试目录运行实例事务、历史回退及领域对账，启停和资源回收用例随部署工具包维护。SQL 迁移原字节及追加规则由工程门禁测试验证。 [领域存储](../../../tests/platform/hep-persistence-postgres/store.test.mjs) · [PostgreSQL 部署运维](../../tooling/hep-deploy/test/postgres/core.test.mjs) · [迁移门禁](../../../scripts/check/migration-rule.test.mts)

[实例登记来源](contracts/instance-import-source.ts)在无数据库时也能校验历史文件并生成预览摘要。[实例写入](contracts/instance-mutations.ts)持有工作区路由锁与保存、停启、删除事务。管理入口提供 H07 和 H04 的投影操作，按事务提交前失效、提交后重建的顺序调用。[评测归档读取](contracts/evaluation-artifacts.ts)统一校验归属、路径、长度和 SHA-256，H06 按选定程序根读取当前或历史安装的入口。

[切换证据](contracts/cutover-evidence.ts)核对工作区、备份记录和域激活顺序。[实例切换](contracts/instance-cutover.ts)在数据库锁内重新核对旧登记，导入、激活和对账共用校验。激活提交后由调用方提供路由投影。[评测封存](contracts/evaluation-sealing.ts)核对 Run 归属和暂存原件，归档与历史导入共用写入及证据复核，评测入口提供原有 Run 读取器。

[本地应用角色](contracts/local-application-role.ts)负责创建和授权数据库角色，首次启库调用 `hasRegisteredWorkspaces` 检查目标数据库。[GC 回执](contracts/gc-receipt.ts)在清理回调执行前登记候选项，由 [Run 引用查询](contracts/evaluation-references.ts)提供已激活评测域的保护引用。清理策略和本地文件回执由 CLI 持有。
