#!/usr/bin/env bash
# Tests for heavy-run. Each test runs with its own lock dir.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
hr="$here/heavy-run"
fails=0
# The caller's queue settings and this machine's file must not change the results.
unset HEAVY_RUN_SLOTS HEAVY_RUN_MEM_MAX HEAVY_RUN_MEM_HIGH HEAVY_RUN_SWAP_MAX
export HEAVY_RUN_CONF=/dev/null
pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }

root=$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/heavy-run-test.XXXXXX")
trap 'rm -rf -- "$root"' EXIT

# Wait for an event, not for a fixed time: on a busy machine a job can need seconds to start.
until_ok() { local i; for (( i = 0; i < 200; i++ )); do "$@" && return 0; sleep 0.1; done; return 1; }

# Every test sets d, the queue directory. Settings come from $d/conf if the test writes one.
newqueue() { d=$(mktemp -d "$root/XXXXXX"); log="$d/log"; : > "$log"; }
q() { HEAVY_RUN_DIR=$d HEAVY_RUN_CONF=$d/conf exec "$hr" "$@"; }
# job NAME SIZE [hold]: logs its start and its end. With "hold" it ends only after `release NAME`.
job() {
  if [[ "${3:-}" == hold ]]; then : > "$d/$1.hold"; fi
  HEAVY_RUN_DIR=$d HEAVY_RUN_CONF=$d/conf timeout 60 "$hr" --label "$1" --mem-max "$2" -- \
    sh -c "echo $1-start >>$log; while [ -e $d/$1.hold ]; do sleep 0.1; done; echo $1-end >>$log" 2>>"$d/$1.err"
}
release() { rm -f "$d/$1.hold"; }
started() { grep -qsx "$1-start" "$log"; }
waits() { grep -qs 'waiting in queue' "$d/$1.err"; }
# The job was told to wait, or it did not have to and is done.
settled() { waits "$1" || grep -qsx "$1-end" "$log"; }
order() { tr '\n' ' ' < "$log"; }
expect() { [[ "$2" == "$3" ]] && pass "$1" || fail "$1 (got '$2')"; }

# 1. exit code is propagated
newqueue
HEAVY_RUN_DIR=$d "$hr" -- sh -c 'exit 7' 2>/dev/null; rc=$?
[[ $rc == 7 ]] && pass "exit code propagated" || fail "exit code propagated (got $rc)"

# 2. deployment env is stripped, other env kept
out=$(HEAVY_RUN_DIR=$d DC_DEPLOYMENT=main PORT=4000 KEEP_ME=yes "$hr" -- sh -c 'echo "${DC_DEPLOYMENT:-unset} ${PORT:-unset} ${KEEP_ME:-unset}"' 2>/dev/null)
[[ "$out" == "unset unset yes" ]] && pass "env stripped" || fail "env stripped (got '$out')"

# 3. --keep-env keeps it
out=$(HEAVY_RUN_DIR=$d DC_DEPLOYMENT=main "$hr" --keep-env -- sh -c 'echo "${DC_DEPLOYMENT:-unset}"' 2>/dev/null)
[[ "$out" == "main" ]] && pass "--keep-env" || fail "--keep-env (got '$out')"

# 4. queue serializes with one slot
newqueue
HEAVY_RUN_SLOTS=1 job a 100M hold & until_ok started a
HEAVY_RUN_SLOTS=1 job b 100M & until_ok settled b; release a; wait
expect "queue serializes" "$(order)" "a-start a-end b-start b-end "
waits b && pass "waiter announces holder" || fail "waiter announces holder"
grep -q '\[a ·' "$d/b.err" && pass "waiter names the running job" || fail "waiter names the running job ($(cat "$d/b.err"))"

# 5. two slots run in parallel
newqueue
HEAVY_RUN_SLOTS=2 job a 100M hold & until_ok started a
HEAVY_RUN_SLOTS=2 job b 100M & until_ok settled b; release a; wait
expect "two slots in parallel" "$(order)" "a-start b-start b-end a-end "

