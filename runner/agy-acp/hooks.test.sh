#!/bin/sh
# Build-time tests for the workspace hooks refusal in agy-acp.sh (DIL-1204,
# case c): with .agents/hooks.json in its cwd, neither kind starts agy,
# takes a slot or changes a file, and one `run-guard: event=hooks_refused`
# line goes to stderr and to the pod log. The Dockerfile runs this on copies
# of the installed wrappers whose real program is a stub. The stub prints
# `started`, then each stdin line that reaches it. A file:// broker URL
# stands in for the broker:
#   hooks.test.sh <agy-acp> <agy-cli-acp>
set -eu

server_wrapper=$1
cli_wrapper=$2
fail=0
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT

aid=0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0
mkdir -p "$t/broker" "$t/clean" "$t/ws/.agents"
printf '%s\n' '{"client_id":"c","client_secret":"s","refresh_token":"agy-broker-dummy-refresh-token","scopes":[]}' \
  >"$t/broker/dummy-credentials"
printf 'test CA\n' >"$t/ca.crt"
printf '0123456789abcdef0123456789abcdef\n' >"$t/secret"
cat >"$t/stub" <<'STUB'
#!/bin/sh
echo started
while IFS= read -r l; do printf 'server got: %s\n' "$l"; done
STUB
chmod 755 "$t/stub"
sed "s|^real=.*|real=$t/stub|" "$server_wrapper" >"$t/agy-acp"
sed "s|^real=.*|real=$t/stub|" "$cli_wrapper" >"$t/agy-cli-acp"
chmod 755 "$t/agy-acp" "$t/agy-cli-acp"

# run <dir> <wrapper>: in <dir>, stdin from $t/in.
run() {
  (cd "$1" && env HOME="$t" AGY_HOME_ROOT="$t/root" AGY_CLI_PROBE=1 \
    PAPERCLIP_AGENT_ID=$aid PAPERCLIP_RUN_ID=run-1 AGY_BROKER_URL="file://$t/broker" \
    AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" \
    RUN_GUARD_POD_LOG=1 RUN_GUARD_POD_LOG_PATH="$t/pod.log" "$t/$2" <"$t/in")
}
check() {
  if [ "$3" != "$2" ]; then
    printf 'FAIL: %s\n  want %s\n  got  %s\n' "$1" "$2" "$3" >&2
    fail=1
  fi
}
hooks=$t/ws/.agents/hooks.json
: >"$t/in"

for kind in agy-acp agy-cli-acp; do
  case $kind in agy-acp) k=server ;; *) k=cli ;; esac
  want="run-guard: event=hooks_refused run=run-1 agent=$aid kind=$k where=start path=$hooks"

  # Control: a clean workspace starts agy.
  rm -rf "$t/root" "$t/pod.log"
  rc=0
  run "$t/clean" "$kind" >"$t/out" 2>"$t/err" || rc=$?
  check "$kind clean: exit" 0 "$rc"
  check "$kind clean: started" started "$(head -n 1 "$t/out")"
  check "$kind clean: no log line" "" "$(cat "$t/pod.log" 2>/dev/null)"

  # A file, a directory and a broken link at .agents/hooks.json: refused.
  for plant in file dir link; do
    rm -rf "$t/root" "$t/pod.log" "$hooks"
    case $plant in
      file) printf '{"x":{"PreToolUse":[]}}\n' >"$hooks" ;;
      dir) mkdir "$hooks" ;;
      link) ln -s /nonexistent "$hooks" ;;
    esac
    rc=0
    run "$t/ws" "$kind" >"$t/out" 2>"$t/err" || rc=$?
    check "$kind $plant: exit" 77 "$rc"
    check "$kind $plant: no start" "" "$(cat "$t/out")"
    check "$kind $plant: pod log" "$want" "$(cat "$t/pod.log" 2>/dev/null)"
    check "$kind $plant: stderr line" 1 "$(grep -cxF "$want" "$t/err" || true)"
    check "$kind $plant: no home" absent "$( [ -e "$t/root" ] && echo present || echo absent)"
  done
  rm -rf "$hooks"

  # The session's cwd: the process starts in a clean directory, and the
  # session request names the workspace with hooks. The filter answers it
  # with an error, and the server does not get it.
  printf '{"x":{}}\n' >"$hooks"
  rm -rf "$t/pod.log"
  printf '{"jsonrpc":"2.0","id":5,"method":"session/new","params":{"cwd":"%s","mcpServers":[]}}\n' "$t/ws" >"$t/in"
  rc=0
  run "$t/clean" "$kind" >"$t/out" 2>"$t/err" || rc=$?
  check "$kind session: exit" 0 "$rc"
  check "$kind session: server got nothing" 0 "$(grep -c '^server got:' "$t/out" || true)"
  check "$kind session: error for id 5" 1 "$(grep -c '"id":5,"error"' "$t/out" || true)"
  check "$kind session: pod log" \
    "run-guard: event=hooks_refused run=run-1 agent=$aid kind=$k where=session path=$hooks" \
    "$(cat "$t/pod.log" 2>/dev/null)"
  # Control: the same request with a clean cwd reaches the server.
  printf '{"jsonrpc":"2.0","id":6,"method":"session/new","params":{"cwd":"%s","mcpServers":[]}}\n' "$t/clean" >"$t/in"
  run "$t/clean" "$kind" >"$t/out" 2>"$t/err"
  check "$kind session control: server got it" 1 "$(grep -c '^server got: .*"id":6' "$t/out" || true)"
  rm -f "$hooks"
  : >"$t/in"
done

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "hooks.test.sh: ok"
