# 使用 Docker 内置 BuildKit frontend，离线构建无需额外拉取 Dockerfile 镜像。
# 源码由 build-image.sh 以固定提交生成，并通过 BuildKit named context 提供。
# Dockerfile 不从本仓库复制或隐式获取 DSH Runtime。
ARG DSH_NODE_BASE
FROM ${DSH_NODE_BASE} AS build

ARG DSH_CLIENT_COMMIT_HASH
ARG DSH_LOCK_SHA256
ARG DSH_CLI_VERSION
ARG DSH_PACKAGE_MANAGER
# 下载源由统一环境入口选择并通过 build-image.sh 传入两个阶段。
ARG DSH_APT_MIRROR
ARG DSH_NPM_REGISTRY
ARG TARGETARCH
ENV COREPACK_HOME=/opt/corepack

# 基础镜像使用 Debian HTTP 源与 debian-archive-keyring 签名验证；
# HTTPS 的 CA 引导问题不通过忽略 apt 索引错误规避。
COPY apt-mirror.sh /opt/dsh-adapter/apt-mirror.sh
RUN --mount=type=cache,id=hep-apt-deb-bookworm-${TARGETARCH},target=/var/cache/hep-apt-archives,sharing=locked \
    sh /opt/dsh-adapter/apt-mirror.sh "$DSH_APT_MIRROR" ca-certificates build-essential musl-tools \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/dsh
COPY --from=dsh_source / /opt/dsh
ENV NODE_USE_ENV_PROXY=1

# corepack 下载包管理器、pnpm 解析依赖都走同一个 registry；
# 依赖仍按 pnpm-lock.yaml 的完整性摘要校验，换源不改变锁定内容。
RUN --mount=type=cache,id=dsh-pnpm-store,target=/root/.local/share/pnpm/store,sharing=shared \
    test -n "$DSH_CLIENT_COMMIT_HASH" \
    && test -n "$DSH_LOCK_SHA256" \
    && test -n "$DSH_CLI_VERSION" \
    && test -n "$DSH_PACKAGE_MANAGER" \
    && test -n "$DSH_NPM_REGISTRY" \
    && test "$(sha256sum pnpm-lock.yaml | cut -d ' ' -f 1)" = "$DSH_LOCK_SHA256" \
    && test "$(node -p 'require("./package.json").version')" = "$DSH_CLI_VERSION" \
    && corepack enable \
    && COREPACK_NPM_REGISTRY="$DSH_NPM_REGISTRY" corepack prepare "$DSH_PACKAGE_MANAGER" --activate \
    && printf 'registry=%s\n' "$DSH_NPM_REGISTRY" > .npmrc \
    && test "$(pnpm config get registry | sed 's:/$::')" = "${DSH_NPM_REGISTRY%/}" \
    && pnpm install --frozen-lockfile --prefer-offline \
    # 原生 artifacts 范围保留全部产物编译与打包；测试及脚本的聚合检查由独立验证执行。
    && DSH_GATE_CONCURRENCY=1 DSH_CLIENT_COMMIT_HASH="$DSH_CLIENT_COMMIT_HASH" pnpm run build --scope artifacts \
    && test -s apps/cli/lib/bin.js \
    && rm -rf /opt/dsh/.git /opt/dsh/.npmrc

# 原生 MCP 客户端的服务端测试依赖只用于构建工作区，不随 Runtime 交付。
RUN --mount=type=bind,source=omit-dsh-mcp-test-deps.mjs,target=/tmp/omit-dsh-mcp-test-deps.mjs \
    node /tmp/omit-dsh-mcp-test-deps.mjs /opt/dsh

ARG DSH_NODE_BASE
FROM ${DSH_NODE_BASE} AS runtime-common

ENV COREPACK_HOME=/opt/corepack
COPY --from=build --chown=node:node /opt/corepack /opt/corepack
COPY --chmod=0755 dsh-cli.sh /usr/local/bin/dsh

# 两种 Runtime 均支持中文报告、Python 和时区数据。
ARG DSH_APT_MIRROR
ARG DSH_NPM_REGISTRY
ARG DSH_PIP_INDEX_URL
ARG PIP_NO_INDEX
ARG TARGETARCH
COPY apt-mirror.sh /opt/dsh-adapter/apt-mirror.sh
RUN --mount=type=cache,id=hep-apt-deb-bookworm-${TARGETARCH},target=/var/cache/hep-apt-archives,sharing=locked \
    sh /opt/dsh-adapter/apt-mirror.sh "$DSH_APT_MIRROR" fontconfig fonts-noto-cjk python3 python3-venv tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && fc-cache -f \
    && fc-match -f '%{family}\n' 'sans-serif:lang=zh-cn' | grep -Eq 'Noto.*CJK'

