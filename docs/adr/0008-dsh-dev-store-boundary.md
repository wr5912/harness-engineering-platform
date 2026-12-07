# ADR-0008 保留 dsh-dev 执行器并收敛运行事实入口

> 状态 **过渡中**。本决定适用于仍由 `dsh-dev` 执行容器生命周期的版本。v4.1 的 M6 将非 LFX 的平台 Python 执行器迁到 TypeScript；新入口完成同批安装、实例全生命周期、失败恢复和回滚验收后，将本文从现行入口移至归档。运行事实归属继续以 [ADR-0001](0001-data-ownership.md) 为准。

托管实例的 `hep instance` 路由到 `dsh-dev` 执行器，由它协调 Docker 生命周期、实例装载、端口核对和 SDK 启动。Python 的 `InstanceRegistry` 和 TypeScript SDK 执行器均通过内部 Node 入口 `platform/store/instance-io-cli.mts` 访问 PostgreSQL 实例登记。程序按工作区配置选择后端，启用数据库后通过该入口调用 `@hep/store` 的事务，切换前从原登记文件读取和写入。DSH 原生 HOME、会话及 Docker 卷的归属见 [ADR-0001](0001-data-ownership.md)。

现有执行器负责 Docker 与持久状态之间的补偿、HOME 恢复和真实监听确认，完整重写会扩大验证面。采用 JSON 接口能复用这些行为，并把平台、CLI 和 Python 的并发写入汇合到同一个事务入口。每次跨进程调用传入结构化请求和操作标识，保存失败阶段；端口占用和实例状态同时核对登记与实际宿主观察。

```mermaid
graph LR
  Up[up / reload] --> Register[prepare_up / write_instance]
  Register --> Wait[Docker Compose 与就绪探测]
  Switch[image-switch] --> Wait
  SDK[sdk-run] --> Worker[TS SDK 执行器]
  Stop[stop / delete / adopt] --> Docker[Docker 与原生 HOME]
  List[ps / url / logs] --> Observe[实际容器观察]
  Register --> State[instance-io-cli.mts]
  Switch --> State
  Worker --> State
  Stop --> State
  Observe --> State
  State --> Store["@hep/store"]
```

## 写入位置与归属

以下为平台提交 `0d0a68c1` 的 `runtime/adapters/dsh-container/dsh-dev`。共核对 67 个文件、目录、锁及原子替换调用点。表中保留原行号，便于用 `git show 0d0a68c1:runtime/adapters/dsh-container/dsh-dev` 回看。调用方对 TypeScript、Docker 和 HOME 的写入在归属列一并记录。

| 调用方 | 原行号 | 迁移去向 |
| --- | --- | --- |
| `_atomic_replace` | 526, 528–531, 533 | 原子文件工具。继续服务于保留的生成文件，登记改走事务 |
| `prepare_harness_projection` | 1137, 1147, 1163, 1165, 1171, 1173, 1176, 1178, 1179, 1182, 1184 | 运行投影可重建，业务工作副本及来源回执随实例 HOME 备份 |
| `write_instance` | 1263, 1289, 1296, 1330, 1331, 1333, 1338, 1339, 1342, 1343, 1351, 1419 | 目录和 HOME 仍在文件系统。Compose、Patch 和 env 由装配器生成。1419 的实例登记及端口归实例事务 |
| `instance_startup_lock`、`model_policy_start_lock` | 1607, 1634, 1638 | 宿主级监听与 Docker 生命周期互斥保留，记录更新使用数据库事务与版本检查 |
| `record_reload_attempt`、`prepare_load_expectation`、`verify_load_receipt`、`reload_one` | 2091, 2103, 2104, 2143, 2189 | 装载状态和代次由实例事务保存。预期文件和 Mock Patch 是单次装配输入 |
| `write_runtime_image_registry`、`command_runtime_image_prune` | 2375, 2376, 2378–2380, 2382, 2584 | 已选择与回退镜像、引用和清理记录归 store；可从镜像与记录重建的证明归缓存 |
| `_command_image_switch` | 2683–2685, 2705 | 保存镜像切换操作及前后登记版本，Docker 回退成功后再提交恢复状态 |
| `_command_sdk_run`、`command_stop` | 2966, 2967, 3006, 3007, 3620 | SDK 调用目录、锁和装配文件保留；状态与执行记录经同一 store |
| `command_adopt` | 3677–3679, 3708, 3710, 3712 | Compose 与原生 HOME 迁移备份保留；登记换代和回执写事务 |
| `delete_instance` | 3777–3780, 3782 | 标记实例删除，清理生成文件，保留原生会话与 HOME，核对容器实际移除 |
| `preflight_new_instance` | 3889, 3891, 3893 | 临时验证文件保留，预检执行后释放 |

## 迁移和恢复顺序

1. 先完成 TS 状态接口与旧登记对账，覆盖并发选端口、已停止容器、旧项目接管、重载代次、SDK 取消、镜像回退与失败重试。
2. 停止该数据域的写入，备份并导入实例、端口与镜像引用。对账通过后切换唯一写入方，冻结原文件。投影以 `cache` 标识，记录生成时点和登记版本。
3. 创建及切换先登记操作，再调用 Docker，随后核对进程、镜像和端口。Docker 或数据库中断时，按操作 ID 查询或对账。PG 不可用期间保留现存容器和网关路由快照。
4. 在首个验证窗口保留 PG 备份、文件清单和版本映射。发生异常时按域停止写入，从迁移回执恢复运行事实及前态；已产生新记录时先备份和对账，再决定恢复点。原生 HOME 和业务工作副本使用独立备份，恢复后验证同一实例身份、会话和端口。
