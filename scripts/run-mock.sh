#!/usr/bin/env bash
# LocalLink mock demo launcher (bash / git-bash / WSL).
# Pass-through args: --no-agent --port 8200 --fresh --no-open
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/run-mock.mjs "$@"
