#!/bin/sh
# Starts a throwaway Lightleaf for the browser tests: an emptied data directory (one per port,
# reused by the next run, so stopped servers leave nothing else behind) and two accounts.
set -eu
BIN=${LIGHTLEAF_BIN:-../target/debug/lightleaf}
PORT=${E2E_PORT:-18181}
DATA="${TMPDIR:-/tmp}/lightleaf-e2e-$PORT"
rm -rf "$DATA"
mkdir -p "$DATA"
export LIGHTLEAF_DATA="$DATA"
export LIGHTLEAF_BIND="127.0.0.1:$PORT"
export LIGHTLEAF_COMPILES_PER_MINUTE=1000
echo 'adminpass123' | "$BIN" user add admin@e2e.test --admin --name Admin --password-stdin >/dev/null
echo 'alicepass123' | "$BIN" user add alice@e2e.test --name Alice --password-stdin >/dev/null
exec "$BIN"
