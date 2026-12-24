# ADR-0009 DSH 插件分包与装配

## 节点与包

程序内部的宿主、提供方、客户端和 Runtime 按职责分包。节点 ID、包名、源码入口和产物均由[机器目录](../../packages/host/hep-context/resources/plugin-catalog.json)维护。开发者从节点进入对应包，按包内 README 和公开导出定位实现、类型及测试。程序启动复用 [CLI](../../apps/cli/README.md) 和 DSH 原生 Loader。

分包使各消费方能够独立验证依赖闭包、装载和卸载。包内用相对路径，跨包声明直接依赖并使用所有者的公开导出。类型入口和运行入口应同时可用。服务注入、动态装载、子进程和 Worker 也要核对实际使用的依赖。

## 依赖与部署边界

独立发布的[平台插件](https://github.com/wr5912/dsh-platform-plugins/tree/feat/PLATFORM-quasi-production-20261122)与[业务插件](https://github.com/wr5912/dsh-business-plugins/tree/feat/PLATFORM-quasi-production-20261122)分域维护。业务插件只能消费批准的公开平台依赖，平台插件不得反向依赖业务域。原生内嵌 Bundle 依照所选业务资产合同核验。已发布包由消费方锁定精确版本、来源与制品摘要，安装结果不作为另一个可编辑源码。

Package 提供实现，Bundle 组织插件，Profile 选择组合和补丁。核对 Loader 合并后的有效配置、模块解析位置与服务作用域。平台、管理助手和业务实例分别装载，升级或回退仅作用于所选消费方。实测未选 Profile 的版本及行为不变。

## 硬校验与验收

按[锁定 DSH](0005-dsh-public-api.md)核对公开接口、官方插件开发和装配说明。设计与评审使用 `cordis-plugin-development`，编辑组合使用 `editing-cordis-compositions`。项目的目录和检查约定仅适用于 HEP。

1. 先核对直接与反向消费者。`C-DOC-04` 验证程序节点及装配，`C-EXT-01` 验证公开依赖边界。类型与行为分别执行[DSH 检查](../../packages/tooling/hep-deploy/dsh/README.md)和包内回归。
2. 使用同一构建输出验证 Loader 装载、服务调用、卸载及故障回退。独立发布制品需在干净消费者验证包公开入口和完整依赖，检查缺件、错误摘要与私有导入均被拒绝。
3. 影响现场时先核对在途任务和回退条件，再按受影响范围应用。回读实际进程、Profile、包身份和操作结果。正式交付按[验收合同](../acceptance.md)核对安装与回退原件。
