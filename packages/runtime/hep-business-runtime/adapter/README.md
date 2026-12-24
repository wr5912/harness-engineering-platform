# DSH Runtime 与托管实例

从[七仓控制根](../../../../README.md#快速启动)加载环境，再进入程序仓执行命令。

```bash
source ./tools/hep-env.sh --inherit
cd harness-engineering-platform
packages/tooling/hep-deploy/platform-support/hep instance ps --all
```

## 源码与镜像身份

[source.lock.json](source.lock.json) 固定 DSH 版本。每种架构共用一个标准 Runtime 镜像，托管和独立部署按完整 Image ID 核验。业务资产、适配制品和镜像构建输入分别记录摘要。依赖变化时核对[镜像与工具边界](../../../../docs/adr/0003-images-mcp.md)，按目标架构执行构建。

```bash
packages/tooling/hep-deploy/platform-support/hep image build --arch amd64
```

### 浏览器评测工具镜像

```bash
packages/tooling/hep-deploy/platform-support/hep image build-tools --arch amd64 --json
packages/tooling/hep-deploy/platform-support/hep image inspect-tools --arch amd64 --json
packages/tooling/hep-deploy/platform-support/hep image verify-tools --arch amd64 --json
```

浏览器评测另用锁定的 Playwright 镜像。检查工具镜像的身份和实际浏览器结果，分别记录环境与业务断言。

<a id="候选资产装载"></a>
## 业务资产装载

业务仓 `agents/<agent-id>/harness.yaml` 声明所选 Profile、Preset 与装载来源，原生资产位于 `dsh-home/`。来源 `business:<id>` 使用工作树，`business:<id>@<tag或提交>` 固定只读版本。资产选择见[业务资产合同](../../../../docs/adr/0006-business-asset-contract.md)。

- 托管实例的可写 HOME 位于数据根 `.hep/state/instances/<instance-id>/dsh-home/`，保存会话、设置及运行数据。按声明装载的 Harness 资产由来源维护。
- 启用持久项目工作区时使用实例目录下的 `project-workspace/`，临时文件放在其 `.tmp/` 内。评测输入按声明只读提供，判分材料不挂给被测实例。
- 平台经[统一 MCP 入口](../../../../docs/platform-design/02_系统架构与部署设计.md#83-统一-mcp-管理与实际执行)提供已发布工具。工具目录、连接和真实调用分别检查。

## Web 实例

显式选择来源和模式。以下命令示例适用于本地评测，先确认名称可用。已有实例应先读取实际登记，停止前核对归属与在途任务。

```bash
packages/tooling/hep-deploy/platform-support/hep instance up --source business:security-operations-expert --mode eval --dry-run
packages/tooling/hep-deploy/platform-support/hep instance up --source business:security-operations-expert --mode eval
packages/tooling/hep-deploy/platform-support/hep instance ps
packages/tooling/hep-deploy/platform-support/hep instance url security-operations-expert-eval --non-interactive   # 交互终端可省略该旗标
packages/tooling/hep-deploy/platform-support/hep instance logs security-operations-expert-eval --tail 200
packages/tooling/hep-deploy/platform-support/hep instance stop security-operations-expert-eval
```

### 实例访问规则

平台托管 Web 实例按登记的 `access_url` 访问。新建默认 HTTP、免登录。仅 HTTPS 与个人登录分别配置，匿名实例也要核对访问协议。启用控制提供方后，工具派发按[访问与授权合同](../../../../docs/platform-design/20_业务访问与运行控制插件开发规范.md)检查。研究实例、受控实例与归因任务分别核对运行模式和 HOME。

### 变更与恢复

保存来源后对照已装载代次。按[重载合同](../../../../docs/platform-design/04_核心业务闭环与服务接口.md#当前实例资产状态与重载合同)先预览再提交，需覆写现有 MCP 连接时显式指定 `--apply-source-mcp`。冲突重取摘要，失败先核验容器、挂载、端口和日志，保留原 HOME。

## SDK 无界面调用

使用 [SDK Profile](../../../host/hep-sdk/README.md) 的固定业务来源。应用在同一容器持有官方 SDK 子进程。`sdk_source` 取已登记的 `business:<agent-id>@<业务提交>`，`input_file` 指向任务工作区 `.tmp/` 下的 JSON 输入。

```bash
packages/tooling/hep-deploy/platform-support/hep instance sdk-run --source "$sdk_source" --instance zz-test-sdk-example --input-file "$input_file"
```

同一实例一次执行一个任务。恢复时指定原 `session_id`。以实际任务输出与退出结果验收。

## 受管评测

[dsh-eval.mts](dsh-eval.mts) 读取业务仓 `evaluation.md`，[实例入口](evaluation-instance.mts)管理本次评测拥有的资源，[运行记录](run-record.mts)固定输入和证据。示例中的 Case 需替换为实际业务定义。先核对模型、推理设置与外部输入，再去掉 `--dry-run` 执行。

```bash
packages/tooling/hep-deploy/platform-support/hep eval --source business:security-operations-expert --case <Case-ID> --review ai --dry-run
```

复用既有实例时按[评测身份与恢复](../../../../docs/platform-design/04_核心业务闭环与服务接口.md#评测运行身份与恢复)核验任务归属和前后代次。实际模型以请求记录为准。比较结果需附[外部状态](../../../../docs/platform-design/03_存储架构与数据契约.md#comparison-environment)。

## 局部加载核验与变更回执

镜像已经构建、候选资产未并发变化时，可以执行：

```bash
bash packages/runtime/hep-business-runtime/adapter/verify-load.sh verification
bash packages/runtime/hep-business-runtime/adapter/verify-load.sh verification --source 'business:<agent-id>@<tag-or-commit>'
```

检查覆盖挂载、模块解析、HOME 和配置组合。还须通过新进程和新 Session 单独验证插件激活、MCP 与实际业务。局部检查会拒绝含其他内容的工作区 `.env`，先核对来源和[占位模板](verification-home-controls/locked-bootstrap.env)。

取得一棵精确资产树摘要时，运行 `"$HEP_NODE" packages/runtime/hep-business-runtime/adapter/mutation-receipt.mts digest <路径>`。
