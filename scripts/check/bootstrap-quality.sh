#!/usr/bin/env bash
set -euo pipefail

check_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
. "$check_dir/../../packages/tooling/hep-deploy/platform-support/tool-env.sh"
hep_command_storage "$HEP_ROOT"
quality_venv="$HEP_PROGRAM_LOCAL/check-tools/quality"
requirements=(-r "$check_dir/quality-requirements.txt")
if command -v uv >/dev/null; then
  if [ ! -x "$quality_venv/bin/python" ]; then uv venv --python "$HEP_PYTHON" "$quality_venv"; fi
  uv pip install --python "$quality_venv/bin/python" "${requirements[@]}" "$@"
else
  if [ ! -x "$quality_venv/bin/python" ]; then "$HEP_PYTHON" -m venv "$quality_venv"; fi
  "$quality_venv/bin/python" -m pip install "${requirements[@]}" "$@"
fi
"$quality_venv/bin/ruff" --version
"$quality_venv/bin/vulture" --version
