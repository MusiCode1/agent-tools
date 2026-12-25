#!/system/bin/sh
set -eu

DIR="/data/local/tmp/shizuku-sshd"
PIDFILE="$DIR/dropbear.pid"

if [ ! -f "$PIDFILE" ]; then
    echo "shizuku-sshd is not running (no pidfile)"
    exit 0
fi

PID="$(cat "$PIDFILE" 2>/dev/null || true)"
if [ -n "$PID" ] && [ -d "/proc/$PID" ] && grep -qa "dropbear" "/proc/$PID/cmdline" 2>/dev/null; then
    kill "$PID"
    rm -f "$PIDFILE"
    echo "shizuku-sshd stopped (pid $PID)"
else
    rm -f "$PIDFILE"
    echo "shizuku-sshd stale pidfile cleaned"
fi
