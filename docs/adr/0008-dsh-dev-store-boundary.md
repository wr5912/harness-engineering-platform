# ADR-0008 托管实例生命周期与运行事实入口

> 托管实例 CLI 和管理 RPC 按操作使用 TypeScript 适配器。独立安装和受管 Compose 镜像探针继续调用 `dsh-dev.mts` 的对应入口。现役换代按同批装载、失败恢复和回滚证据验收。 [托管实例 CLI](../../apps/cli/hep.mts) · [管理 RPC](../../packages/host/hep-instances/src/commands.ts) · [运行事实归属 ADR-0001](0001-data-ownership.md)

产品 CLI 按操作分派到托管适配器。SDK 公共命令和管理 Worker 共用 TypeScript 宿主准备入口，由同一 SDK 执行器承接启动和终态登记。启用 PostgreSQL 的工作区通过 `@hep/store` 事务更新实例登记。实例适配器按选定服务根调用应用的 Node 登记入口。文件模式仍使用当前数据根中的登记。 [托管 SDK 准备](../../packages/runtime/hep-business-runtime/adapter/managed-instance-sdk-run.mts) · [SDK 执行器](../../packages/runtime/hep-business-runtime/adapter/sdk-instance.mts) · [Node 登记入口](../../apps/cli/instance-io.mts)

CLI 和管理入口的重载预览、确认摘要和逐项回执由同一 TypeScript 适配器维护。普通重载的受管投影和启动补偿继续复用 `up/replace`，由私有单实例协议转交，并在宿主锁内核对同一 TypeScript 观察结果。按已装载目录复启通过现有登记权威核对原 HOME、镜像、装载回执和只读目录。[普通重载](../../packages/runtime/hep-business-runtime/adapter/managed-instance-reload.mts) · [保留目录复启](../../packages/runtime/hep-business-runtime/adapter/managed-instance-retained-reload.mts)

托管适配器经 JSON 接口把 CLI 和管理请求汇合到同一个事务入口，执行 Docker 失败补偿、HOME 恢复和真实监听确认。跨进程调用使用结构化请求与操作标识核对登记代次。端口占用和实例状态同时核对登记与实际宿主观察。

```mermaid
graph LR
  Up[up / reload] --> Register[实例登记与代次检查]
  Register --> Wait[Docker Compose 与就绪探测]
  Switch[image-switch] --> Wait
  SDK[sdk-run 与管理 Worker] --> PrepareSDK[managed-instance-sdk-run.mts]
  PrepareSDK --> Worker[sdk-instance.mts]
  Stop[stop / delete / adopt / compose] --> Docker[Docker 与原生 HOME]
  List[ps / url / logs] --> Observe[实际容器观察]
  Register --> State[apps/cli/instance-io.mts]
  Switch --> State
  Worker --> State
  Stop --> State
  Observe --> State
  State --> Store["@hep/store"]
```

## 写入位置与归属

以下为平台提交 `0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0` 的 `runtime/adapters/dsh-container/dsh-dev`。共核对 67 个文件、目录、锁及原子替换调用点。表中保留原行号，便于用 `git show 0d0a68c14e9c9e31fdb9193c3615a7a925f6c9d0:runtime/adapters/dsh-container/dsh-dev` 回看。调用方对 TypeScript、Docker 和 HOME 的写入在归属列一并记录。

| 调用方 | 原行号 | 迁移去向 |
| --- | --- | --- |
| `_atomic_replace` | 526, 528–531, 533 | 原子文件工具。继续服务于保留的生成文件，登记改走事务 |
| `prepare_harness_projection` | 1137, 1147, 1163, 1165, 1171, 1173, 1176, 1178, 1179, 1182, 1184 | 运行投影可重建，业务工作副本及来源回执随实例 HOME 备份 |
| `write_instance` | 1263, 1289, 1296, 1330, 1331, 1333, 1338, 1339, 1342, 1343, 1351, 1419 | 目录和 HOME 仍在文件系统。Compose、Patch 和 env 由装配器生成。1419 的实例登记及端口归实例事务 |
| `instance_startup_lock`、`model_policy_start_lock` | 1607, 1634, 1638 | 宿主级监听与 Docker 生命周期互斥保留，记录更新使用数据库事务与版本检查 |
| `record_reload_attempt`、`prepare_load_expectation`、`verify_load_receipt`、`reload_one` | 2091, 2103, 2104, 2143, 2189 | 装载状态和代次由实例事务保存。预期文件和 Mock Patch 是单次装配输入 |
| `write_runtime_image_registry`、`command_runtime_image_prune` | 2375, 2376, 2378–2380, 2382, 2584 | TypeScript 按同一宿主锁维护本工作区的默认镜像登记、引用和证明。实例及回退引用从当前登记权威读取 |
| `_command_image_switch` | 2683–2685, 2705 | 公开实例切换、部署工具更新与回退共用 TypeScript 状态机，在同一宿主锁内核对实际前态，保存装载与恢复回执。[镜像切换](../../packages/runtime/hep-business-runtime/adapter/managed-instance-switch.mts) |
| `_command_sdk_run`、`command_stop` | 2966, 2967, 3006, 3007, 3620 | 宿主准备使用 `managed-instance-sdk-run.mts`，运行使用 `sdk-instance.mts`。停止使用 `managed-instance-stop.mts`。保留 SDK 私有调用目录、锁、文件归属和登记代次 |
| `command_adopt` | 3677–3679, 3708, 3710, 3712 | Compose 与原生 HOME 迁移备份保留；登记换代和回执写事务 |
| `delete_instance` | 3777–3780, 3782 | 标记实例删除，清理生成文件，保留原生会话与 HOME，核对容器实际移除 |
| `preflight_new_instance` | 3889, 3891, 3893 | 临时验证文件保留，预检执行后释放 |

## 迁移和恢复顺序

1. 先完成 TS 状态接口与旧登记对账，覆盖并发选端口、已停止容器、旧项目接管、重载代次、SDK 取消、镜像回退与失败重试。
2. 停止该数据域的写入，备份并导入实例、端口与镜像引用。对账通过后切换唯一写入方，冻结原文件。投影以 `cache` 标识，记录生成时点和登记版本。
3. 创建及切换先登记操作，再调用 Docker，随后核对进程、镜像和端口。Docker 或数据库中断时，按操作 ID 查询或对账。PG 不可用期间保留现存容器和网关路由快照。
4. 在首个验证窗口保留 PG 备份、文件清单和版本映射。发生异常时按域停止写入，从迁移回执恢复运行事实及前态；已产生新记录时先备份和对账，再决定恢复点。原生 HOME 和业务工作副本使用独立备份，恢复后验证同一实例身份、会话和端口。
