# 平台故障排查 FAQ

从浏览器网络面板或平台回执里找出失败的请求、HTTP 状态码和响应正文，再按症状查阅对应条目。本页随完整平台包提供，离线可读。

- [门户 iframe 能打开，进入语音模式返回 403](#portal-voice-403)
- [自动化任务提示未能核对会话归属](#schedule-ownership)

<a id="portal-voice-403"></a>

## 门户 iframe 能打开，进入语音模式返回 403

**怎么确认？** 在门户页面打开浏览器开发者工具的「网络」面板，点击进入语音模式。找到 `POST /agents/<agent-id>/instances/<instance-id>/voice-mode/toggle`。如果状态为 `403` 且响应正文为 `{"error":"cross-origin request denied"}`，就是语音插件的同源校验拒绝了请求。它在读取会话参数之前执行，因此先排查门户来源和反向代理。匿名实例通过门户打开页面时可以回退到直连来源，所以页面能打开是符合这一故障表现的。

**怎么修复？**

1. 在业务网关所在主机打开 `hep-lab/manager-workspace/harness-engineering-platform-data/config/business-access.json`。独立安装使用 `<实际数据根>/config/business-access.json`。若目录不明确，用 `<程序安装目录>/packages/tooling/hep-deploy/platform-support/dsh-platform status --json` 查看运行中的 `dataRoot`。五仓工作区的程序入口为 `hep-lab/harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-platform`。
2. 在已有的 `gateway` 对象中添加或修正 `proxyOrigin`，填入浏览器地址栏里的门户来源。只填协议、主机和非默认端口。例如门户页面为 `https://172.16.138.232:18060/iframe/1` 时，填写 `"proxyOrigin": "https://172.16.138.232:18060"`。`gateway.publicOrigin` 继续使用业务网关的直连来源，本例为 `http://172.16.138.228:53106`。门户来源缺失或不匹配时，匿名请求会用直连来源重建 `X-Forwarded-Host`，与浏览器 `Origin` 的主机和端口不符。
3. 核对门户路由保留 `/agents/<agent-id>/instances/<instance-id>/` 路径和 `Host`，覆盖写入固定的 `X-Forwarded-Proto` 与代理凭据头。核对网关配置中的代理源 IP、凭据文件和门户公开来源。[受信代理配置](platform-design/02_系统架构与部署设计.md#business-access-architecture)
4. 用 `<程序安装目录>/packages/tooling/hep-deploy/platform-support/dsh-platform restart` 重启同一个平台，再用 `<程序安装目录>/packages/tooling/hep-deploy/platform-support/dsh-platform status --json` 确认恢复运行。五仓工作区从 `hep-lab/` 的上一级目录可执行 `hep-lab/harness-engineering-platform/packages/tooling/hep-deploy/platform-support/dsh-platform restart`。

**怎么确认恢复？** 刷新门户 iframe，打开一个会话，再次点击进入语音模式。检查 `/voice-mode/toggle` 的响应，然后确认页面实际进入语音模式。若仍返回相同的 403，核对失败请求的浏览器 `Origin`、重启实例所用的数据根，以及门户实际转发的 `Host` 和 `X-Forwarded-Proto`。若接口已成功但语音仍不可用，继续核对门户页面的麦克风权限和语音服务状态。

如果通过同一浏览器入口对 `/voice-mode/toggle` 发送空 JSON `{}` 做诊断，`400` 和 `{"error":"sessionId required"}` 表示请求已经通过同源检查并到达参数校验。这个请求不会启动语音会话。

相关说明见[业务统一网关来源配置](platform-design/02_系统架构与部署设计.md#business-access-architecture)。

<a id="schedule-ownership"></a>

## 自动化任务提示未能核对会话归属

在业务实例日志和平台网关日志中查找 `[business-schedule]`，用同一个 `request` 关联请求。记录包含 `phase`、`stage`、`outcome`、`cause` 和 `elapsed_ms`，不包含任务内容、会话身份材料或异常正文。

- `session-sync`：实例等待同步、网关接收会话观察。`shared-sync` 表示复用了正在进行的同步，不是另发了一次请求。
- `ownership-save`：网关保存会话归属。`step=check:saved` 表示本次确认中的保存完成；`step=check:unchanged` 表示无需重写。后台保存的 `step` 以 `background:` 开头。
- `ownership-confirm`：`kind=check` 是创建前检查，`kind=register` 是原生任务保存后的登记，`kind=admit` 是到期请求的执行确认。网关 `step`、`stages_ms` 指向具体步骤；创建前确认的总耗时已包含同步保存子步骤，不要再相加。

若提示原生任务已保存、登记未确认，先在「自动化任务」回读，不要重新提交创建。排障验证使用隔离实例和无业务动作的一次性测试任务。
