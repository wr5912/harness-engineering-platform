# 独立智能体运行目录

新 ZIP 的包内入口为 ./dsh-dev。随包 Node 执行该命令，容器按导出的 Harness 装载业务。部署设置、启停、SDK 和连接重配的方法见 [运行配置](config.README.md)。

新装使用系统账户的 `~/standalone/<agent_id>`。已有 v3 安装在登记目录使用 `dsh-deploy agent-runtime-update --prefix <安装目录>` 更新运行器并继续使用已登记的标准 Runtime，随后用 `./dsh-dev up --replace` 生效。