# 6. --preview does not take a slot
newqueue
HEAVY_RUN_SLOTS=1 job held 100M hold & until_ok started held
HEAVY_RUN_DIR=$d HEAVY_RUN_SLOTS=1 timeout 30 "$hr" --preview -- sh -c "echo preview >>$log" 2>/dev/null; release held; wait
expect "--preview skips queue" "$(order)" "held-start preview held-end "

# 7. a dead holder does not block (lock released with the process)
newqueue
HEAVY_RUN_SLOTS=1 job t7dead 100M hold & until_ok started t7dead
pid=$(cut -f1 "$d/slot-0.info"); kill -9 "$pid"
# the scope child inherited the lock fd; kill exactly this test's scope
systemctl --user kill --signal=KILL "heavy-run-t7dead-$pid.scope" 2>/dev/null
HEAVY_RUN_DIR=$d HEAVY_RUN_SLOTS=1 timeout 30 "$hr" -- true 2>/dev/null; rc=$?; wait
[[ $rc == 0 ]] && pass "dead holder releases slot" || fail "dead holder releases slot (rc $rc)"

# 8. memory cap kills an over-allocating command
newqueue
HEAVY_RUN_DIR=$d "$hr" --mem-max 80M --swap-max 0 -- python3 -c 'b = bytearray(400*1024*1024); print(len(b))' >/dev/null 2>"$d/err"; rc=$?
[[ $rc != 0 ]] && pass "memory cap enforced (rc $rc)" || fail "memory cap enforced"
grep -q 'memory cap' "$d/err" && pass "memory-cap hint printed" || fail "memory-cap hint printed ($(cat "$d/err"))"

# 9. status runs
st=$(HEAVY_RUN_DIR=$d "$hr" status)
[[ "$st" == slots:* ]] && pass "status" || fail "status (got '$st')"

# ── memory shared by all jobs ─────────────────────────────────────────────────
# total SIZE: a new queue with four slots, whose jobs share SIZE.
total() { newqueue; printf 'HEAVY_RUN_SLOTS=4\nHEAVY_RUN_MEM_TOTAL=%s\n' "$1" > "$d/conf"; }

# 10. a job waits until its memory fits, even when slots are free
total 300M
job a 200M hold & until_ok started a; job b 200M & until_ok settled b; release a; wait
expect "jobs that do not fit together run one after another" "$(order)" "a-start a-end b-start b-end "
grep -q 'it needs 200M, and 100M of 300M is free' "$d/b.err" && pass "waiter says which memory is missing" || fail "waiter says which memory is missing ($(cat "$d/b.err"))"

# 11. jobs that fit together still run in parallel
total 300M
job a 100M hold & until_ok started a; job b 200M & until_ok settled b; release a; wait
expect "jobs that fit together run in parallel" "$(order)" "a-start b-start b-end a-end "

# 12. a job larger than the total is refused, with or without the queue
total 300M
job a 400M; rc=$?
expect "a job larger than the total is refused" "$rc $(order)" "2 "
grep -q 'Split the command' "$d/a.err" && pass "refusal says what to do" || fail "refusal says what to do ($(cat "$d/a.err"))"
( q --no-queue --mem-max 400M -- true 2>/dev/null ); expect "--no-queue does not avoid the refusal" "$?" 2
( HEAVY_RUN_MEM_TOTAL=1G q --mem-max 400M -- true 2>/dev/null ); expect "the environment does not raise the total" "$?" 2
( q --mem-max infinity -- true 2>/dev/null ); expect "an unlimited job is refused" "$?" 2

# 13. first come, first served: a small job does not overtake a large one
total 300M
job a 200M hold & until_ok started a; job big 300M & until_ok settled big
job c 100M & until_ok settled c; release a; wait
expect "a small job does not overtake a waiting large one" "$(order)" "a-start a-end big-start big-end c-start c-end "

