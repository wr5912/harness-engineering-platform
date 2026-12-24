# hep-instances

H07 负责实例登记、启动与路由投影。[管理请求](src/management.ts)和 `hep instance` 共用启动事务。[公开合同](package.json)用于宿主、部署与网关。

- 先核对工作区、业务来源、实例与运行代次。按登记查容器，再用[就绪诊断](../../tooling/hep-deploy/business-readiness.mts)核对实际网关入口。区分登记、容器运行与用户可用。
- 模型设置与启动共用修订校验和策略锁。H02 校验依赖声明，H05 核对镜像。缺少[变体来源](contracts/variant-sources.ts)时仍可列出普通业务来源。
- H14 在实例事务中失效或重建路由投影。受控 SDK 只采用冻结 Harness 显式选择的 [nativeBusiness 分组](../hep-mcp/contracts/harness-connections.ts)。提交复核预览的来源、机器主体、提供方与只读组，执行再核对登记和操作代次。

从程序仓运行 `node packages/tooling/hep-deploy/dsh/typecheck.mts --package H07` 检查插件与公开 TypeScript 合同。`packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
