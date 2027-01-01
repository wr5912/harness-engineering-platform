# DSH API 与升级

应用 CLI 负责命令参数和回执。部署工具共用公开 API 检查、插件类型映射与候选来源维护。来源锁由 H01 的公开合同读取。

标准 Runtime 调用 Docker 前通过 `hep dsh check-runtime-api` 核对锁定声明和平台源码。候选交付的 `C-EXT-02` 同时检查平台与实际业务插件。在集成工作区运行 `tools/hep-lab platform dsh check` 可复核类型结果，程序仓单独运行时用 `packages/tooling/hep-deploy/platform-support/hep dsh check --business-root <业务仓>`。

声明默认从锁定版 `.hep/toolchain/installed/dsh` 或对应架构的离线平台资产读取。构建机可设置 `HEP_DSH_DECLARATIONS_ROOT`，CLI 预演可显式指定 `--declarations`。声明目录包括原生 `package.json`、`pnpm-lock.yaml` 和已生成声明的 DSH 工作区包。候选源码可在验证目录按上游锁执行 `pnpm install --frozen-lockfile`，再执行 DSH 自带的 `pnpm run build --scope typecheck`。

```bash
tools/hep-lab platform dsh upgrade --to <TAG> --declarations <候选声明目录> --dry-run > upgrade.json
tools/hep-lab platform dsh upgrade --to <TAG> --declarations <候选声明目录> --stage-lock <候选锁新路径>
```

预演优先读取官方锁中的仓库。离线时使用 `--source <含目标标签的 DSH Git 仓库>`。候选声明有类型问题时输出插件路径、行号与 TypeScript 诊断。

在验证分支按目标环境生成 AMD64 和 ARM64 镜像原件。通过 `tools/hep-lab runtime build --environment <环境> --directory <目录> --declarations <候选声明目录>` 将同一版声明交给构建前的 API 检查。通过镜像内装载、`tools/hep-lab workspace test node` 与 `tools/hep-lab workspace test resilience` 后再提交锁。切换前记录上一版通过验证的镜像身份，供覆盖安装回滚使用。

```bash
tools/hep-lab platform dsh rollback --from upgrade.json
tools/hep-lab platform dsh rollback --from upgrade.json --apply
```

回滚校验当前锁与预演回执的候选身份相同。`--apply` 恢复上一份来源锁。镜像选择和进程状态由现有安装升级流程操作与核验。
