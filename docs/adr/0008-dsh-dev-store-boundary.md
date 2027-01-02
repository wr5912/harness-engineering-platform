# ADR-0008 托管实例生命周期与运行事实入口

> 托管实例 CLI 和管理 RPC 按操作使用 TypeScript 适配器。独立安装和受管 Compose 镜像探针继续调用 `dsh-dev.mts` 的对应入口。现役换代按同批装载、失败恢复和回滚证据验收。 [托管实例 CLI](../../apps/cli/hep.mts) · [管理 RPC](../../packages/host/hep-instances/src/commands.ts) · [运行事实归属 ADR-0001](0001-data-ownership.md)

产品 CLI 按操作分派到托管适配器。SDK 公共命令和管理 Worker 共用 TypeScript 宿主准备入口，由同一 SDK 执行器承接启动和终态登记。当前安装以选定服务根的平台环境配置确定登记权威，实例读写经 Node 登记入口使用 PostgreSQL。安装配置缺失时拒绝读取本地实例文件。开发态文件模式读取当前数据根中的登记。 [托管 SDK 准备](../../packages/runtime/hep-business-runtime/adapter/managed-instance-sdk-run.mts) · [SDK 执行器](../../packages/runtime/hep-business-runtime/adapter/sdk-instance.mts) · [Node 登记入口](../../apps/cli/instance-io.mts)

CLI 和管理入口的重载预览、确认摘要和逐项回执由同一 TypeScript 适配器维护。DSH HOME 的原生装配和启动补偿复用 `up/replace`，由私有单实例协议转交，并在宿主锁内核对实例登记、原生装载和运行代次。[实例重载](../../packages/runtime/hep-business-runtime/adapter/managed-instance-reload.mts)

显式同步 MCP 时，预览把现有 HOME 配置和原生 Profile 连接投影一起绑定到运行代次摘要。确认后持有 Profile 写锁更新连接。启动失败时从原装载备份恢复配置、实例和实际回执。固定业务来源按实例登记的 Git 提交重新装载。

托管适配器经 JSON 接口把 CLI 和管理请求汇合到同一个事务入口，执行 Docker 失败补偿、HOME 恢复和真实监听确认。跨进程调用使用结构化请求与操作标识核对登记代次。端口占用和实例状态同时核对登记与实际宿主观察。

```mermaid
graph LR
  Up[up / reload] --> Register[实例登记与代次检查]
  Register --> Wait[Docker Compose 与就绪探测]
  Switch[image-switch] --> Wait
  SDK[sdk-run 与管理 Worker] --> PrepareSDK[managed-instance-sdk-run.mts]
  PrepareSDK --> Worker[sdk-instance.mts]
  Stop[stop / delete / compose] --> Docker[Docker 与原生 HOME]
  List[ps / url / logs] --> Observe[实际容器观察]
  Register --> State[apps/cli/instance-io.mts]
  Switch --> State
  Worker --> State
  Stop --> State
  Observe --> State
  State --> Store[PostgreSQL 实例事务]
```

## 写入位置与归属

| 写入内容 | 所有者 |
| --- | --- |
| 实例登记、端口、装载代次和操作回执 | PostgreSQL 实例事务 |
| Compose、Patch、环境投影和预检材料 | 托管装配器 |
| DSH HOME、原生会话和项目工作副本 | 实例文件系统。工作副本及来源回执随实例一起备份 |
| 默认 Runtime 镜像和保留依据 | Runtime 工作区登记。实例及回退引用从当前登记读取 |

宿主启动锁保护监听和 Docker 生命周期。运行镜像切换、部署更新和回退复用同一状态机，核对实际前态和恢复后的装载回执。[镜像切换](../../packages/runtime/hep-business-runtime/adapter/managed-instance-switch.mts)

## 运行恢复

创建及切换先登记操作，再调用 Docker，随后核对进程、镜像和端口。Docker 或数据库中断时按操作 ID 对账。PostgreSQL 不可用期间保留现存容器和网关路由快照。

按已验证的数据备份与运行回执恢复实例登记。原生 HOME 和业务工作副本使用独立备份，恢复后核对同一实例身份、会话和端口。
