# ADR-0009 采用 DSH 的插件 workspace 包结构

> 状态 **源码装配已实施**，现场升级与正式发布按项目验收合同核对。平台运行时以 `source.lock.json` 锁定的提交为准。`bb6cdc38265d` 对应标签 `dsh-v0.3.0-rc.1`。[DSH 来源锁](../../packages/runtime/hep-business-runtime/adapter/source.lock.json)

## 节点与包

锁定 DSH 的 `pnpm-workspace.yaml` 使用 `packages/*/*` 发现包。例如 `packages/mcp/mcp-client`、`packages/mcp/mcp-manager` 和 `packages/mcp/mcp-resources` 分别声明包名、构建产物、公开导出与依赖。产品入口 “apps” 根据角色组装插件。HEP 采用相同的分组、分包与装配方式，通过 DSH 的公开 API 注册服务、工具、浏览器入口和生命周期。

| v4.3 节点 | workspace 位置 | 装配范围 |
| --- | --- | --- |
| H01–H17 | `packages/host/<节点名>` | 管理宿主插件 |
| H18–H20 | `packages/provider/<节点名>` | 身份、风险评估、防护策略。每个插件按登记同时承载 local 与 HTTP |
| C01–C02 | `packages/client/<节点名>` | 管理侧和业务侧浏览器能力 |
| R01–R03 | `packages/runtime/<节点名>` | 业务 Runtime 与适用的 SDK 路径 |

每个正式节点使用 `@harness-engineering-platform/<节点名>` 作为私有 ESM 包名，目录中维护 `package.json`、`tsconfig.json`、`README.md`、`src/index.ts` 和可运行的 `tests/`。根出口指向 `lib/index.js`。C01 与 C02 同时使用 `./client` 和 `dsh.client.platform: web` 声明各自的浏览器入口。各节点保留现有 Loader ID、服务 Token、作用域和配置语义。H24 由 H03 持有，作为内部组合 Runtime 候选。节点、公开出口、源码和产物映射由 H01 的 `./plugin-catalog-data` 出口声明。读取方在选定程序根中核对该声明，历史冻结程序读取本根内的目录。[机器目录](../../packages/host/hep-context/resources/plugin-catalog.json)

## 依赖与部署边界

