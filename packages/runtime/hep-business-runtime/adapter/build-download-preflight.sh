#!/usr/bin/env bash
set -euo pipefail

probe_context=$1
probe_source=$2
probe_platform=$3
probe_network=$4
probe_base=$5
probe_registry=$6
probe_pip_index=$7
probe_tools=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
probe_stage=$(mktemp -d "$(dirname -- "$probe_context")/download-probe.XXXXXXXX")
trap 'rm -rf -- "$probe_stage"' EXIT
cp -- "$probe_tools/build-download-preflight.mts" "$probe_context/apt-snapshot.sources" \
  "$probe_context/standalone-deps/package-lock.json" "$probe_context/standalone-deps/requirements.txt" \
  "$probe_source/pnpm-lock.yaml" "$probe_stage/"
docker buildx build --progress plain --no-cache --platform "$probe_platform" --network "$probe_network" \
  --output type=cacheonly \
  --build-arg "DSH_NODE_BASE=$probe_base" --build-arg "DSH_NPM_REGISTRY=$probe_registry" \
  --build-arg "DSH_PIP_INDEX_URL=$probe_pip_index" --build-arg "PIP_NO_INDEX=${PIP_NO_INDEX:-}" \
  --build-arg http_proxy --build-arg https_proxy --build-arg no_proxy \
  --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY -f - "$probe_stage" <<'DOCKERFILE'
ARG DSH_NODE_BASE
FROM ${DSH_NODE_BASE}
ARG DSH_NPM_REGISTRY
ARG DSH_PIP_INDEX_URL
ARG PIP_NO_INDEX
COPY . /tmp/runtime-downloads/
RUN NODE_USE_ENV_PROXY=1 node /tmp/runtime-downloads/build-download-preflight.mts
DOCKERFILE
