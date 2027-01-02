# ADR-0005 DSH 公开 API 与升级验证

标准 Runtime 使用 [DSH 来源锁](../../packages/runtime/hep-business-runtime/adapter/source.lock.json)。构建前以锁定声明核对平台源码，核验声明目录的目标版本、包管理器和依赖锁摘要。声明目录含 Git 元数据时一并核验提交与树。联合构建及候选出包的 `C-EXT-02` 使用同一声明检查平台、通用插件和所有业务 managed 插件的 `tsc --noEmit`。

业务插件的 TypeScript 使用锁定声明。JavaScript 文件同样进入项目并核对公开导入，源文件开启 `@ts-check` 时也检查类型。已构建的 `lib`、`dist` 和超过入仓尺寸上限的大型 JavaScript 制品由对应源文件或镜像装载检查覆盖。业务插件使用自己的 React 类型，避免开发机前端类型版本影响 DSH API 判断。

`C-EXT-01` 拦截源码或制品深路径、从已装载模块闭包解析包和 DSH 样式哈希选择器。共享 MCP 装载由公开包 `package.json` 与导出解析。连接客户端使用 DSH 声明的 `@deepseek-ai/dsh-client-connection/client`。平台和业务首页会保留 DSH 原生工作区提示行，上游没有公开的整行控制槽位。

运行 `hep dsh upgrade` 解析标签对应的候选 Git 提交、树和锁摘要。应用 CLI、工程检查和 Runtime 构建预检共用部署工具的 [DSH 维护入口](../../packages/tooling/hep-deploy/dsh/README.md)，读取 H01 的 [来源锁合同](../../packages/host/hep-context/contracts/source-lock.ts)。保留预演 JSON、旧来源锁和已验证的旧镜像。在独立验证工作区启用候选锁，依次通过构建前检查、镜像内装载、业务插件合同与 resilience。完成验证后再提交来源锁。回滚入口根据保留回执核对候选身份，并恢复旧锁。
