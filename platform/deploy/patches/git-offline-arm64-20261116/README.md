# ARM64 平台 Git 离线补丁

本目录保存 `hep-platform-git-patch-arm64-20261116.zip` 的应用脚本和补丁元数据。运行时使用完整离线 ZIP；ZIP 还包含 `payload/git.tar.gz`、组件许可证及 `SHA256SUMS`，这些生成资源不提交到 Git。应用脚本与已验证 ZIP 中的版本一致。

修复安装介质中 Git 启动脚本被当作二进制再次打包、导致仓库 bundle 读取失败的问题。随包包含完整 Git 2.39.5、辅助程序和非 glibc 动态库，不需要访问网络或原打包工作区。目标平台包或已安装平台提供 Node。

支持 Linux ARM64，已在 openEuler 24.03 ARM64 验证。Git 继续使用目标系统 glibc；若其他发行版缺少所需加载器或库版本，补丁在替换前运行检查并报告原始错误。不可用于 AMD64。

解压此补丁 ZIP 后进入其中目录。以下三种方式任选一种，所有路径均可自定义，支持空格和中文。

## 尚未解压原平台 ZIP

```bash
bash ./apply.sh \
  --archive /mnt/packages/harness-engineering-platform-arm64.zip \
  --output /srv/hep-install-media
```

输出目录必须为空，且磁盘要能容纳完整平台包的解压内容。原 ZIP 保留，不生成新平台包。

## 已解压原平台包

```bash
bash ./apply.sh --media /srv/hep-install-media
```

参数是包含 `install/manifest.json` 的目录。补丁同步更新清单中的 Git 文件摘要和权限，其他制品不变。

然后使用原平台一键安装器，并按部署环境指定实际目录、地址和端口：

```bash
bash /srv/hep-install-media/install/install.sh \
  --prefix /srv/hep-lab/harness-engineering-platform \
  --data-root /srv/hep-lab/manager-workspace/harness-engineering-platform-data \
  --host 192.168.1.20 --port 18120 --gateway-port 53106
```

若原安装已完成并启动，仅最后的自启动步骤失败，保留安装目录，使用下面的已安装模式；不要向同一非空目录重新安装。

## 平台已经安装

```bash
bash ./apply.sh --installation /srv/hep-lab/harness-engineering-platform
```

参数是包含 `runtime/`、`platform/` 和 `.hep/state/installation.json` 的程序根目录，不是五仓工作区根目录。补丁替换 `runtime/git` 并更新安装来源清单，无需重启。不会修改数据仓、HOME、会话、端口、模型配置或 Runtime 镜像。

## 备份与回退

补丁在目标目录的同级隐藏目录中保存原 Git、原清单、回执和 `rollback.sh`。应用完成后会打印准确路径。需要回退时：

```bash
bash /补丁输出的备份路径/rollback.sh
```

替换前检查 Git 的版本、ARM64 二进制以及 init、commit、bundle、clone；修补安装介质时还读取随包仓库 bundle。失败会打印具体执行错误，替换过程失败时自动恢复原 Git 和清单。

本补丁只处理 Git 离线资源，不修改自启动、系统依赖、标准 Runtime 镜像及其构建指纹。