- 包内文件使用相对路径。跨包依赖由使用方写入清单并使用所有者的明确公开出口。需要在工作区链接建立前装载的 Runtime 合同可以按文件读取已声明依赖的公开 `contracts/` 源码。`C-DOC-04` 核对文件与清单中声明的出口。浏览器插件之间通过原生服务或 slot 对接。
- 正式节点的生产清单不得声明 `harness-platform` 聚合包。`C-DOC-04` 检查常规、peer 和可选依赖，项目级回归核对实际链接计划。已编译的旧消费者沿原制品与兼容出口运行，随同批制品换代复核。
- C01 维护自己的浏览器构建选项，通过 DSH ModuleLoader 注册工厂。客户端专用、管理和完整装配共用此入口。构建拒绝聚合包名及聚合源码、制品路径。程序仓的源码装配测试在内存中核对 Loader 交接和拒绝行为。 [客户端说明](../../packages/client/hep-platform-client/README.md)
- 产品命令由 [apps/cli](../../apps/cli/README.md) 持有，依赖插件时使用包公开出口。`packages/tooling/hep-deploy/platform-support/hep` 承接已发布脚本的兼容路径，将原参数转发到同一程序。工程工具使用 TypeScript 并声明运行入口，项目级测试负责跨包及制品装配。`C-DOC-04` 核对目录和入口，五仓 `C-TS-01` 核对新增工具的文件和解释器声明，阻断已切换工具恢复旧入口。程序仓在提交、日常和构建源码三个执行点核对受管 Python 文件及解释器入口。LFX 原生引擎、AgentScope 被测资产和 KEV 固定上游原件逐文件登记。
- 共享测试夹具、组合和报告 Loader 归 `tests/support/`。平台套件、合同门禁、控制仓和数据仓从程序根读取同一实现。`C-DOC-04` 拦截恢复旧测试目录和套件指向。
- 领域迁移同时交接实际实现、调用者和行为测试。节点的 `ownership` 记录已退出的旧源码、出口与制品，现有私有引用按来源和规范化目标精确登记到 `legacyPrivateImports`。调用者迁移成功后立即删除对应旧引用的登记。`C-DOC-04` 同时检查聚合层的反向引用，构建和更新依据同一节点记录拒绝旧制品重入。
- 插件独立运行的 Node 子进程使用目录中的 `privateNodeEntries`。构建、Profile、打包和更新都检查同一组制品，Node 子进程入口保持包内私有。
- 管理插件与停机命令共用的部署能力由普通工作区工具包维护，通过清单中的公开出口复用。`C-DOC-04` 核对工作区登记与出口对应源码，工具包无需管理 Profile 即可由命令调用。
- H01 的 `./plugin-catalog` 提供插件和工具包目录的只读合同。准备、管理启动、构建和更新需要写入依赖链接时，统一调用 `hep-deploy` 的 `./native-package-links`。构建和 MCP 实现摘要纳入建链源码，`C-DOC-04` 校验出口、调用路径和旧入口退役。
- 宿主插件需要公开业务函数时，在节点包清单声明 `./lib/<name>.js` 子出口，源码由节点 `src/<name>.ts` 所有。构建前需要的校验和只读解析合同声明为同名 `./contracts/<name>.ts`，源码进入类型解析、实现摘要和更新快照。H01 持有工作区、管理 HOME、启动绑定和环境配置合同。平台 CLI、部署与 H14 冷登记共用 H01 的环境读取，配置编辑共用 `./config-lock`。H02 的 `./business-asset-contract` 校验业务仓唯一 schema，`./source` 解析业务和固定版本来源，`./assets` 负责资产管理、编辑事务和文档整理。H05 的 `./asset-build`、`./asset-compiler` 和 `./asset-dependencies` 随评测冷审读和管理构建交付，工程操作存储由 H14 提供。
- 正式节点公开的冷合同须列入所属 TypeScript 工程的根文件。`C-DOC-04` 使用 TypeScript 自身的项目解析器核对 `files`、`include` 和 `exclude` 的实际结果。各包通过 `node packages/tooling/hep-deploy/dsh/typecheck.mts --package <节点编号>` 执行独立类型检查。
- 沿用 DSH 对编译选项和检查范围的划分。根目录 `tsconfig.base.json` 只声明编译选项，`tsconfig.types.json` 声明共享类型文件，正式节点在本包 `tsconfig.json` 声明自己的检查范围。平台全量类型、隔离和公开 API 检查使用 `tsconfig.platform.json`。指定历史程序根的 API 检查读取该版本自己的配置。`C-DOC-04` 拦截恢复旧聚合类型配置和旧共享声明路径。
- 当前源码从 H01 的 `./workspace`、`./paths`、`./dsh-runtime` 和 `./repository-remotes` 读取各自合同，评测登记由 H14 提供。`./host-context`、`./asset-foundation`、`./evaluation-foundation`、`./managed-rpc`、`./agent-management`、`./business-control-services`、`./mcp-workspace` 和 `./runtime-mcp-client` 保留给已编译的旧消费者。`C-DOC-04` 阻断当前源码经包名、源文件或制品相对路径恢复对这些聚合的依赖。替换消费者制品并核对静态引用归零后，删除兼容出口。
- [后台任务合同](../../packages/host/hep-context/contracts/background.ts)由 H01 以 `./background` 声明，原生编排、异步隔离规则和运行角色依赖校验使用该入口。[业务身份合同](../../packages/host/hep-assets/contracts/business-identity.ts)由 H02 以 `./business-identity` 声明，部署工具、评测工作区与 MCP 的当前实现摘要读取该合同。旧源码转发纳入 `C-DOC-04` 退役清单，现盘旧 H03 的实现身份来自编译期固定摘要。
- 托管 Runtime 和 SDK 任务从 H04 的[业务控制合同](../../packages/host/hep-business-control/contracts/contract.ts)读取实例角色、传输头和协议版本。当前组合实现摘要登记同一合同，目录门禁拦截旧业务控制合同转发及其生产引用。
- H01 的 `./rpc-result` 统一通用错误回执，`./mcp-group-reference` 统一固定分组引用，`./platform-web` 声明管理路由的服务合同。H02 的 `./candidate-files`、`./harness-runtime` 和 `./asset-rpc` 持有候选快照、固定 Harness 来源以及资产 RPC 校验和错误。H04 的 `./managed-rpc` 统一管理身份限制、事件通知和卸载取消。H06 的 `./mcp-fixture` 由评测服务和 Runtime 共用，后者负责将映射投影到被测实例。评测冻结记录实际源码。
- H12 提供 Web RPC 分派。H02、H05、H06 和 H16 各自在 Cordis 服务就绪后注册管理处理器，继续使用现有 `agents/` 入口。H02 通过 Cordis 读取 H03 的 MCP 管理视图、H06 的评测视图及 H16 的变体视图。可选服务卸载时撤销相应注册。H11 持有评测用例的管理工具输入 schema。
- H07 的 `./model-projection` 通过原生 DSH 服务将同一启动模型策略交给评测、托管实例、交付和 SDK。`./model-settings` 在所需原生模型服务及管理 Web 就绪时注册模型路由，保存和托管启动共用 H01 配置锁。H02 提供候选依赖声明与冻结摘要，H05 根据运行镜像完成依赖验证。H07 的 `./instance-access` 供管理接口、业务网关和跨框架维护读取，访问数据由 H14 持久化。
- `node packages/tooling/hep-deploy/dsh/typecheck.mts --package R01` 使用机器目录和同一公开入口映射检查指定插件。业务构建别名须与声明的源码一致。
- H01 使用 `node packages/tooling/hep-deploy/dsh/typecheck.mts --package H01` 同时检查插件源码和声明的冷合同。管理 HOME 的现行调用直接读取 [公开合同](../../packages/host/hep-context/contracts/manager-home.ts)。远端搬迁以同一实现解析目标 HOME，远程增量更新由发送端解析来源 HOME。
- H06 的 `./evaluation` 负责评测用例和任务，`./runs` 负责 Run 查询及证据读取，`./contract` 负责浏览器和宿主共用的用例合同，`./frozen-input` 在 Node.js 进程选择用例并计算冻结摘要，`./comparison` 负责比较和报告。H02 的保存校验与客户端共用 H06 的 `./contract`。H06 的来源解析与写入分别调用 H02 的 `./source` 和公开事务。逐例执行及评审从 `inputs.lock.json` 取得同一批输入，Runtime 适配器持有挂载与进程生命周期。
- H03 的 `./contract-catalog` 持有 MCP 目录兼容判断和摘要。管理宿主与停机命令 `hep mcp probe` 在调用 H14 的存储入口时传入同一套策略。H14 持有工作区、事务、目录制品读取与持久登记，等待登记写入器期间如工作区或连接变化则拒绝该次写入。既有 H14 制品使用的旧存储路径转发到同一实现。
- H03 的 `./mcp-configuration-scope` 供管理宿主、网关、业务 Runtime 和维护命令读取同一工作区的配置。`./native-client-loader` 使用 H01 的原生 DSH 解析从同一依赖闭包装载客户端。定向更新把两项公开源码纳入快照，旧 JS 的兼容出口按该制品实际导入核对。业务制品依赖门禁核对两个现代路径及原生加载范围。
- 管理制品的九个兼容出口由聚合包清单的 `compatibilitySources` 声明。构建从各所属包的公开实现生成具名转发，连同实际产生的共享制品一起登记摘要。原聚合转发源码已退役。已安装的旧消费者继续使用本批旧 JS，成组替换并核对引用后退役。现行候选和业务 Runtime 使用所属包的公开入口。
- H14 持有 PostgreSQL 查询、事务和连接生命周期。`packages/tooling/hep-deploy/platform-support/store/` 与部署工具的生产入口使用 H14 面向领域的公开操作。旧具名转发和传入 H14 的依赖接线随现役消费者保留。C-DOC-04 核对上述维护入口直接调用原始存储 API 的情况。
- H07 的实例来源入口按请求读取同一工作区的算力变体目录。H16 在原生 Loader 中提供目录，继续读取固定 Harness 和 Git 声明，卸载后撤下服务。冷部署消费 H16 的 `./declarations` 核对固定来源。H12 直接消费 H07 的只读投影路径，原 H10 路径兼容仍在用的上一代 H12 制品。
- Node 插件使用 DSH 的 `apply` 和公开插件装配，功能足够独立后由所属包持有。浏览器使用 DSH 的客户端清单，业务侧的 Node、浏览器和 SDK 装载分别遵循实际目标 Profile。
- 管理宿主、托管业务运行、独立包与 SDK 按各自声明装配插件制品。标准镜像指纹覆盖锁定的 DSH、镜像依赖和实际复制的运行制品。SDK 专用运行器、模块链接、Preset 和 Profile 配置从工作区或独立包只读挂载，独立包用清单单独锁定挂载目录。现行镜像、挂载、MCP 发布工具集和业务隔离规则见 [ADR-0003](0003-images-mcp.md) 与[公开 API 边界](0005-dsh-public-api.md)。
- H03 或直接参与组合执行的源码移位会影响现行 MCP 源码摘要。迁移时核对新摘要、重建制品和有效版本的发布证据，原历史版本和回执按其原始摘要保留。 [源码摘要输入](../../packages/host/hep-mcp/contracts/implementation-files.ts)
- 独立启动通过 H03 的 [独立连接合同](../../packages/host/hep-mcp/contracts/standalone-connections.ts) 补齐发布分组并迁移历史配置。独立角色内联该合同。交付工具持有模型 Profile 的选取和覆盖，复用 H03 的原生 Profile 读取和字面表达式解析。旧混合源码由机器目录登记退役。
- 数据仓扩展按同一程序根解析 H03 的 [工作流导入合同](../../packages/host/hep-mcp/contracts/workflow-imports.ts)与 H01 的 [源码树摘要合同](../../packages/host/hep-context/contracts/source-tree-digest.ts)。草稿加载也使用 H03 的导入合同。新源码指纹记录实际解析的路径，冻结扩展继续按已登记的制品读取。
- H01 的 [模型凭据合同](../../packages/host/hep-context/contracts/model-credential.ts) 供平台启动、托管实例、独立交付、评测与 SDK 使用。托管和独立启动都移除继承的、由平台标记的注入值，并保留调用方显式声明的原生凭据。冷入口从公开合同源码装载，新评测冻结相应路径和摘要。
- H01 的[程序 IO 合同](../../packages/host/hep-context/contracts/program-io.ts)核验 H06 评测、H07/H14 实例登记及 H03 MCP 登记写入的所选程序根。现行根按公开声明装载根内文件，漏声明、缺件或路径越界时停止。冻结历史根使用本版本入口。新 Run 冻结实际服务根的两个 CLI 入口与相关声明。目录门禁阻断恢复已退役的转发和直接导入仍供旧制品使用的转发。
- H01 的 [严格 JSON 合同](../../packages/host/hep-context/contracts/strict-json.ts) 供 Runtime、业务模型配置、部署与研究共用。[业务默认模型合同](../../packages/host/hep-context/contracts/business-default.ts) 维护修订检查、实例覆盖和启动共用锁。当前评测摘要记录两个归包路径，历史 Run 继续读取冻结时的原路径和字节摘要。
- H08 的交付和托管 Runtime 通过 [部署环境合同](../../packages/tooling/hep-deploy/deployment-environment.mts) 读取所选数据根的运行变量或构建变量。部署工具声明 `js-yaml`，冷入口直接使用程序离线依赖目录中的锁定版本。已有 `release-config` 具名导出转发至同一合同。当前评测记录新文件路径和字节摘要。
- 管理启动和部署核对共用 [管理 Profile 校验](../../packages/tooling/hep-deploy/manager-skill-profile.mts)。校验在启动原生 DSH 前拒绝覆盖 Skill 发现根的配置，YAML 表达式作为数据读取。程序更新记录真实启动调用方及该合同作为摘要输入。
- 管理 Profile、托管 HOME 和配置迁移共用 H01 的 [Profile 文件合同](../../packages/host/hep-context/contracts/profile-files.ts)和[原子发布合同](../../packages/host/hep-context/contracts/migration-file.ts)。文件锁使用原生 `package.json.lock`，发布阶段复核调用方读取的文件身份。[部署 Profile 装配](../../packages/tooling/hep-deploy/profile/rendered-profile.mts)使用本程序根锁定的 YAML 依赖。MCP 实现与评测输入记录当前合同源码，目录门禁阻断已退役地址。
- [平台 Profile 准备](../../packages/tooling/hep-deploy/profile/prepare.mts)和[已应用配置的发布](../../packages/tooling/hep-deploy/profile/applied-platform-prepare.mts)由部署工具声明。管理启动和更新调用该包的 Profile 实现，装配模板从 `packages/tooling/hep-deploy/platform-support/profile/` 读取。目录门禁核对源码归属、启动分派和更新摘要输入。
- `hep platform` 和 `dsh-platform` 共用[产品入口](../../apps/cli/platform.mts)，启停、状态、就绪与进程恢复由[部署生命周期](../../packages/tooling/hep-deploy/platform-lifecycle.mts)提供。远端增量和数据根迁移按目标程序的声明读取生命周期实体文件，历史安装从本根读取自己的实现。
- 构建工具位于 `hep-deploy/build/`。控制仓和程序仓的环境入口使用[只读 pnpm 发现](../../packages/tooling/hep-deploy/build/build-env.mts)，生命周期与 Profile 准备调用[源码构建入口](../../packages/tooling/hep-deploy/build/source-build.mts)，工程检查与部署工具复用 [pnpm 锁比对](../../packages/tooling/hep-deploy/build/pnpm-lock.mts)。目录门禁核对包出口与实际调用方。
- [平台制品构建](../../packages/tooling/hep-deploy/build/platform-bundles.mts)通过 `hep-deploy` 的 `./platform-bundles` 声明。平台依赖项目的 pnpm 命令、评测准备、本机更新和冻结程序的增量构建均使用该入口。显式输出目录相对于调用目录解析，编译和默认产物位置由所选程序的 `packages/tooling/hep-deploy/platform-support/plugin/` 确定。增量更新读取所选程序根的部署声明，历史快照可使用其本代入口。
- [Runtime 构建工具](../../packages/tooling/hep-deploy/build/runtime-bundles.mts)供平台构建、标准镜像构建和独立 SDK 制品准备调用。`C-DEP-01` 在内存中按同一编译选项生成依赖图，并使用[业务构建边界](../../packages/tooling/hep-deploy/build/business-boundary.mts)检查角色闭包。编译器继续从 `packages/tooling/hep-deploy/platform-support/plugin` 当前锁定的开发依赖解析，部署工具和业务 Runtime 复用同一锁。
- [业务包构建](../../packages/tooling/hep-deploy/build/business-packages.mts)从 H01 的目录和各包清单读取 R01、R02、R03 和 C02 的源码。构建和实例固定制品共用 [v1 运行布局](../../packages/runtime/hep-business-runtime/adapter/runtime-package-layout.mts)。R03 的 `lib/evidence.js` 作为私有 Node 制品登记，更新暂存同时核对发布的文件路径和其目录声明。
- H03 的[原生 MCP 制品合同](../../packages/host/hep-mcp/contracts/native-manager-artifact.ts)供部署构建、启动挂载和资产摘要共同读取。装载清单模板随 H03 源码维护，生成制品继续写入 `lib/native-mcp`。既有业务 Runtime 的 `business/mcp-manager.js` 由构建生成，继续使用同批 MCP 管理器。
- [工作区扩展定位](../../packages/tooling/hep-deploy/extensions/entries.mts)由部署包声明。当前扩展在数据仓 `workspace.json` 声明入口，准备、启动、工作区初始化和更新共用解析。历史安装从所选历史根回读原登记，入口和符号链接均受根边界约束。业务报告导出和内容摘要由 H02 的 [公开模块合同](../../packages/host/hep-assets/contracts/business-module.ts)读取，固定组合由 H03 的 [来源锁与回读合同](../../packages/host/hep-mcp/contracts/lfx-frozen-assets.ts)处理。目录门禁拦截退役入口，更新记录当前源码。
- PostgreSQL 镜像架构锁由部署工具包持有。打包读取选定程序快照中的锁。固定历史快照可以使用其原锁路径，同一快照出现两个锁文件时停止。当前源码的锁文件归属由 `C-DOC-04` 核对。 [镜像来源锁](../../packages/tooling/hep-deploy/postgres-image.lock.json)
- 可运行的跨框架样例由 [examples 工作区清单](../../examples/package.json)统一登记依赖。各框架的装配、模拟资源和边界测试位于 [跨框架样例目录](../../examples/cross-framework/)，实例能力通过 H07 的公开合同复用。目录门禁核对清单、依赖和退役路径。
- H07 持有[签名资源连接器](../../packages/host/hep-instances/contracts/resource-connector.ts)，启动参数和监听回执由[应用入口](../../apps/cli/agent-access-connector.mts)负责。平台构建和 OpenCode 样例使用同一入口，程序制品继续命名为 `agent-access-connector.js`。更新摘要和 H03 实现摘要登记当前源码。
- H08 持有[离线知识提供方](../../packages/host/hep-delivery/src/offline-knowledge.ts)。管理 Profile 从 H08 的包出口装载。独立 Runtime 的复制和镜像指纹读取同一个 H08 制品，独立运行名称为 `standalone-knowledge.js`。历史程序根继续使用自己的制品合同。
- [产品 CLI](../../apps/cli/README.md) 管理启动参数、退出码和进程交接，部署工具的 [公开装配合同](../../packages/tooling/hep-deploy/manager-launch.mts) 准备管理运行环境。平台生命周期读取选定程序根下的 CLI 入口。源码门禁阻止旧入口恢复，程序更新记录两个 CLI 文件和装配合同的摘要。
- 平台生命周期和部署在线核验共用 [托管业务就绪诊断](../../packages/tooling/hep-deploy/business-readiness.mts)。部署工具从 H07、H11 和 H14 的公开合同读取入口和登记信息，避免实例插件反向依赖网关。H07 类型检查显式纳入公开合同。`C-DOC-04` 阻止恢复旧诊断及模型策略的测试专用命令。
- [托管模型 Hook](../../packages/runtime/hep-business-runtime/adapter/managed-model-runtime.mts) 在容器适配器注册原生 `llm/stream`，沿用 `harness-model-runtime` 和现有只读挂载。H06 公开用量合同生成完整回执，新 Run 冻结该合同、Hook 源码和实际编译制品。待执行 Run 若遇实现漂移须重新预览，已封存 Run 从原证据读取。`C-DOC-04` 拒绝恢复原聚合源码。
- [角色模型绑定](../../packages/runtime/hep-business-runtime/adapter/model-binding-runtime.mts) 归托管与独立 Runtime 共用的容器适配器，使用 H02 的角色模型声明。容器内沿用 `model-binding-runtime.mjs`。当前 Run 冻结适配源码和 `model-binding-runtime.js`，部署工具将同一源码纳入更新输入。目录门禁阻止旧聚合源文件回流。
- H08 [独立 Bootstrap](../../packages/runtime/hep-business-runtime/adapter/standalone/bootstrap.mts)及其同目录适配器维护独立 HOME、原生 Profile、连接和 SDK 入口。编译结果按原制品名进入标准独立 Runtime。源码更新快照纳入当前目录，`C-DOC-04` 拒绝恢复旧源码，`C-DEP-01` 按独立运行角色核对依赖。
- H03 以[分组成员合同](../../packages/host/hep-mcp/contracts/connections.ts)区分含平台编排来源的发布分组与普通资源分组。HTTP 协议、工具绑定、托管挂载及本地分组使用同一判据。纯编排形状继续供签名逐叶授权判断。平台原生直连的[构建入口](../../packages/host/hep-mcp/src/native-gateway-entry.ts)归 H03，保持现行制品的具名出口。
- H03 的 `./workflow-sequence` 提供固定顺序图。H05 只允许公开的业务工作流 SDK 通过受控编译入口使用该合同，构建回执记录 H03 文件及摘要。旧 SDK 源地址仍由现役 H05 编译器从磁盘读取。替换 H05 后先核验同一 SDK 的新编译回执，再清除 [旧图文件](../../packages/tooling/hep-deploy/platform-support/plugin/src/workflows/graph.ts)。
- H06 的 [模型尝试观测](../../packages/host/hep-evaluation/contracts/model-attempts.ts)与 [工作流本地路由](../../packages/host/hep-evaluation/contracts/workflow-model-route.ts)供用量、模型运行时与工作流 SDK 共用。H05 的受控编译只从 SDK 及指定的合同依赖解析这两个源码入口，普通候选源码不能直接导入内部实现。现役旧编译器仍使用保留的历史路径。
- H03 的 [固定组合客户端](../../packages/host/hep-mcp/contracts/fixed-composition.ts)负责工具登记和固定发布版本核验。工作流 SDK 的登记和执行共用该模块的异步上下文。混合工作流的 [模型角色校验](../../packages/host/hep-engineering/src/workflow-model-roles.ts)归 H05，业务资产依旧通过工作流 SDK 调用。H05 的新回执记录这两份源码，旧 H05 继续使用原文件至制品切换。
- 工作流 SDK 的新源码根位于 [H05](../../packages/host/hep-engineering/src/workflow-runtime.ts)。受控 TypeScript 编译、esbuild 和 `hep dsh check` 从所选程序根解析该文件，业务入口仍为 `@harness-platform/workflow-runtime`。旧 H05 的磁盘读取继续使用逐字节固定的旧根。切换编译器后验证预览、执行和历史回执，再退役旧根。
- H05 的[受控编译](../../packages/host/hep-engineering/src/asset-compiler.ts)与[回执校验](../../packages/host/hep-engineering/src/asset-build.ts)分别使用现行源码闭包和精确的回执路径。冷审读通过原路径、原字节和 SHA-256 复核历史工作流输入，已验证的七份[历史原件](../../packages/host/hep-engineering/resources/historical-workflow-sources.json)由 H05 持有。当前构建状态按所选程序根核对源码、编译器和依赖锁。候选源码的运行、类型导入和 TypeScript 路径引用使用同一编译边界。

