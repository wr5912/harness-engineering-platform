#!/usr/bin/env bash
set -euo pipefail

check_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
. "$check_dir/../tool-env.sh"
quality_venv="$HEP_PROGRAM_LOCAL/check-tools/quality"
requirements=(-r "$check_dir/quality-requirements.txt")
if [ -n "${HARNESS_ASSET_ROOT:-}" ] || [ -n "${HARNESS_BUSINESS_AGENTS_ROOT:-}" ]; then
  business_root=$("$HEP_NODE" --input-type=module -e '
    import { pathToFileURL } from "node:url"
    const { businessAgentsRoot } = await import(pathToFileURL(process.argv[1]))
    process.stdout.write(businessAgentsRoot(process.argv[2]))
  ' "$HEP_ROOT/platform/plugin/src/workspace.ts" "${HARNESS_ASSET_ROOT:-}")
  if [ -f "$business_root/tools/requirements-check.txt" ]; then
    requirements+=(-r "$business_root/tools/requirements-check.txt")
  fi
fi
if command -v uv >/dev/null; then
  if [ ! -x "$quality_venv/bin/python" ]; then uv venv --python "$HEP_PYTHON" "$quality_venv"; fi
  uv pip install --python "$quality_venv/bin/python" "${requirements[@]}" "$@"
else
  if [ ! -x "$quality_venv/bin/python" ]; then "$HEP_PYTHON" -m venv "$quality_venv"; fi
  "$quality_venv/bin/python" -m pip install "${requirements[@]}" "$@"
fi
"$quality_venv/bin/ruff" --version
"$quality_venv/bin/vulture" --version
