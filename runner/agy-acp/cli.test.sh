#!/bin/sh
# Build-time tests for the cli kind of agy-acp.sh (DIL-1173). The Dockerfile
# runs this on a copy of the installed agy-cli-acp whose real program is a
# stub. The stub prints its arguments, the environment that the CLI
# reads, and the model that the filter sets (AGY_SESSION_MODEL). A file:// broker URL stands in for the broker:
#   cli.test.sh <wrapper> <stub>
set -eu

wrapper=$1
stub=$2
fail=0
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT

aid=0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0
gh=$t/root/agents/$aid
mkdir -p "$t/broker"
printf '{"client_id":"c","client_secret":"s","refresh_token":"agy-broker-dummy-refresh-token","scopes":[]}\n' \
  >"$t/broker/dummy-credentials"
printf 'test CA\n' >"$t/ca.crt"
secret=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
printf '%s\n' "$secret" >"$t/secret"
sed "s|^real=.*|real=$stub|" "$wrapper" >"$t/agy-cli-acp"
chmod 755 "$t/agy-cli-acp"
grep -qx "real=$stub" "$t/agy-cli-acp"
grep -qx "kind=cli" "$t/agy-cli-acp"

run() {
  env HOME="$t" DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent AGY_HOME_ROOT="$t/root" \
    PAPERCLIP_AGENT_ID=$aid AGY_BROKER_URL="file://$t/broker" AGY_BROKER_CA="$t/ca.crt" \
    AGY_BROKER_CALLER_SECRET="$t/secret" "$t/agy-cli-acp" "$@" </dev/null
}

check() {
  name=$1
  want=$2
  got=$3
  if [ "$got" != "$want" ]; then
    printf 'FAIL: %s\n  want %s\n  got  %s\n' "$name" "$want" "$got" >&2
    fail=1
  fi
}

out=$(run extra)
check "arguments" "acp --gemini-dir $gh --disable-telemetry extra" "$(printf '%s\n' "$out" | sed -n 1p)"
check "file token storage" "1 1 unset" "$(printf '%s\n' "$out" | sed -n 2p)"
check "no model: no session model" "" "$(printf '%s\n' "$out" | sed -n 3p)"
out=$(GEMINI_MODEL=claude-opus-5-5-medium run)
check "model: session model" claude-opus-5-5-medium "$(printf '%s\n' "$out" | sed -n 3p)"
check "token file" \
  '{"token":{"access_token":"expired","token_type":"Bearer","refresh_token":"agy-broker-dummy-refresh-token","expiry":"2000-01-01T00:00:00Z"},"auth_method":"consumer"}' \
  "$(cat "$gh/antigravity-cli/antigravity-oauth-token")"
check "token file mode" 600 "$(stat -c %a "$gh/antigravity-cli/antigravity-oauth-token")"
check "no server token" absent "$( [ -e "$gh/antigravity-acp" ] && echo present || echo absent)"
check "no temporary files" "antigravity-oauth-token" "$(ls -A "$gh/antigravity-cli")"

# Credentials without a refresh token stop the run before the CLI starts.
printf '{"client_id":"c"}\n' >"$t/broker/dummy-credentials"
rc=0
run >"$t/out" 2>"$t/err" || rc=$?
check "no refresh token: exit" 69 "$rc"
check "no refresh token: no start" "" "$(cat "$t/out")"
check "no refresh token: no temporary files" "antigravity-oauth-token" "$(ls -A "$gh/antigravity-cli")"

[ "$fail" = 0 ] && echo "cli.test.sh: all passed"
exit "$fail"