# 平台开发适配器仍可 bind 挂载；独立运行的通用适配器和依赖属于共享标准镜像。
COPY --from=standalone_runtime / /opt/dsh-standalone/
# BuildKit 保留宿主暂存权限。只读运行文件须对镜像内的非 root 用户可读。
RUN --mount=type=cache,id=hep-apt-deb-bookworm-${TARGETARCH},target=/var/cache/hep-apt-archives,sharing=locked \
    --mount=type=cache,id=hep-npm-${TARGETARCH},target=/var/cache/hep-npm \
    --mount=type=cache,id=hep-pip-${TARGETARCH},target=/var/cache/hep-pip \
    chmod -R a+rX /opt/dsh-standalone \
    && cd /opt/dsh-standalone/dependencies \
    && test -n "$DSH_NPM_REGISTRY" && test -n "$DSH_PIP_INDEX_URL" \
    # ARM64 原生依赖不保证提供预编译产物，必须能从锁定源码编译。
    && sh /opt/dsh-adapter/apt-mirror.sh "$DSH_APT_MIRROR" build-essential \
    && npm ci --omit=dev --registry="$DSH_NPM_REGISTRY" --cache /var/cache/hep-npm --prefer-offline \
    && python3 -m venv /opt/dsh-standalone/python-env \
    && /opt/dsh-standalone/python-env/bin/pip install --index-url "$DSH_PIP_INDEX_URL" --cache-dir /var/cache/hep-pip --require-hashes -r requirements.txt \
    && ln -s dependencies/node_modules /opt/dsh-standalone/node_modules \
    && mkdir -p /opt/harness-model-runtime \
    && ln -s /opt/dsh-standalone/model-binding-runtime.js /opt/harness-model-runtime/model-binding-runtime.mjs \
    && apt-get purge -y --auto-remove build-essential \
    && rm -rf /var/lib/apt/lists/* /opt/dsh-adapter /root/.cache/node-gyp
ENV PATH=/opt/dsh-standalone/python-env/bin:${PATH}
# 平台实例通过只读卷装载 /opt/dsh-adapter；独立实例使用镜像内的通用适配器。
RUN mkdir -p /opt/dsh-adapter \
      /var/lib/dsh/profiles/node_modules \
      /var/lib/dsh/profiles/web/node_modules \
      /var/lib/dsh/profiles/web/.dsh-module-fallback/node_modules \
      /var/lib/dsh/node_modules /work/harness/workspace \
    && chown -R node:node /var/lib/dsh /work/harness \
    && ln -s /var/lib/dsh/profiles/node_modules /node_modules \
    && corepack enable

ENV HOME=/var/lib/dsh DSH_HOME=/var/lib/dsh XDG_CACHE_HOME=/var/lib/dsh/.cache
WORKDIR /work/harness/workspace
USER node
ENTRYPOINT ["node", "/opt/dsh/apps/cli/lib/bin.js"]

FROM runtime-common AS managed
LABEL io.hep.runtime-role=managed
# 只读消费上游原生完整构建。目标首次写入时略过验证过的开发依赖实体和入口。
USER root
RUN --mount=type=bind,from=build,source=/opt/dsh,target=/dsh-build,ro \
    --mount=type=bind,source=managed-dsh-projection.mts,target=/tmp/managed-dsh-projection.mts,ro \
    node /tmp/managed-dsh-projection.mts /dsh-build /opt/dsh \
    && chown -hR node:node /opt/dsh
USER node
RUN cd /opt/dsh/apps/web && node --input-type=module -e "await import('fflate')"

FROM runtime-common AS standalone
LABEL io.hep.runtime-role=standalone
COPY --from=build --chown=node:node /opt/dsh /opt/dsh
USER root
COPY apt-mirror.sh /tmp/hep-apt-mirror.sh
RUN --mount=type=cache,id=hep-apt-deb-bookworm-${TARGETARCH},target=/var/cache/hep-apt-archives,sharing=locked \
    sh /tmp/hep-apt-mirror.sh "$DSH_APT_MIRROR" chromium \
    && rm -rf /var/lib/apt/lists/* /tmp/hep-apt-mirror.sh \
    && cd /opt/dsh/apps/web \
    && node --input-type=module -e "await import('fflate'); await import('playwright')" \
    && chromium --version >/dev/null
USER node