# 14. a waiter that was killed does not block those behind it
total 300M
job a 300M hold & until_ok started a
job dead 300M & until_ok waits dead; kill -9 "$(cut -f1 "$d"/wait-*.info)"
job c 100M & until_ok settled c; release a; wait
expect "a killed waiter does not block the queue" "$(order)" "a-start a-end c-start c-end "

# 15. a job keeps its memory until its command is gone, even if heavy-run was killed
total 300M
job orphan 300M hold & until_ok started orphan; kill -9 "$(cut -f1 "$d/slot-0.info")"
job b 100M & until_ok settled b; release orphan; wait
expect "a killed heavy-run does not free the memory of its command" "$(order)" "orphan-start orphan-end b-start b-end "

# 16. a job that an older heavy-run started has no recorded size, so it runs alone
total 300M
exec 9>>"$d/slot-0.lock"; flock 9
printf '1\told\t/x\t10:00:00\n' > "$d/slot-0.info"
job b 100M 9>&- & until_ok settled b; echo old-end >> "$log"; exec 9>&-; wait
expect "a job without a recorded size counts as the whole total" "$(order)" "old-end b-start b-end "

# 17. status shows the shared memory and every running job, whatever the caller's slot count
total 300M
job a 200M hold & until_ok started a
st=$(HEAVY_RUN_SLOTS=1 HEAVY_RUN_DIR=$d HEAVY_RUN_CONF=$d/conf "$hr" status); release a; wait
grep -q '^memory: 200M taken of 300M$' <<<"$st" && grep -q '^slot 0: a · .* · 200M$' <<<"$st" && pass "status shows memory" || fail "status shows memory (got '$st')"

# 18. settings: slots come from the file, and a mistake in it stops the job
total 300M
st=$( ( q status ) ); [[ "$st" == "slots: 4 "* ]] && pass "slots from the settings file" || fail "slots from the settings file (got '$st')"
printf 'HEAVY_RUN_MEM_TOTL=300M\n' > "$d/conf"; ( q -- true 2>/dev/null ); expect "a misspelled setting is an error" "$?" 2
printf 'HEAVY_RUN_MEM_TOTAL=lots\n' > "$d/conf"; ( q -- true 2>/dev/null ); expect "a total that is not a size is an error" "$?" 2
printf 'HEAVY_RUN_MEM_TOTAL=300M' > "$d/conf"; ( q --mem-max 400M -- true 2>/dev/null ); expect "the last line counts without a newline" "$?" 2

# ── memory kills ──────────────────────────────────────────────────────────────
# 19. the command is the first to be killed when the machine runs out of memory
newqueue
expect "the command has the highest kill score" "$(HEAVY_RUN_DIR=$d "$hr" -- cat /proc/self/oom_score_adj 2>/dev/null)" 1000

# 20. the reason is printed also when only a child was killed and systemd stopped the rest
hog='b = bytearray(400*1024*1024); print(len(b))'
HEAVY_RUN_DIR=$d "$hr" --label "t20-$$" --mem-max 80M --swap-max 0 -- sh -c "python3 -c '$hog'; sleep 5; exit 0" >/dev/null 2>"$d/err"; rc=$?
[[ $rc != 0 ]] && grep -q 'memory ran out' "$d/err" && pass "memory reason printed (rc $rc)" || fail "memory reason printed (rc $rc, $(cat "$d/err"))"
[[ -z "$(systemctl --user list-units --failed --no-legend "heavy-run-t20-$$-*" 2>/dev/null)" ]] && pass "no failed scope is left" || fail "no failed scope is left"

# 21. an ordinary failure is not blamed on memory
HEAVY_RUN_DIR=$d "$hr" -- sh -c 'exit 143' 2>"$d/err"; rc=$?
expect "an ordinary failure is not blamed on memory" "$rc $(cat "$d/err")" "143 "

echo
(( fails == 0 )) && echo "all passed" || echo "$fails failed"
exit $(( fails > 0 ))
