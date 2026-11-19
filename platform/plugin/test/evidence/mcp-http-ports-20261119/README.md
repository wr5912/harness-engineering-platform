# MCP 服务端 HTTP 端口验收（2026-11-19）

本轮验证移除平台 MCP 上游的 Fetch `bad port` 限制。当前合同见[统一 MCP 管理与实际执行](../../../../../docs/platform-design/02_系统架构与部署设计.md#83-统一-mcp-管理与实际执行)。程序仓基线为 `b74a6b0c`，验收使用该提交之上的真实工作树修改。

问题发生在 HTTP 请求派发前，与 Springfox 规范解析无关；HTTPS 同样受到 Fetch 端口列表限制。平台现在通过现有锁定依赖 Undici 8.11.2 的 `request` 提供 Fetch 接口，无新增包或全局 dispatcher 修改。OpenAPI 的服务级证书设置、第三方 MCP 的原有证书策略和业务分组签名传输保持原合同。

## 验证结果

| 实际验证路径 | 结果与证据 |
| --- | --- |
| 类型检查、完整插件构建 | 通过；构建包含受管业务 MCP 与独立业务制品的依赖图检查，见 [类型检查](typecheck.log)、[构建日志](build.log) |
| 新增传输测试 | **8/8 通过**；81 个原 Fetch 受限端口分别以 HTTP/HTTPS MockAgent 派发，共 162 个样本；真实 10080 测试 HTTP、HTTPS、第三方 MCP、保存分组调试、SDK 工具调用，另覆盖解压、跳转、取消、SSE 和错误原因，见 [日志](http-tests.log) |
| 规范、分组、LFX HTTP、来源故障隔离回归 | **48/50 通过**；失败两项在未修改的基线中同样失败，见 [回归日志](regression-tests.log)与[基线对照](baseline-tests.log)；其中 13 个规范版本的 HTTPS 回归通过 |
| 旧版 MCP、业务来源代理、LFX Runtime 回归 | **54 项通过**；同时选择的 `standalone-mcp.test.mjs` 在装载时因环境依赖缺失失败，未执行其断言，见 [完整日志](consumer-tests.log)及[指定 Runtime 后的复试](standalone-tests.log) |
| 真实 Springfox HTTP 10080 | 通过；真实 Java 生成 Swagger 2.0，管理 API 接入、MCP GET/JSON POST、旧入口和业务插件消费均完成，见 [HTTP 结果](springfox-http/result.json)、[业务消费者](springfox-http/runtime-consumer.json) |
| 真实 Springfox HTTPS 10080 | 通过；上述调用链及默认跳过证书、严格拒绝自签证书、独立进程加载私有 CA 后严格调用均完成，见 [HTTPS 结果](springfox-https/result.json)、[业务消费者](springfox-https/runtime-consumer.json) |
| 实际管理页面 | HTTPS 10080 接入、保存回读、严格证书原因、切换证书选项、实际调试资源调用通过；1440/768/390px 明暗主题无横向溢出或脚本错误，见 [浏览器结果](browser/result.json) |

真实 Java JAR 核对了 `springfox-swagger-common:2.9.2`、`springfox-swagger2:2.9.2`、`swagger-annotations:1.5.20`、`swagger-models:1.5.20`，版本和 SHA-256 见各协议目录中的 `resolved-dependencies.json`。框架生成的 4 个操作保留 2 个正常接口，2 个表单/上传接口继续按原规则跳过；每份 `generated-swagger.json` 来自实际服务。业务消费者仅使用平台 MCP URL 与 Token，实际业务插件构建依赖检查通过。

MockAgent 仅验证全部端口样本确实派发到底层传输，未宣称实际监听全部端口。真实网络验收使用回环 10080；浏览器加载真实组件和 MCP 插件，使用临时文件配置存储，未替换远端正在运行的平台。

## 复现命令与完整产物

程序仓绝对路径为 `/home/luopeng/hep-lab/harness-engineering-platform`。从其 `platform/plugin` 目录执行：

```bash
pnpm run check
node build.mjs --out-dir /绝对路径/验收制品
node --test test/mcp-http.test.mjs
node --test test/mcp-openapi-https.test.mjs test/mcp-group-v2.test.mjs \
  test/mcp-lfx-http.test.mjs test/mcp-failure-isolation.test.mjs
node --test test/mcp.test.mjs test/business-mcp-source-proxy.test.mjs \
  test/standalone-mcp.test.mjs test/mcp-lfx-runtime.test.mjs

# 先准备真实 Java JAR；两种协议必须顺序执行，避免争用 10080。
/opt/maven/bin/mvn -B -ntp -f test/fixtures/springfox-2.9.2/pom.xml -DskipTests package
HEP_SPRINGFOX_PROTOCOL=http HEP_SPRINGFOX_PORT=10080 \
HEP_SPRINGFOX_EVIDENCE=/绝对路径/springfox-http \
  node test/integration/mcp-springfox-https.mjs
HEP_SPRINGFOX_PROTOCOL=https HEP_SPRINGFOX_PORT=10080 \
HEP_SPRINGFOX_EVIDENCE=/绝对路径/springfox-https \
  node test/integration/mcp-springfox-https.mjs

# 依赖已启动的 CDP Chromium 和本机可用的 Playwright 驱动。
HEP_BROWSER_DRIVER=/绝对路径/playwright-core/index.mjs \
HEP_BROWSER_CDP=http://127.0.0.1:19329 HEP_OPENAPI_PORT=10080 \
HEP_BROWSER_EVIDENCE=/绝对路径/browser \
  node test/browser/mcp-openapi-https.mjs
```

本次完整本机产物位于 `/home/luopeng/hep-lab/.hep-lab/operations/mcp-http-ports-20261119/`，包含构建产物、原始 Java 日志、浏览器截图及测试日志。此目录受工作区忽略规则管理；本目录只保留复现所需的小型结果、规范、依赖摘要和回归日志，不复制大体积临时运行目录。

## 失败记录和验证边界

新增测试发现丢弃跳转响应时存在未处理的 `UND_ERR_ABORTED`，已在关闭前处理该异常；多次跳转也验证了 POST 转 GET 后不恢复原请求体。初次 MockAgent 测试将字符串匹配与流式请求体混用，保存分组夹具误用 `tools` 而非 `names`，均已按真实数据合同修正；最终 8 项通过。

真实 Springfox 首次探针在 Tomcat 开始监听后立即读取规范，框架尚未完成扫描，导致非 JSON 响应。就绪判断已同时等待 `Started Application in`，并在解析前记录 HTTP 状态和响应正文；HTTP/HTTPS 10080 复验通过。

基线对照在未修改的 `b74a6b0c` 工作树重现同样两项失败：`mcp-group-v2.test.mjs:438` 预期重复本地 ID 拒绝 Session，而既有实现隔离来源失败；`:687` 预期重复成员抛异常，而既有实现告警并不返回该分组。本轮保留其失败记录，没有更改与端口无关的行为或断言。

`standalone-mcp.test.mjs` 初次使用缺失的 `/opt/dsh` Runtime；显式指定当前插件依赖后，仍缺少该文件预先装载的 `@deepseek-ai/dsh-mcp-resources`，因此不能报告此测试通过。平台 HTTP 边界检查已在独立的新增测试中实际执行，完整插件构建及真实 Java 验收中的独立业务插件调用也通过；这些结果不替代该测试文件的缺口。

Undici 解压拦截器会输出其自身的 `ExperimentalWarning`，日志保留该提示。没有修改进程全局 TLS 环境或依赖内部端口表。未更新远端 235/237、重新打包、重启现场平台或验证 `172.16.1.110:10080` 的实际接口；本轮结论限于本地插件、真实 Java 和浏览器链路。
