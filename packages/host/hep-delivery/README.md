# hep-delivery

业务智能体独立交付（H08）。DSH 管理 Profile 通过包名装载 `src/index.ts` 的制品。`src/jobs.ts` 管理预览、导出回执、恢复、取消和下载，`src/worker.ts` 作为同包私有子进程执行预览和打包。

管理端与停机 CLI 共用 `@harness-engineering-platform/hep-deploy` 的连接种子和交付工具。独立运行包的安装与启动由其自身的 `dsh-dev` 提供。

当前注册入口和私有 Worker 通过各领域包的公开出口调用，原生链接计划已移除聚合包依赖。磁盘旧注册入口仍消费历史聚合出口，随制品换代复验。

独立 Web 和 SDK 的 HOME、配置及原生 Profile 由[容器 Bootstrap](../../runtime/hep-business-runtime/adapter/standalone/bootstrap.mts)准备。Compose 使用与托管运行共用的[启动合同](../../runtime/hep-business-runtime/adapter/instance-compose.mts)。MCP 连接和分组继续使用 H03 的公开能力。

管理 Profile 从 `./offline-knowledge` 装载离线知识提供方。独立 Runtime 从相同制品复制为 `standalone-knowledge.js`，镜像指纹读取该次复制的源文件。文档采集由部署工具从锁定的 DSH 依赖加载原生 HTTP 提供方。

从程序仓运行 `packages/tooling/hep-deploy/platform-support/test.sh test-plugin` 构建并执行插件回归。