## 当前制品与固定历史包

- 25 个正式节点使用独立入口。H21–H23 分别并入 H18–H20。旧能力编号和配置实现标识可继续映射到相应领域。新服务以 `providerPluginId` 选择领域，以 `providerMode` 选择 `local` 或 `http`，两种登记可以并存。共享服务和浏览器支持的兼容出口由聚合包声明，离线知识出口归 H08，插件装载由各独立包负责。旧聚合入口、分模式 Provider 入口、旧的托管 Runtime 单文件和业务 `host`、`control`、`feedback` 目录退出当前源码和制品链路。退役路径使用同一份代码清单。 [退役清单](../../packages/host/hep-context/contracts/plugin-retirement.ts)
- 当前托管业务 Runtime 需要 `independent-packages` 布局声明、独立宿主包清单及入口文件，并校验此次选择的控制、反馈和 MCP 依赖。定向更新 C01、H03 或业务 Runtime 时要求对应的当前独立制品。声明无效或所选制品缺失时阻断操作，由完整更新补齐。 [运行解析](../../packages/runtime/hep-business-runtime/adapter/runtime-bundle.mts) · [定向更新](../../packages/tooling/hep-deploy/update.mts)
- 既有实例按已登记的摘要读取固定 Runtime。载入前检查整包内容摘要，并在同一包中检查本次选择的文件。历史布局从该包原有入口读取，其内容、摘要和发布回执按原样保存。历史包缺失、内容变化或缺少所选制品时停止，补全需要取得与原摘要一致的完整归档。 [历史包验收](../../packages/runtime/hep-business-runtime/adapter/test_runtime_bundle.mjs)
- 源码平台更新在应用前核验来源、运行工作区、暂存制品和现场旧文件。退役旧制品随更新记录并在同一更新目录保存备份。成功应用或完成回滚核验后回收本批派生目录，保留备份及回执。并发变化或恢复结果未知时保留现场供核对。 [更新实现](../../packages/tooling/hep-deploy/update.mts) · [更新回归](../../packages/tooling/hep-deploy/test/update.test.mjs)
- 管理平台冷启动与重启预检检查独立包制品、Web 入口和退役依赖，也与管理更新共享聚合构建索引的 SHA-256 校验。聚合索引登记公开兼容出口和共享分片。现行候选在启停前检查独立 Node 制品及聚合分片的实际依赖，引用已退役或仅供旧制品装载的聚合出口时保留现役进程和制品。现行 MCP 实现摘要使用所属包的实现和选定目录，历史程序根按本根读取原支持输入。完整恢复若需要启动原管理平台，等受管进程和模块就绪通过后才报告成功。 [聚合索引](../../packages/tooling/hep-deploy/profile/management-support-index.mts) · [制品引用校验](../../packages/tooling/hep-deploy/profile/artifact-references.mts) · [启停回归](../../tests/platform/lifecycle.test.mjs) · [安装恢复入口](../../packages/tooling/hep-deploy/installation-engine.mts)
- 统一启动读取生成的 `harness-platform.patch.yml` 与 `harness-platform.sources.json`，校验 Overlay 和管理 Host Bundle 的文件摘要。配置包在原生 Bundle 层提供模型默认值和共享 Host 声明。程序模板与版本化管理 HOME 引用同一包，仍选旧包名的 Profile 从同一份 Patch 装载。C-DOC-04 校验声明顺序、唯一来源与旧 Patch 路径退役。定向扩展更新共用 Overlay 校验，目录搬迁失败时两份生成文件随工作区一并恢复。用户 `cordis.patch.yml` 由 DSH 原生维护。 [管理 Host Bundle](../../apps/cli/management-host/package.json) · [管理 Profile 校验](../../packages/tooling/hep-deploy/profile/management-projection.mts) · [原生装配回归](../../packages/tooling/hep-deploy/test/profile/prepare.test.mts)

