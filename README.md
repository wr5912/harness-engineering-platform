# Harness工程平台

Harness工程平台（HEP）使用 DeepSeek Harness（DSH）构建、调试和评测业务智能体。开发者可从管理对话提出需求，结合真实运行与反馈改进 Harness，交付平台托管实例或独立运行包。

![平台六项能力全景](docs/assets/capabilities/overview.svg)

## 快速启动

完整源码环境从[七仓控制仓](https://github.com/wr5912/hep-lab/tree/feat/PLATFORM-quasi-production-20261122)开始。首次初始化按锁定来源准备六个子仓。先核对[源码主机部署条件](docs/platform-design/23_离线一键打包与安装.md#源码主机部署)，业务实例需 Docker 和目标架构的标准 Runtime。

```bash
git clone --branch feat/PLATFORM-quasi-production-20261122 https://github.com/wr5912/hep-lab.git
cd hep-lab
source ./tools/hep-env.sh --inherit
./tools/hep-lab workspace init
./tools/hep-lab workspace verify --fast
./tools/hep-lab platform platform start
```

已有本程序仓、需要准备另一套完整环境时，可运行 `packages/tooling/hep-deploy/platform-support/hep-lab-bootstrap.sh --ref feat/PLATFORM-quasi-production-20261122 --destination "$HOME/hep-lab"`。已有集成工作区直接在根目录加载环境，核对来源后启动。

打开终端给出的 `/hep/` 地址，默认 http://127.0.0.1:18120/hep/ 。按引导完成工作区绑定。新部署按[账号说明](packages/host/hep-web/README.md)分别设置管理员密码。初次使用管理对话前，在「设置 → 模型」配置模型。管理登录与业务实例的访问方式独立。

从控制仓运行 `./tools/hep-lab platform platform status --json` 回读实际数据根、进程和监听。停止使用 `./tools/hep-lab platform platform stop`。[离线安装、升级与回退](docs/platform-design/23_离线一键打包与安装.md)

## 按任务查找

| 任务 | 入口 |
|---|---|
| 描述需求、构建、评测或改进智能体 | 首页或管理对话，见[核心服务接口](docs/platform-design/04_核心业务闭环与服务接口.md) |
| 接入已有框架的运行实例 | 实例管理 → 接入实例；[登记与访问](docs/platform-design/27_跨框架接入使用说明.md#登记与访问) |
| 启动或评测 DSH 业务实例 | [容器适配器说明](packages/runtime/hep-business-runtime/adapter/README.md) |
| 接入 MCP、维护工具分组或组合编排 | MCP 管理；[平台设计入口](docs/platform-design/README.md) |
| 交付单个业务智能体 | 版本 → 更多操作 → 导出独立运行包；[使用说明](docs/platform-design/23_离线一键打包与安装.md#单智能体独立运行包) |
| 配置统一网关 | `/hep/#/gateway`，见[业务访问与运行控制插件规范](docs/platform-design/20_业务访问与运行控制插件开发规范.md) |
| 浏览和操作平台 PostgreSQL | 设置 → 通用 → 数据库浏览功能，见[连接与授权配置](docs/platform-design/23_离线一键打包与安装.md#数据库浏览) |
| 排查平台运行故障 | [平台故障排查 FAQ](docs/troubleshooting.md) |
| 检查数据工作区 | `node scripts/check/validate-repository.mts <数据目录>` 执行[确定性合同检查](scripts/check/validate-repository.mts)。管理助手可按指定范围体检、预览整理与恢复 |

## 研发入口

- [协作约定](AGENTS.md) · [平台设计](docs/platform-design/README.md) · [七仓审查原则](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md)
- [命令行](apps/cli/README.md) · [工程检查](scripts/check/README.md) · [平台验收](docs/acceptance.md)
- [规范来源与适用范围](docs/standards/SOURCES.md#适用范围)
