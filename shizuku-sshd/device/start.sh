#!/system/bin/sh
set -eu

DIR="/data/local/tmp/shizuku-sshd"
[ -f "$DIR/config.env" ] && . "$DIR/config.env"

PORT="${PORT:-2222}"
BIND="${BIND:-}"
LISTEN="${BIND:+${BIND}:}${PORT}"
PIDFILE="$DIR/dropbear.pid"
HOSTKEY="$DIR/host_ed25519_key"
LOGFILE="$DIR/dropbear.log"

export HOME="$DIR"
export SHIZUKU_SSH_USER="${SHIZUKU_SSH_USER:-shell}"

chmod 700 "$DIR" 2>/dev/null || true
[ -d "$DIR/.ssh" ] && chmod 700 "$DIR/.ssh" 2>/dev/null || true
[ -f "$DIR/.ssh/authorized_keys" ] && chmod 600 "$DIR/.ssh/authorized_keys" 2>/dev/null || true

if [ -f "$PIDFILE" ]; then
    OLD_PID="$(cat "$PIDFILE" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && [ -d "/proc/$OLD_PID" ]; then
        if grep -qa "dropbear" "/proc/$OLD_PID/cmdline" 2>/dev/null; then
            echo "shizuku-sshd already running (pid $OLD_PID, listen $LISTEN)"
            exit 0
        fi
    fi
    rm -f "$PIDFILE"
fi

if [ ! -f "$HOSTKEY" ]; then
    "$DIR/dropbearkey" -t ed25519 -f "$HOSTKEY" </dev/null >/dev/null 2>>"$LOGFILE"
    chmod 600 "$HOSTKEY"
fi

"$DIR/dropbear" \
    -e \
    -w \
    -D "$DIR/.ssh" \
    -r "$HOSTKEY" \
    -p "$LISTEN" \
    -P "$PIDFILE" \
    </dev/null >/dev/null 2>>"$LOGFILE"

# Brief wait for PID file creation
i=0
while [ $i -lt 20 ]; do
    if [ -f "$PIDFILE" ]; then
        NEW_PID="$(cat "$PIDFILE" 2>/dev/null || true)"
        if [ -n "$NEW_PID" ] && [ -d "/proc/$NEW_PID" ]; then
            echo "shizuku-sshd started (pid $NEW_PID, listen $LISTEN)"
            exit 0
        fi
    fi
    i=$((i + 1))
    sleep 0.1
done

echo "shizuku-sshd failed to start; see $LOGFILE" >&2
exit 1
