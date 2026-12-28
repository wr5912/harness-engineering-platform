# Swagger/OpenAPI 接口级跳过验收（2026-11-18）

本轮针对 Swagger 2.0 中一个 `formData` 参数导致整份规范接入失败的问题。原实现生成每个接口的 MCP 参数时直接抛错，装载循环将该异常作为整个服务的解析失败返回。当前规则见[统一 MCP 管理与实际执行](../../../../../docs/platform-design/02_系统架构与部署设计.md#83-统一-mcp-管理与实际执行)；本目录保留本轮验证结果，不作为第二份可编辑合同。

## 结果

插件类型检查及构建通过，包含业务制品的依赖边界检查。五组定向回归 **85/85** 通过，见[回归日志](regressions.log)与[构建日志](plugin-build.log)。覆盖同一路径不同方法、可选和路径级表单参数、参数引用、接口顺序、全部跳过后的实际 MCP 初始化与空目录、配置变化后的诊断清除，以及跳过项仍计入 2000 操作上限。Swagger 1.0/1.1/1.2 经过真实开源转换器后同样隔离表单接口；原有 13 个版本的本地 HTTPS → MCP GET/POST/资源读取回归继续通过。

真实 Springfox 服务使用 `springfox-swagger-common:2.9.2`、`springfox-swagger2:2.9.2`、`swagger-annotations:1.5.20`、`swagger-models:1.5.20`，从运行 JAR 核对了版本及摘要。框架生成的 4 个接口中，`POST /items/form` 和 `POST /items/upload` 被跳过；正常 GET 和 JSON POST 均通过平台 MCP 及业务 MCP 客户端实际调用，写入返回 201。业务消费者仅持有平台 MCP URL 和 Token。默认忽略证书、显式严格拒绝及另起 Node 进程加载私有 CA 后的严格调用均通过。

- [框架生成的 Swagger](springfox/generated-swagger.json)
- [实际依赖及 SHA-256](springfox/resolved-dependencies.json)
- [解析与调用结果](springfox/result.json)、[业务消费者结果](springfox/runtime-consumer.json)
- [Java 原始日志](springfox/java.log)

本轮 Java 服务实际运行于 Java 25.0.5.0.3，Spring Boot 2.5.15。原始日志保留框架的空默认值警告及 JVM 本地访问警告；这些警告未阻断规范生成或调用。临时回环地址、证书和凭据仅用于测试，不是部署访问入口。

实际 Chromium 装载真实管理组件、MCP 管理插件和临时文件配置存储，验证连接测试与调试页的接口计数、跳过原因、全跳过状态、修改配置后清除旧结果，以及 TLS 设置保存回读和严格证书错误。1440、768、390 像素屏宽的明暗主题均无横向溢出，未观察到脚本异常，见[浏览器结果](browser/result.json)。

- [连接测试及跳过明细](browser/https-connected.png)、[调试页明细](browser/debug-partial.png)
- [全部跳过](browser/all-result.png)、[修改配置后重新发现](browser/fixed-result.png)
- [桌面浅色](browser/1440-light.png)、[平板深色](browser/768-dark.png)、[手机深色](browser/390-dark.png)
- [严格证书错误原因](browser/strict-certificate-error.png)

## 复现

程序仓库绝对路径为 `/home/luopeng/hep-lab/harness-engineering-platform`。从其 `platform/plugin` 目录执行：

```bash
pnpm run build
node --test test/mcp-openapi-https.test.mjs test/mcp-client.test.mjs \
  test/mcp-openapi.test.mjs test/mcp-discovery-limits.test.mjs test/mcp-manager.test.mjs

/opt/maven/bin/mvn -B -ntp -f test/fixtures/springfox-2.9.2/pom.xml -DskipTests package
HEP_SPRINGFOX_EVIDENCE=test/evidence/mcp-openapi-partial-20261118/springfox \
  node test/integration/mcp-springfox-https.mjs

HEP_BROWSER_DRIVER=/tmp/hep-ui-browser/node_modules/playwright-core/index.mjs \
HEP_BROWSER_CDP=http://127.0.0.1:19329 \
HEP_BROWSER_EVIDENCE=test/evidence/mcp-openapi-partial-20261118/browser \
  node test/browser/mcp-openapi-https.mjs
```

浏览器命令依赖预先启动的 CDP Chromium 和可用的 Playwright 驱动，上述驱动位置为本机临时安装路径，可按环境替换。Java JAR、证书、私钥和临时配置不进入版本控制。

## 失败记录与边界

首次新增的跳过工具调用断言未包含实际返回的“工具不属于当前 OpenAPI 范围”，导致测试断言失败；已核对实际拒绝原因并修正断言，同时确认未向上游发出请求。补充界面回归发现调试页在配置版本变化后残留顶部解析提示，已去掉重复提示，统一由绑定当前配置的结构化诊断展示；最终 85 项与实际浏览器复测均通过。

本轮验证本地真实插件与 HTTPS 服务链路，未更新远端 235/237、重新打包或执行离线虚拟机安装，未验证 SOC、真实模型或第三方现场接口。平台解析和执行的依赖边界检查通过，业务 Runtime 没有新增 Swagger 依赖。JSON 与 multipart 并存时继续使用 JSON；XML、递归 Schema、无效引用、鉴权及其他未知解析错误保持原有明确失败行为，不纳入本次表单/上传接口跳过范围。
