# 在本机架构的锁定 Node 底座上读写指定架构的 BuildKit 缓存。
ARG DSH_NODE_BASE=scratch
FROM ${DSH_NODE_BASE} AS transfer-base
ARG HEP_CACHE_ARCH
ARG HEP_CACHE_TRANSFER_ID
COPY apt-cache-transfer.sh /usr/local/bin/apt-cache-transfer.sh

FROM transfer-base AS collect-cache
RUN --network=none --mount=type=cache,id=hep-apt-deb-bookworm-${HEP_CACHE_ARCH},target=/var/cache/hep-apt-archives,sharing=locked,ro \
    sh /usr/local/bin/apt-cache-transfer.sh export "$HEP_CACHE_ARCH" "$HEP_CACHE_TRANSFER_ID"

FROM scratch AS export-cache
COPY --from=collect-cache /out/ /

FROM transfer-base AS import-cache
RUN --network=none --mount=type=cache,id=hep-apt-deb-bookworm-${HEP_CACHE_ARCH},target=/var/cache/hep-apt-archives,sharing=locked \
    --mount=type=bind,from=apt_cache_input,target=/input,ro \
    sh /usr/local/bin/apt-cache-transfer.sh import "$HEP_CACHE_ARCH" "$HEP_CACHE_TRANSFER_ID"
