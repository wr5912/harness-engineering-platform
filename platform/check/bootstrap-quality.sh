#!/usr/bin/env bash
set -euo pipefail

check_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
. "$check_dir/../tool-env.sh"
quality_venv="$HEP_PROGRAM_LOCAL/check-tools/quality"
if command -v uv >/dev/null; then
  if [ ! -x "$quality_venv/bin/python" ]; then uv venv --python "$HEP_PYTHON" "$quality_venv"; fi
  uv pip install --python "$quality_venv/bin/python" -r "$check_dir/quality-requirements.txt" "$@"
else
  if [ ! -x "$quality_venv/bin/python" ]; then "$HEP_PYTHON" -m venv "$quality_venv"; fi
  "$quality_venv/bin/python" -m pip install -r "$check_dir/quality-requirements.txt" "$@"
fi
"$quality_venv/bin/ruff" --version
"$quality_venv/bin/vulture" --version
