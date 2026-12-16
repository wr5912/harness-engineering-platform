#!/usr/bin/env bash
set -euo pipefail
PROGRAM_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../../../.." && pwd -P)
exec "$PROGRAM_ROOT/scripts/test/run" "$@"
