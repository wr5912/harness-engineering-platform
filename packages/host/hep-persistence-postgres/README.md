# hep-persistence-postgres

H14 管理工作区的 PostgreSQL 连接和持久化事务。各域通过[包声明](package.json)选择同一程序根的公开入口。冷命令结束释放连接，宿主随工作区和服务生命周期轮换连接池。

- **切换**。以[切换证据](contracts/cutover-evidence.ts)核对工作区、备份和域顺序。在锁内复核来源，导入、激活后再对账。[实例事务](contracts/instance-mutations.ts)在提交前失效路由，提交后重建。
- **登记**。[MCP 登记](contracts/mcp-registry.ts)核对工作区锁、凭据和修订。装载期间工作区、程序根或连接改变时停止写入。提交结果未知时先回读。
- **证据**。[封存](contracts/evaluation-sealing.ts)核对 Run 归属和暂存原件，读取时验证路径、长度和摘要。清理前写入[候选回执](contracts/gc-receipt.ts)并核对已激活域的 [Run 引用](contracts/evaluation-references.ts)。

回归覆盖[跨包生命周期](../../../tests/platform/hep-persistence-postgres/platform-persistence-postgres.test.mjs)、[领域存储](../../../tests/platform/hep-persistence-postgres/store.test.mjs)、[部署与回收](../../tooling/hep-deploy/test/postgres/core.test.mjs)和[迁移追加规则](../../../scripts/check/migration-rule.test.mts)。
