# 独立智能体运行目录

新 ZIP 的包内入口为 ./dsh-dev。随包 Node 执行该命令，容器按导出的 Harness 装载业务。部署设置、启停、SDK 和连接重配的方法见 [运行配置](config.README.md)。

新装使用系统账户的 `~/standalone/<agent_id>`。已有 v3 安装在登记目录使用 `dsh-deploy agent-runtime-update --prefix <安装目录>` 更新运行器和标准镜像，随后用 `./dsh-dev up --replace` 生效。

Web 启动前核对已登记的 Agent、Profile 与 Compose 项目名。替换时，Compose 确认就绪后才发布地址。启动失败可用 `./dsh-dev ps --all` 查看容器状态，再用 `./dsh-dev up` 重试。SDK 每次运行结束会清理运行器暂存的输入文件，调用者提交的原文件仍由调用者管理。
