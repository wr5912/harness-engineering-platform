# Runtime、实例和评测适配器

- 【判断】每架构共用一个标准 Runtime Image ID，构建指纹只登记 DSH、锁定依赖和实际构建输入。平台和独立适配制品按摘要只读挂载，C-DEP-07 阻断镜像分叉。SDK 与应用在同一容器用官方 stdio 交互，应用持有子进程；Web 路径按独立网关合同。原生 Session、HOME、待处理操作与业务 Harness 分开。
- 【判断】继续通过原生启动入口核对镜像、Profile、模型、资产摘要、会话、健康、端口和连接。文件保存、容器启动、HTTP 入口和实际业务行为分别取证。重复启动、失败恢复与跨工作区运行要核对作用对象。
- 【判断】模型、配置和凭据使用当前对象的唯一来源，实例覆盖保持边界，磁盘备份与状态回收保留 HOME。变更 `dsh-dev` 按[存储和进程边界](../../../../docs/adr/0008-dsh-dev-store-boundary.md)验证。
- 【判断】`packages/runtime/hep-business-runtime/adapter` 的宿主工具和测试使用 TypeScript。公用 CLI 与管理插件使用同一实例命令。C-TS-01 阻断已退役的 Python 启动器、Python 文件和 Python 解释器入口。容器中第三方业务依赖按对应的运行合同验证。
- 【判断】评测使用当前业务 `evaluation.md`，Run 冻结所选 Agent 来源、用例、模型、输入及摘要。旧 Experiment 或 Candidate 仅作只读历史证据，禁止重新生成旧目录。C-SSOT-05。
