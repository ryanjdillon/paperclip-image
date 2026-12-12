#!/bin/sh
# Build-time tests for the agy slot in agy-acp.sh (DIL-1187). The Dockerfile
# runs this on a copy of the installed wrapper: its real server becomes a
# stub, and its lock files a temporary directory. A file:// broker URL
# stands in for the broker:
#   slot.test.sh <wrapper>
# The stub writes <id>.started, the first line of its stdin to <id>.stdin,
# and <id>.lockfd when it or its parent (mcp-filter.mjs) has a lock file
# open. Then it waits for <id>.release and exits with AGY_TEST_RC (99 after
# 30 s). On TERM it writes <id>.term and exits 143.
set -eu

wrapper=$1
fail=0
t=$(mktemp -d)
pids=
cleanup() {
  for p in $pids; do kill "$p" 2>/dev/null || true; done
  chmod -R u+w "$t" 2>/dev/null || true
  rm -rf "$t"
}
trap cleanup EXIT

mkdir -p "$t/broker" "$t/home" "$t/slots" "$t/s"
# One agent id for every start: the slot does not look at it.
aid=0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0
# Tests 1 to 5 use 1 slot (the default is 3).
printf '1\n' >"$t/max-concurrent"
printf '{}\n' >"$t/broker/dummy-credentials"
printf 'test CA\n' >"$t/ca.crt"
printf '0123456789abcdef0123456789abcdef\n' >"$t/secret"
i=1
while [ "$i" -le 16 ]; do
  : >"$t/slots/$i"
  i=$((i + 1))
