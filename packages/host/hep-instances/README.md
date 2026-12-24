# hep-instances

实例与运行装载（H07）。DSH 管理 Profile 按公开包名装载[注册入口](src/index.ts)。管理请求通过本包的[管理出口](src/management.ts)执行权限检查、预览确认和回执读写，与 `hep instance` 复用原生启动事务。持久化层使用本包的[操作合同](contracts/actions.ts)。

`./registration-identity` 核验工作区与业务来源的归属，并从已确认的登记读取实际容器名称。宿主插件、部署与验收命令共享同一冷入口。

管理请求、实例观测和子进程通过 H01 公开的 `./workspace` 和 `./paths` 解析程序根、工作区身份及实例路径。

当前原生链接计划直接使用各领域包声明的公开入口。磁盘旧插件的根入口及管理入口仍从历史聚合出口读取合同，随制品换代复验。

`./business-instance` 从当前登记或网关路由投影解析已绑定的业务实例。H04、H10 和托管维护命令经此核对工作区、来源、运行代次与 Web 基址。

`./instance-access` 供管理请求、业务网关与跨框架命令读取外接登记、权限和实际调用边界。H14 持有登记事务，H07 按当前实例执行访问决定。

`./model-projection` 使用原生模型目录、设置与凭据解析服务生成启动策略。评测、托管、交付和 SDK 从同一入口获取策略。候选依赖声明由 H02 校验，镜像依赖探针由 H05 执行。

`./model-settings` 装配模型目录和默认模型管理路由。管理 Web 和所需 DSH 模型服务就绪时注册，任一服务卸载后撤下路由。业务默认模型保存与托管启动共用 H01 文件锁和修订校验。

托管业务的启动提示和部署在线核验使用部署工具的 [业务就绪诊断](../../tooling/hep-deploy/business-readiness.mts)，按当前登记读取容器状态，再复用业务网关入口检查。模型投影回归调用托管 Runtime 的实际策略读取函数。

托管 Web、SDK 和评测经 [模型 Hook](../../runtime/hep-business-runtime/adapter/managed-model-runtime.mts) 在原生流派发前检查模型策略。评测按 H06 的用量合同写可证实的原生回执，冻结 Hook 源码及实际挂载字节。

`./route-projection` 提供与工作区、程序主机绑定的路由快照读取。H14 从 PostgreSQL 登记发布或失效快照时使用 `./route-projection-write`，由原实例域事务约束并发。输出采用原有 schema 1 和原子替换，保留路由所需字段。

`instances/sources` 按请求读取当前工作区的 [Cordis 变体来源目录](contracts/variant-sources.ts)。未装载匹配目录时，仍可列出普通业务来源。

受控 SDK 登记从冻结 Harness 的 [配置组合](../hep-mcp/contracts/harness-connections.ts) 读取显式 `nativeBusiness` 分组。预览绑定来源、机器主体、提供方和当前通过校验的原生只读组。提交重新核对同一选择。运行时从实例登记读取发布组和机器身份，使用当前 SDK 操作代次。

从程序仓运行 `node packages/tooling/hep-deploy/dsh/typecheck.mts --package H07` 检查插件与公开 TypeScript 合同。`packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
