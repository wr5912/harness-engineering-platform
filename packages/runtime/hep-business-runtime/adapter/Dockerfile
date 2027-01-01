# 唯一标准 Runtime 为锁定的 DSH 安装与运行依赖提供基础。
ARG DSH_NODE_BASE
FROM ${DSH_NODE_BASE} AS build

ARG DSH_CLIENT_COMMIT_HASH
ARG DSH_LOCK_SHA256
ARG DSH_CLI_VERSION
ARG DSH_PACKAGE_MANAGER
ARG DSH_NPM_REGISTRY
ENV COREPACK_HOME=/opt/corepack

ARG TARGETARCH
COPY apt-snapshot.sources /etc/apt/sources.list.d/debian.sources
RUN --mount=type=bind,source=apt-snapshot.sha256,target=/tmp/debian.sha256,ro \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    --mount=type=cache,id=hep-apt-deb-bookworm-${TARGETARCH},target=/var/cache/hep-apt-archives,sharing=locked \
    apt-get -o APT::Update::Error-Mode=any -o Acquire::Retries=1 -o Acquire::http::Timeout=60 update \
    && (cd /var/lib/apt/lists && sha256sum -c /tmp/debian.sha256) \
    && apt-get -o Dir::Cache::archives=/var/cache/hep-apt-archives -o Acquire::Retries=1 -o Acquire::http::Timeout=60 \
      install -y --no-install-recommends ca-certificates build-essential musl-tools

WORKDIR /opt/dsh
COPY --from=dsh_source / /opt/dsh
ENV NODE_USE_ENV_PROXY=1

RUN --mount=type=cache,id=dsh-pnpm-store,target=/root/.local/share/pnpm/store,sharing=shared \
    umask 022 \
    && test -n "$DSH_CLIENT_COMMIT_HASH" \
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
    && pnpm install --frozen-lockfile \
    && DSH_GATE_CONCURRENCY=1 DSH_CLIENT_COMMIT_HASH="$DSH_CLIENT_COMMIT_HASH" pnpm run build --scope artifacts \
    && test -s apps/cli/lib/bin.js \
    && rm -rf /opt/dsh/.npmrc

RUN --mount=type=bind,source=omit-dsh-mcp-test-deps.mts,target=/tmp/omit-dsh-mcp-test-deps.mts,ro \
    node /tmp/omit-dsh-mcp-test-deps.mts /opt/dsh

FROM build AS native-system
RUN pnpm --dir native/system run build:native

FROM ${DSH_NODE_BASE} AS runtime

ARG DSH_NPM_REGISTRY
ARG DSH_PIP_INDEX_URL
ARG PIP_NO_INDEX
ENV COREPACK_HOME=/opt/corepack
COPY --from=build --chown=node:node /opt/corepack /opt/corepack
COPY --from=build --chown=node:node /opt/dsh /opt/dsh
COPY --chmod=0755 dsh-cli.sh /usr/local/bin/dsh
ARG TARGETARCH
COPY apt-snapshot.sources /etc/apt/sources.list.d/debian.sources
COPY standalone-deps/package.json standalone-deps/package-lock.json standalone-deps/requirements.txt /opt/dsh-standalone/dependencies/

# Chromium 供有浏览器能力的业务使用。托管和独立以相同依赖闭包运行。
RUN --mount=type=bind,source=apt-snapshot.sha256,target=/tmp/debian.sha256,ro \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    --mount=type=cache,id=hep-apt-deb-bookworm-${TARGETARCH},target=/var/cache/hep-apt-archives,sharing=locked \
    apt-get -o APT::Update::Error-Mode=any -o Acquire::Retries=1 -o Acquire::http::Timeout=60 update \
    && (cd /var/lib/apt/lists && sha256sum -c /tmp/debian.sha256) \
    && apt-get -o Dir::Cache::archives=/var/cache/hep-apt-archives -o Acquire::Retries=1 -o Acquire::http::Timeout=60 \
      install -y --no-install-recommends \
      ca-certificates chromium fontconfig fonts-noto-cjk python3 python3-venv tzdata build-essential \
    && fc-cache -f \
    && fc-match -f '%{family}\n' 'sans-serif:lang=zh-cn' | grep -Eq 'Noto.*CJK' \
    && cd /opt/dsh-standalone/dependencies \
    && umask 022 \
    && npm ci --omit=dev --registry="$DSH_NPM_REGISTRY" \
    && python3 -m venv /opt/dsh-standalone/python-env \
    && /opt/dsh-standalone/python-env/bin/pip install --index-url "$DSH_PIP_INDEX_URL" --no-cache-dir --require-hashes -r requirements.txt \
    && ln -s dependencies/node_modules /opt/dsh-standalone/node_modules \
    && apt-get purge -y --auto-remove build-essential \
    && rm -rf /root/.npm /root/.cache/node-gyp \
    && cd /opt/dsh/apps/web \
    && node --input-type=module -e "await import('fflate'); await import('playwright')" \
    && chromium --version >/dev/null

ENV PATH=/opt/dsh-standalone/python-env/bin:$PATH
RUN mkdir -p /opt/dsh-adapter /opt/harness-model-runtime /opt/dsh-standalone/adapter \
      /var/lib/dsh/profiles/node_modules \
      /var/lib/dsh/profiles/web/node_modules \
      /var/lib/dsh/profiles/web/.dsh-module-fallback/node_modules \
      /var/lib/dsh/node_modules /work/harness/workspace \
    && chown -R node:node /var/lib/dsh /work/harness \
    && ln -s /var/lib/dsh/profiles/node_modules /node_modules \
    && corepack enable

COPY --from=native-system --chown=node:node /opt/dsh/native/system/packages /opt/dsh/native/system/packages
ENV HOME=/var/lib/dsh DSH_HOME=/var/lib/dsh XDG_CACHE_HOME=/var/lib/dsh/.cache
WORKDIR /work/harness/workspace
# 托管与独立安装沿用宿主 UID，安装文件须可由镜像默认身份以外的用户读取。
USER 1001:1001
RUN --mount=type=bind,source=dsh-native-prebuilds.mjs,target=/tmp/dsh-native-prebuilds.mjs,ro \
    node --input-type=module -e "import { assertDshNativePrebuilds } from '/tmp/dsh-native-prebuilds.mjs'; assertDshNativePrebuilds('/opt/dsh', process.arch, { load: true })" \
    && test -r /opt/dsh/package.json && test -r /opt/dsh/apps/cli/package.json \
    && node -e "require('node:module').createRequire('/opt/dsh/apps/cli/package.json')('semver')" \
    && node /opt/dsh/apps/cli/lib/bin.js --version \
    && cd /opt/dsh-standalone/dependencies \
    && test -r package.json && test -r package-lock.json && test -r requirements.txt
USER node
ENTRYPOINT ["node", "/opt/dsh/apps/cli/lib/bin.js"]
