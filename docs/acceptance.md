# 平台验收入口

在五仓工作区使用 `tools/hep-lab workspace test core --report .hep-lab/evidence/core.json`。单项修订可执行 `tools/hep-lab workspace test <套件> --report <路径>`，套件与现场前提见 `tools/hep-lab workspace test --help`。

运行生成 JSON、HTML 和简要 Markdown。Markdown 摘要包含套件结果、时间和原始回执摘要，JSON 记录来源版本并区分通过、失败、受阻与证据不足。真实安装和业务执行应核对各自的步骤回执、日志和原生运行证据。历史项目编号可从归档索引恢复。

当前设计与操作说明见[平台设计入口](platform-design/README.md)，历史验收过程见[文档归档](ARCHIVE.md)。
