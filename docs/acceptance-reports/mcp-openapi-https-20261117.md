# HTTPS Swagger/OpenAPI → MCP 验收（2026-11-17）

本轮实现与验收位于程序仓库，复用 `swagger-client@3.39.0`、`swagger-converter@2.1.0`、`@apidevtools/json-schema-ref-parser@16.0.3` 和 `undici@8.11.2`。旧版声明先通过开源转换器归一化；现代规范使用开源解析与请求构造。仅对实测缺失的 OpenAPI 3.2 `QUERY`、`additionalOperations` 和 `querystring` 补充处理，没有自建版本适配器框架。

## 平台与业务 Runtime 边界

职责与依赖的当前合同见[统一 MCP 管理与实际执行](../platform-design/02_系统架构与部署设计.md#83-统一-mcp-管理与实际执行)。此前共享管理器同时包含 MCP 客户端与 OpenAPI 执行，平台和独立业务入口引用同一实现，构建又通过字符串替换装配依赖。这使平台解析库进入业务制品；本轮最初沿用该耦合、向标准镜像补库并设计直接接入 Swagger 的验收，属于边界判断错误。

现已拆分通用 MCP 核心与平台入口，平台独占 OpenAPI、上游 HTTPS 与编排执行；业务入口不导入这些实现，标准镜像依赖锁已撤回此前新增的四个库。插件构建对受管业务和独立运行制品执行真实 esbuild 依赖图检查。一次性移除耦合会改变业务制品与镜像指纹，后续纯平台规范解析修改不应再进入业务镜像。

实际验收使用独立业务插件 → 平台发布的 MCP → Java HTTPS 服务，业务端只有 MCP URL 和 MCP Token。见[业务消费者脚本](../../platform/plugin/test/integration/springfox-mcp-consumer.mjs)与`springfox/runtime-consumer.json`。这是宿主上的真实插件与 HTTP 集成，不是标准镜像或离线虚拟机部署验收。

## 重点：真实 Springfox 2.9.2

[Java fixture](../../platform/plugin/test/fixtures/springfox-2.9.2/pom.xml) 使用 Spring Boot 2.5.15 / Java 8，实际启动带临时证书的 HTTPS 服务，由框架生成 `/fixture/v2/api-docs`，不是手写 Swagger 替身。验收前直接读取运行的 fat JAR，确认其中四个依赖及 SHA-256，见 `springfox/resolved-dependencies.json`：

| 依赖 | 实际版本 |
| --- | --- |
| springfox-swagger-common | 2.9.2 |
| springfox-swagger2 | 2.9.2 |
| swagger-annotations | 1.5.20 |
| swagger-models | 1.5.20 |

`springfox/generated-swagger.json`、`springfox/java.log`和`springfox/result.json`记录真实运行。本机回环端口由系统动态分配，服务在验收结束后清理，不是交付访问地址。

通过的链路为：显式严格模式拒绝自签名证书 → 未配置证书选项时默认忽略校验 → 携带 `X-API-Key` 读取规范 → 实际 MCP HTTP 初始化、工具列表和调用 → HTTPS GET / POST。覆盖 `/fixture` 上下文、`int64` 路径参数、枚举、含中文和特殊字符的数组查询、嵌套 `$ref` 模型、必填和数值范围、JSON 写入返回 201。原生 MCP 插件、既有平台调用入口及业务 MCP 消费者均执行真实请求；另起 Node 进程加载临时 CA 后，严格校验模式也完成读取与写入。

实测发现并修复了两个入口共同使用的请求构造问题：重复且大小写不同的 `Content-Type` 被合并成 `application/json, application/json`，导致真实 Spring 接口返回 415。现在通过 `Headers` 统一名称并只设置一次，HTTPS 专项断言最终值为 `application/json`，真实 Spring 写入返回 201。Springfox 默认可省略 `schemes`，此时按 Swagger 2.0 继承规范 URL 的 HTTPS 协议，不判为不支持。

Java 原始日志仍保留 Swagger Models 1.5.20 对整数参数空默认值的 `Illegal DefaultValue null` / `NumberFormatException` 警告；规范读取和实际接口调用均成功。未通过替换用户指定版本或删减日志掩盖该框架警告。

## 版本与失败路径

[HTTPS 专项测试](../../platform/plugin/test/mcp-openapi-https.test.mjs)对 13 个不同版本执行实际 MCP HTTP 初始化、工具目录、GET、POST 和 Resource 读取：Swagger 1.0 / 1.1 / 1.2 / 2.0，以及 OpenAPI 3.0.0–3.0.4、3.1.0–3.1.2、3.2.0。用户列出的 OpenAPI 2.0 与 Swagger 2.0 对应同一规范，共 14 个名称。

外部 JSON/YAML 引用、同 URL 不同凭据并行解析、旧声明独立 basePath 和同名模型、登录换取凭据、401 后不重放写请求、取消与超时均在实际 HTTP 边界验证。规范、引用、登录、调用各阶段的错误保留 URL、方法、状态、版本或引用位置，以及底层 cause；测试覆盖 404、无效 JSON/YAML、引用失败、DNS、连接失败和证书原因。敏感请求头不写入诊断。

HTTPS 默认忽略证书校验；取消勾选后严格校验，已有显式 `insecureSkipVerify: false` 的配置继续严格校验。受控内网私有 CA 可在启动 Node 前设置 `NODE_EXTRA_CA_CERTS=/绝对路径/ca.pem`，然后重启该进程；规范、外部引用、登录、业务调用与资源读取共用该进程信任设置。管理界面的“忽略 TLS 证书校验”仅对所选服务生效，默认开启，修改后清理该服务的旧连接与目录缓存。未设置全局 `NODE_TLS_REJECT_UNAUTHORIZED=0`。严格模式下，过期证书、主机名不匹配和自签名证书分别保留 `CERT_HAS_EXPIRED`、`ERR_TLS_CERT_ALTNAME_INVALID` 和自签名错误码，不能通过忽略证书选项修复真正的网络或 HTTP 故障。

按用户补充要求，实测开启此选项后，自签名、过期和主机名不匹配证书均可访问；后两者分别在显式严格模式准确拒绝后，删除选项恢复默认，通过同一 HTTPS 服务返回 HTTP 200。该选项等同 `curl -k` 的证书跳过行为，不需要修改系统信任库或重启平台。

## 实际浏览器

[浏览器脚本](../../platform/plugin/test/browser/mcp-openapi-https.mjs)装载真实管理组件、原生 MCP 插件和临时文件配置存储，仅替换页面宿主与外部 HTTPS 服务。Chromium 完成创建 → 默认忽略证书 → 保存回读 → 取消勾选并保存严格设置 → 证书错误具体原因 → 编辑服务 TLS 设置 → 再保存回读 → HTTPS 发现 → 类型切换；390px 深色界面无横向溢出，未观察到脚本错误，见 `browser/result.json`。

- `browser/strict-certificate-error.png`
- `browser/https-connected.png`
- `browser/mobile-dark.png`

## 复现命令与结果

从程序仓根执行。默认输出到控制仓 `.hep-lab/evidence/mcp-openapi-https/` 的时间与进程号目录，独立程序检出使用程序仓 `evidence/mcp-openapi-https/`。可通过 `HEP_BROWSER_EVIDENCE` 或 `HEP_SPRINGFOX_EVIDENCE` 指定本轮输出目录。

```bash
source platform/tool-env.sh
cd platform/plugin
pnpm run build
node --test --test-concurrency=2 test/mcp*.test.mjs test/standalone-mcp.test.mjs test/standalone-runtime.test.mjs
node --test test/mcp-openapi-https.test.mjs test/mcp-discovery-limits.test.mjs
pnpm run test:business-access

JAVA_HOME=/usr/lib/jvm/java-8-openjdk-amd64 /opt/maven/bin/mvn -B -ntp \
  -f test/fixtures/springfox-2.9.2/pom.xml -DskipTests package
HEP_TEST_JAVA=/usr/lib/jvm/java-8-openjdk-amd64/bin/java \
HEP_TEST_KEYTOOL=/usr/lib/jvm/java-8-openjdk-amd64/bin/keytool \
  node test/integration/mcp-springfox-https.mjs

HEP_BROWSER_DRIVER=/实际路径/playwright-core/index.mjs \
HEP_BROWSER_CDP=http://127.0.0.1:19329 \
  node test/browser/mcp-openapi-https.mjs
```

最终插件构建与类型检查通过；MCP 与独立运行回归 **255/255**，HTTPS 与限额专项 **26/26**，业务访问脚本两组测试分别 **232/232**、**25/25**，真实 Springfox 和实际浏览器验收通过。运行日志见 `mcp-regression.log`、`https-focused.log`、`business-access.log`、`plugin-build.log`。浏览器命令需要事先提供对应 CDP Chromium；Java 产物、临时证书和私钥不纳入版本控制。

## 归档回执

历史 README、JSON 结果、日志和截图从程序提交 `f671a1c46dc4615af69af25dd7e9725c78ec8796` 逐项保存到工作区证据存储。原路径、字节数和 SHA-256 见[证据归档索引](../evidence-archive-index.json)，按 `platform/plugin/test/evidence/mcp-openapi-https-20261117/` 查询。当前工作区已按索引逐项恢复并校验这 14 份原始文件。历史改写前需另建自包含的只读旧 Git 镜像，并在独立环境中复验旧提交和回执。已保留证据存储的工作区可从控制仓根执行以下命令，在独立临时目录恢复并校验原始文件。

```bash
(
  set -euo pipefail
  prefix='platform/plugin/test/evidence/mcp-openapi-https-20261117/'
  destination=$(mktemp -d)
  jq -er --arg prefix "$prefix" '
    [.media[] | select(.formerPath | startswith($prefix))] |
    if length == 14 then .[] | [.sha256, .object, .formerPath] | @tsv
    else error("归档索引应包含 14 份原始文件") end
  ' harness-engineering-platform/docs/evidence-archive-index.json |
  while IFS=$'\t' read -r digest object former_path; do
    printf '%s  %s\n' "$digest" "$object" | sha256sum --check --status
    target="$destination/${former_path#"$prefix"}"
    mkdir -p "$(dirname "$target")"
    cp -- "$object" "$target"
  done
  printf '%s\n' "$destination"
)
```

## 结论边界

本轮证明所列版本的已测 JSON/HTTP 读取与写入链路，以及指定四个 Java 依赖实际生成的 Swagger 2.0 可接入和调用，不等于覆盖规范中的所有可选特性。表单、文件上传、流式请求体，以及不能安全映射到工具输入的递归或动态 Schema 明确报不支持，不静默删去约束。私有 CA 的首次加载需要重启 Node。

本轮不验证真实第三方生产服务、模型行为、SOC 业务效果、研究 Release 或另一套离线主机；浏览器结果限定于实际组件，不提升完整平台会话验收结论。