## 硬校验与验收

退役改动先写针对真实缺口的可执行反例，记录旧源码或旧出口被接受、空目录构建生成退役制品、当前制品缺件时回退等失败。完成改动后按同一条件复跑，并验证固定历史包的装载。各阶段使用以下通过条件。

调整目录、依赖、构建或验收方法时，以 `~/work/dsh-lab/deepseek-harness` 的官方源码为准，记录采用的提交及入口。DSH `528c682e0616` 的 `AGENTS.md` 和 `packages/AGENTS.md` 按能力的所有权、作用域和演进需要划分包，`scripts/package-graph.ts` 对工作区包的内部 peer 依赖做拓扑排序并拒绝循环，`scripts/verify-cordis-config.ts` 核对裸插件的声明和解析方，`scripts/verify-runtime-closure.ts` 核对其 SDK Runtime 与发布 Preset 闭包。

插件设计、评审和调试使用 DSH 官方 `cordis-plugin-development`，装配和 Realm 判断使用 `editing-cordis-compositions`，Loader 范式和插件目录查 `cordis-composition-reference`。平台研发使用项目固定的 Skill 参考提交 `687f282e8625`，接口与配置以实际锁定的 Runtime 为准。共享服务留在 Host，Preset 只向对应 Agent 的作用域贡献能力。装载验证覆盖注册、可选服务退场和卸载回收。 [插件开发 Skill](https://github.com/deepseek-ai/deepseek-harness/tree/687f282e8625c6b8d11ff58211a90524be2e4317/packages/preset/agent-preset/skills/cordis-plugin-development) · [组合编排 Skill](https://github.com/deepseek-ai/deepseek-harness/tree/687f282e8625c6b8d11ff58211a90524be2e4317/packages/preset/agent-preset/skills/editing-cordis-compositions)

运行时来源锁对应的 DSH `0.3.0-rc.1` 已将开发、组合和升级说明纳入 `packages/preset/agent-preset/skills/dsh-doc/`。先核对该版本的插件接口和 Loader 行为，再使用上述两项 Skill 的方法设计和验收。 [锁定版本的 DSH 指南](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/preset/agent-preset/skills/dsh-doc/SKILL.md)

DSH 的 `docs/testing.md` 和 `.agents/skills/dsh-pre-push-checks/SKILL.md` 要求根据受影响的入口选择测试，明确区分源码装配、构建制品和发布安装。制品变化需要实际构建及对应冒烟，发布归档用工作区外的干净消费者验证。HEP 的逐包候选、正式节点编号和 AMD64 安装与回退顺序由本项目定义。运行 API 和事件格式继续使用 HEP 锁定的 DSH 提交。

官方 `packages/AGENTS.md` 的插件导出规则来自 `vendor/loader/src/index.ts` 的实际行为。Loader 优先取模块的默认导出。函数插件通过命名导出声明 `apply`，服务插件可默认导出服务类。`C-DOC-04` 阻断正式 Node 根入口同时暴露默认导出和命名 `apply`，并核对可解析的工作区转发。浏览器模块与子命令使用各自的装载合同。H03 的原生 Loader 行为验证工具注册与卸载，业务 MCP 客户端按实际组合检验能力可见性。

1. 以已核对的基准列出本轮改动和直接依赖，从用户实际入口追踪反向消费。包清单和静态导入之外，核对 Loader 配置、动态导入、子进程、工作线程及介质清单。按实际出口排序。例如先验证 H06 `./contract`，再验证 H02 `./source`，最后验证 H06 读取来源的入口。
2. 先从当前工作树直接运行所属的源码用例和适用的源码门禁。定向运行沿用所属测试入口的 Node 参数。需要隔离构建时，先在测试使用的同一份依赖目录核对锁和声明，并通过程序的实际依赖链接器准备装载。行为从真实入口验证，保留缺件、错路径和越界的反例。失败后回到最早可复现的环节，按证据调整方法。同一问题最多尝试三次，仍未解决则记录证据、影响和恢复条件，继续其他项。`hep test test-plugin` 会构建全部插件，用于合并后的装配回归。
3. 涉及发布路径时，由普通 Node 和原生 Loader 装配声明的出口，核对角色的有效闭包及退役路径。类型出口改动用没有源码别名的 TypeScript 消费者验证。使用同一份构建产物供相关角色冒烟，记录装配身份及摘要。进程若按路径从磁盘读取源码、配置或其他资源，用现役制品和新候选分别运行同一入口。现役仍读取的路径按消费方登记，随同批切换复验后退役。
4. 共享调用者、依赖锁和输入声明收口后执行全仓门禁，以同一批冻结 AMD64 候选核对冷装、升级、回滚和现场切换。

本机 18120 更新按实际依赖组执行。先在当前工作树核对公开入口、反向消费者和旧制品回退条件。需要重新生成制品和管理 Profile 的组，使用统一平台入口完成 `prepare`、`start --dry-run` 和 `restart`。需要一次应用多个管理制品时，使用已有的管理更新入口成组暂存和切换。重启前记录现役进程与工作区，重启后核对监听进程及启动时间、Loader 解析路径与候选制品摘要、受影响模块的就绪和真实功能回执。

| 阶段 | 通过条件 | 验证入口 |
| --- | --- | --- |
| 源码 | `C-DOC-04` 核对独立节点、公开依赖、原生装配和测试登记，阻断生产依赖循环、`legacyPackageCycles`、`legacyNodes`、分模式 Provider 装配、已退役的源码路径、旧 `main`、聚合包旧出口及指向退役制品的条件或通配符别名。目录检查和制品清单共用运行出口解析，多个运行条件指向同一制品。`types` 条件由 TypeScript 消费者使用。提前装载的 `contracts/*.ts` 继续以直接路径声明。`C-TEST-01` 核对实际测试发现。 | [目录规则](../../scripts/check/plugin-catalog.mts) · [目录反例](../../scripts/check/plugin-catalog.test.mts) · [测试划分](../../.hep/checks.json) |
| 构建 | 分别从空目录构建仅 C01 客户端、21 个管理节点和 25 个全量节点。核对实际制品文件、业务独立布局、MCP 制品索引摘要和旧制品缺席。 | [空目录构建验收](../../packages/tooling/hep-deploy/test/plugin-retirement.test.mjs) |
| 打包与升级 | 冻结程序快照正常出包，必要制品和清单齐备，暂存目录混入退役文件时阻断。验证当前制品缺件拒绝、固定包的历史装配，以及应用失败后的恢复。 | [编译及出包反例](../../packages/tooling/hep-deploy/test/compiled-artifacts.test.mjs) · [ZIP 测试](../../packages/tooling/hep-deploy/test/deploy.test.mjs) · [安装和回退夹具](../../packages/tooling/hep-deploy/test/install.test.mjs) · [Runtime 布局反例](../../packages/runtime/hep-business-runtime/adapter/test_runtime_bundle.mjs) |
| 现场 | 在目标平台确认实际启用的独立插件包、C01 浏览器模块、监听端口和工作区身份。按受影响的节点验证正常路径、故障隔离和卸载。C01 与 C02 验证实际页面交互，业务运行插件按适用的托管、独立安装和 SDK 路径分别取证。使用本地 Mock 时记录替代对象和真实运行结果。 | [验收证据合同](0007-acceptance-evidence.md) |

`hep check --id C-DOC-04` 提供源码证据，`hep test test-plugin` 和 `hep test test-deploy` 通过 `scripts/test/run` 执行构建和部署回归。管理资产与工程的[原生装配测试](../../packages/tooling/hep-deploy/platform-support/plugin/test/management-plugin-loader.test.mjs)从产品 Profile 解析真实包出口，核对请求、权限和卸载。实际安装、在线升级、业务 Run 和发布签收各记录自己的版本、执行结果和证据来源。

已登记到测试套件的入口也受源码退役清单约束。`C-DOC-04` 检查实际模块引用，阻断直接导入退役源码和聚合出口。历史场景需要的原路径保存在隔离夹具或固定历史程序根。

生产依赖图从机器目录登记的 workspace 包清单读取 `dependencies`、`peerDependencies` 和 `optionalDependencies`。25 个正式插件和 2 个普通工具须全部通过无环检查。原生服务注入、动态装载和子进程消费按各自的实际入口验证。
