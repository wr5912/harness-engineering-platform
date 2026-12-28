# 打包、安装与升级

- 【判断】程序和数据打包、安装、增量更新及目录迁移统一走 `packages/tooling/hep-deploy/platform-support/dsh-deploy`，覆盖 fresh、upgrade、overwrite、restore 和 uninstall。工具不足时先修复工具并复验，再继续原任务。只读诊断和工具自身测试按各自入口办理。
- 【判断】安装前确认不可变批次、目标身份、CPU 架构、实际运行依赖与可恢复备份。覆盖模式明确备份或清除的范围；数据、原生 Session、HOME、端口、项目和模型配置保留按合同取证。仅在用户本次授权的主机和服务运行。
- 【判断】平台实例和独立包锁定同架构、同 Image ID 的标准 Runtime，C-DEP-07 核对构建与发布入口。插件 JS 依赖随产物交付，浏览器和评测在工具镜像。Harness 的提示词、Preset 和业务插件按原生只读资产装载，不为每个 Agent 构建派生镜像。见[镜像与 MCP 决策](../../../docs/adr/0003-images-mcp.md)。
- 【判断】DSH 升级检查实际启用的插件、公开 API、配置与真实装载，保留回退。重试、回滚及恢复围绕同一批次，阶段回执不代替现场效果。见[公开 API](../../../docs/adr/0005-dsh-public-api.md)、[安装手册](../../../docs/platform-design/23_离线一键打包与安装.md)。
- 【判断】生成配置的事实源为数据仓部署定义、控制仓工作区锁和声明的外部输入。按部署环境区分 `reuse`、`bundle`、`prepare`，核对目标实际选择和证据。版本锁见 C-SSOT-01，运行配置规则见 C-CFG-01、C-CFG-05。