done
chmod 444 "$t/slots"/*
chmod 555 "$t/slots"
cat >"$t/stub" <<'EOF'
#!/bin/sh
d=$AGY_TEST_DIR
id=$AGY_TEST_ID
for f in /proc/self/fd/* /proc/"$PPID"/fd/*; do
  case $(readlink "$f" 2>/dev/null) in "$AGY_TEST_SLOTS"/*) : >"$d/$id.lockfd" ;; esac
done
trap ': >"$d/$id.term"; exit 143' TERM
: >"$d/$id.started"
IFS= read -r line || line=
printf '%s\n' "$line" >"$d/$id.stdin"
# At most 30 s, so that a wrong wrapper fails the test and does not hang it.
n=0
while [ ! -e "$d/$id.release" ]; do
  [ "$n" -ge 300 ] && exit 99
  sleep 0.1
  n=$((n + 1))
done
exit "${AGY_TEST_RC:-0}"
EOF
chmod 755 "$t/stub"
sed -e "s|^real=.*|real=$t/stub|" -e "s|^slot_dir=.*|slot_dir=$t/slots|" "$wrapper" >"$t/agy-acp"
chmod 755 "$t/agy-acp"
grep -qx "real=$t/stub" "$t/agy-acp"
grep -qx "slot_dir=$t/slots" "$t/agy-acp"
# A copy that sends itself TERM after the forwarding traps are set and
# before the server starts: the window where a signal must not be lost.
sed "s|^trap 'forward HUP' HUP\$|&\\nkill -TERM \$\$|" "$t/agy-acp" >"$t/agy-acp-early-term"
chmod 755 "$t/agy-acp-early-term"
grep -qx 'kill -TERM \$\$' "$t/agy-acp-early-term"
w=$t/agy-acp

check() {
  if [ "$3" != "$2" ]; then
    printf 'FAIL: %s\n  want %s\n  got  %s\n' "$1" "$2" "$3" >&2
    fail=1
  fi
}

# start <id> [VAR=value ...]: starts the wrapper in the background with
# "line-<id>" on its stdin; its pid goes to $pid, its stderr to <id>.err.
start() {
  id=$1
  shift
  printf 'line-%s\n' "$id" | env HOME="$t/home" AGY_HOME_ROOT="$t/root" \
    AGY_BROKER_URL="file://$t/broker" AGY_BROKER_CA="$t/ca.crt" \
    AGY_BROKER_CALLER_SECRET="$t/secret" AGY_SLOTS_FILE="$t/max-concurrent" \
    AGY_TEST_DIR="$t/s" AGY_TEST_SLOTS="$t/slots" AGY_TEST_ID="$id" \
    PAPERCLIP_AGENT_ID="$aid" "$@" "$w" 2>"$t/s/$id.err" &
  pid=$!
  pids="$pids $pid"
}

# wait_file <file> <seconds>: 0 once the file is there, 1 after the time.
wait_file() {
  n=0
  while [ ! -e "$1" ]; do
    [ "$n" -ge "$(($2 * 10))" ] && return 1
    sleep 0.1
    n=$((n + 1))
  done
}

# wait_rc <pid>: waits for the wrapper; its exit status goes to $st.
# Not in $(...): a subshell cannot wait for this shell's children.
wait_rc() {
  st=0
  wait "$1" || st=$?
}

# 1. A second start waits until the first one ends.
start a
pa=$pid
wait_file "$t/s/a.started" 15 || check "a starts" started missing
start b AGY_SLOT_WAIT_MAX=30
pb=$pid
sleep 3
check "b waits while a runs" absent "$([ -e "$t/s/b.started" ] && echo started || echo absent)"
check "b is still there" alive "$(kill -0 "$pb" 2>/dev/null && echo alive || echo gone)"
grep -q 'busy; waiting' "$t/s/b.err" || check "b says it waits" "a busy message" "$(cat "$t/s/b.err")"
: >"$t/s/a.release"
wait_rc "$pa"
check "a exit status" 0 "$st"
wait_file "$t/s/b.started" 10 || check "b starts after a ends" started missing
check "a got its stdin" line-a "$(cat "$t/s/a.stdin")"
wait_file "$t/s/b.stdin" 5 || true
check "b got its stdin" line-b "$(cat "$t/s/b.stdin" 2>/dev/null)"
check "no server has a lock file open" "" "$(cd "$t/s" && ls -- *.lockfd 2>/dev/null || true)"

# 2. The wrapper exits with the server's status.
: >"$t/s/b.release"
wait_rc "$pb"
check "b exit status" 0 "$st"
start c AGY_TEST_RC=7
pc=$pid
wait_file "$t/s/c.started" 15 || check "c starts" started missing
: >"$t/s/c.release"
wait_rc "$pc"
check "c exit status passes through" 7 "$st"

# 3. A start that waits longer than AGY_SLOT_WAIT_MAX gives up with 75 and
# does not start the server.
start d
pd=$pid
wait_file "$t/s/d.started" 15 || check "d starts" started missing
start e AGY_SLOT_WAIT_MAX=2
pe=$pid
wait_rc "$pe"
check "e gives up" 75 "$st"
check "e did not start" absent "$([ -e "$t/s/e.started" ] && echo started || echo absent)"
grep -q 'giving up' "$t/s/e.err" || check "e says why" "giving up" "$(cat "$t/s/e.err")"

# 4. TERM goes to the server; the wrapper exits with its status, and the
# slot is free at once.
kill -TERM "$pd"
wait_rc "$pd"
check "d exit status after TERM" 143 "$st"
check "the server got TERM" term "$([ -e "$t/s/d.term" ] && echo term || echo none)"
start f AGY_SLOT_WAIT_MAX=0
pf=$pid
wait_file "$t/s/f.started" 15 || check "f starts after d" started missing

# 5. A waiting start stops when its parent is gone.
env HOME="$t/home" AGY_HOME_ROOT="$t/root" AGY_BROKER_URL="file://$t/broker" \
  AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" \
  AGY_SLOTS_FILE="$t/max-concurrent" AGY_TEST_DIR="$t/s" AGY_TEST_ID=g PAPERCLIP_AGENT_ID="$aid" \
  AGY_SLOT_WAIT_MAX=60 \
  sh -c '"$0" </dev/null 2>/dev/null & echo $! >"$1"; sleep 1' "$t/agy-acp" "$t/g.pid"
pg=$(cat "$t/g.pid")
n=0
while kill -0 "$pg" 2>/dev/null && [ "$n" -lt 100 ]; do
  sleep 0.1
  n=$((n + 1))
done
check "g stops without its parent" gone "$(kill -0 "$pg" 2>/dev/null && echo alive || echo gone)"
check "g did not start" absent "$([ -e "$t/s/g.started" ] && echo started || echo absent)"
: >"$t/s/f.release"
wait_rc "$pf"
check "f exit status" 0 "$st"

# 6. max-concurrent 2: two servers run at once.
printf '2\n' >"$t/max-concurrent"
start h
ph=$pid
start i AGY_SLOT_WAIT_MAX=0
pi=$pid
wait_file "$t/s/h.started" 15 || check "h starts" started missing
wait_file "$t/s/i.started" 15 || check "i starts beside h" started missing
: >"$t/s/h.release"
: >"$t/s/i.release"
wait_rc "$ph"
check "h exit status" 0 "$st"
wait_rc "$pi"
check "i exit status" 0 "$st"

# 7. A value out of range is ignored, with a warning: the default, 3 slots.
# Without the file, also 3.
for conf in bad none; do
  if [ "$conf" = bad ]; then printf '0\n' >"$t/max-concurrent"; else rm -f "$t/max-concurrent"; fi
  rm -f "$t/s"/j* "$t/s"/k*
  start j1
  pj1=$pid
  start j2
  pj2=$pid
  start j3
  pj3=$pid
  for j in j1 j2 j3; do
    wait_file "$t/s/$j.started" 15 || check "$j starts ($conf)" started missing
  done
  start k AGY_SLOT_WAIT_MAX=0
  pk=$pid
  wait_rc "$pk"
  check "k finds the 3 slots busy ($conf)" 75 "$st"
  if [ "$conf" = bad ]; then
    grep -q 'ignoring max-concurrent' "$t/s/k.err" || check "k warns" "a warning" "$(cat "$t/s/k.err")"
  else
    check "no warning without the file" "" "$(grep 'ignoring' "$t/s/k.err" || true)"
  fi
  : >"$t/s/j1.release"
  : >"$t/s/j2.release"
  : >"$t/s/j3.release"
  for p in $pj1 $pj2 $pj3; do
    wait_rc "$p"
    check "j exit status ($conf)" 0 "$st"
  done
done
printf '1\n' >"$t/max-concurrent"

# 8. A TERM between the traps and the server's start is not lost: the
# server gets it, and the wrapper exits with the server's status.
w=$t/agy-acp-early-term
start m
pm=$pid
wait_rc "$pm"
w=$t/agy-acp
check "early TERM reaches the server" 143 "$st"
check "no server left after the early TERM" absent "$([ -e "$t/s/m.started" ] && [ ! -e "$t/s/m.term" ] && echo running || echo absent)"
start m2 AGY_SLOT_WAIT_MAX=0
pm2=$pid
wait_file "$t/s/m2.started" 15 || check "slot free after the early TERM" started missing
: >"$t/s/m2.release"
wait_rc "$pm2"

# 9. max-concurrent must be digits only, 1 to 16; anything else gets a
# warning and the default, 3.
for v in -3 1.5 abc 17 0 '' ' 2' 2x 016; do
  printf '%s\n' "$v" >"$t/max-concurrent"
  rm -f "$t/s/v.err" "$t/s/v.started" "$t/s/v.release"
  start v AGY_SLOT_WAIT_MAX=0
  pv=$pid
  wait_file "$t/s/v.started" 15 || check "start with max-concurrent '$v'" started missing
  : >"$t/s/v.release"
  wait_rc "$pv"
  grep -q 'ignoring max-concurrent.*using 3' "$t/s/v.err" \
    || check "max-concurrent '$v' is refused" "a warning" "$(cat "$t/s/v.err")"
done
printf '16\n' >"$t/max-concurrent"
start v16 AGY_SLOT_WAIT_MAX=0
wait_file "$t/s/v16.started" 15 || check "max-concurrent 16 starts" started missing
check "max-concurrent 16 is accepted" "" "$(grep 'ignoring' "$t/s/v16.err" || true)"
: >"$t/s/v16.release"
wait_rc "$pid"
printf '1\n' >"$t/max-concurrent"

# 10. A missing lock file stops the start with 69.
chmod 755 "$t/slots"
rm -f "$t/slots/1"
start l
wait_rc "$pid"
check "missing lock file" 69 "$st"
grep -q 'cannot open the slot lock' "$t/s/l.err" || check "l says why" "cannot open" "$(cat "$t/s/l.err")"

[ "$fail" = 0 ] && echo "slot.test.sh: all passed"
exit "$fail"
