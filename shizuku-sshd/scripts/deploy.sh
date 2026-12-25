#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${ROOT_DIR}/dist/dropbearmulti"
SERIAL=""
IMPORT_TERMUX=0
PUBKEYS=()

usage() {
    cat <<'EOF'
Usage: deploy.sh [--serial <adb-serial>] [--bin <path>] [--pubkey <file>]... [--import-termux-keys]

Deploys dropbearmulti, start.sh, stop.sh, and authorized_keys to /data/local/tmp/shizuku-sshd
via ADB, starts the daemon, and prints the ed25519 host key fingerprint.
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --serial|-s)
            SERIAL="$2"
            shift 2
            ;;
        --bin)
            BIN="$2"
            shift 2
            ;;
        --pubkey|-k)
            PUBKEYS+=("$2")
            shift 2
            ;;
        --import-termux-keys)
            IMPORT_TERMUX=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

if [ ! -f "$BIN" ]; then
    echo "Binary not found: $BIN (run ./scripts/build.sh first)" >&2
    exit 1
fi

if [ ${#PUBKEYS[@]} -eq 0 ] && [ "$IMPORT_TERMUX" -eq 0 ]; then
    echo "Provide at least one --pubkey <file> or --import-termux-keys" >&2
    exit 2
fi

ADB=(adb)
[ -n "$SERIAL" ] && ADB+=(-s "$SERIAL")

REMOTE_DIR="/data/local/tmp/shizuku-sshd"

"${ADB[@]}" shell "mkdir -p '$REMOTE_DIR/.ssh' && chmod 700 '$REMOTE_DIR' '$REMOTE_DIR/.ssh'"
"${ADB[@]}" shell "[ -x '$REMOTE_DIR/stop.sh' ] && '$REMOTE_DIR/stop.sh' || true"

"${ADB[@]}" push "$BIN" "$REMOTE_DIR/dropbearmulti"
"${ADB[@]}" push "$ROOT_DIR/device/start.sh" "$REMOTE_DIR/start.sh"
"${ADB[@]}" push "$ROOT_DIR/device/stop.sh" "$REMOTE_DIR/stop.sh"

TMP_KEYS="$(mktemp)"
trap 'rm -f "$TMP_KEYS"' EXIT

if [ "$IMPORT_TERMUX" -eq 1 ]; then
    "${ADB[@]}" shell "run-as com.termux cat /data/data/com.termux/files/home/.ssh/authorized_keys 2>/dev/null || true" \
        | tr -d '\r' >> "$TMP_KEYS"
fi

for keyfile in "${PUBKEYS[@]}"; do
    if [ ! -f "$keyfile" ]; then
        echo "Public key file not found: $keyfile" >&2
        exit 1
    fi
    cat "$keyfile" >> "$TMP_KEYS"
    printf '\n' >> "$TMP_KEYS"
done

DEDUP_KEYS="$(mktemp)"
trap 'rm -f "$TMP_KEYS" "$DEDUP_KEYS"' EXIT
awk 'NF && !seen[$0]++' "$TMP_KEYS" > "$DEDUP_KEYS"

if [ ! -s "$DEDUP_KEYS" ]; then
    echo "Resulting authorized_keys is empty; aborting." >&2
    exit 1
fi

"${ADB[@]}" push "$DEDUP_KEYS" "$REMOTE_DIR/.ssh/authorized_keys"

"${ADB[@]}" shell "
  cd '$REMOTE_DIR'
  chmod 700 dropbearmulti start.sh stop.sh
  chmod 600 .ssh/authorized_keys
  ln -sf dropbearmulti dropbear
  ln -sf dropbearmulti dropbearkey
  ln -sf dropbearmulti scp
  ./start.sh
  ./dropbearkey -y -f host_ed25519_key | grep -E '^(ssh-ed25519|Fingerprint):' || true
"
