#!/usr/bin/env bash
# Copy the canonical shared control layer into every plugin that vendors it.
# The marketplace ships whole plugin dirs, so each plugin carries its own copy
# of shared/managed-gateway.mjs (as impl/vendor/managed-gateway.js); the copies
# must never drift. Run after editing the shared module.
#   ./tools/vendor-shared.sh            refresh every plugin that has impl/vendor/
#   ./tools/vendor-shared.sh <name>...  refresh only the named plugins
# sync-plugin.sh passes the synced plugin; release-plugin.sh verifies the copies.
set -euo pipefail
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$REPO_DIR/shared/managed-gateway.mjs"
[ -f "$SRC" ] || { echo "missing $SRC" >&2; exit 1; }
DESTS=()
if [ $# -gt 0 ]; then
  for n in "$@"; do DESTS+=("$REPO_DIR/plugins/$n/impl/vendor"); done
else
  while IFS= read -r d; do DESTS+=("$d"); done \
    < <(find "$REPO_DIR/plugins" -type d -path "*/impl/vendor" | sort)
fi
if [ "${#DESTS[@]}" -eq 0 ]; then echo "no vendoring plugins found"; exit 0; fi
for d in "${DESTS[@]}"; do
  mkdir -p "$d"
  cp "$SRC" "$d/managed-gateway.js"
done
echo "vendored shared/managed-gateway.mjs -> ${#DESTS[@]} plugin(s)"
