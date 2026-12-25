#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT_DIR/dist}"
mkdir -p "$OUT_DIR"

DOCKER_BUILDKIT=1 docker build \
    --target export \
    --output "type=local,dest=$OUT_DIR" \
    "$ROOT_DIR"

chmod 755 "$OUT_DIR/dropbearmulti"
ls -lh "$OUT_DIR/dropbearmulti"
file "$OUT_DIR/dropbearmulti" || true
