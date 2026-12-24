# hep-context

H01 将程序、数据根、工作区与锁定的 DSH Runtime 绑定。启动后若工作区身份改变，停止读取。先核对启动绑定与实际路径，再重新准备目标工作区。

- 冷启动、部署和宿主共用[公开合同](package.json)。按[程序根解析](contracts/program-io.ts)检查声明与实体。现行根入口不完整时停止装载，历史入口只从对应程序根读取。
- [目录合同](contracts/directory-layout.ts)定义允许的路径。环境配置按声明作用域合并，写入持有配置锁。[业务默认模型](contracts/business-default.ts)的保存与实例启动共用修订校验和策略锁。
- 区分[文件摘要](contracts/sha256-file.ts)和[实现摘要](contracts/source-tree-digest.ts)。核对后者还需保持源根、文件顺序和相对路径一致。

平台 `test-plugin` 套件发现包内测试。
