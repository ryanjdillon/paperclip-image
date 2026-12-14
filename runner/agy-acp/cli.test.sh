#!/bin/sh
# Build-time tests for the cli kind of agy-acp.sh (DIL-1173), and a check
# that the server kind keeps its arguments, files and environment. The
# Dockerfile runs this on copies of the installed wrappers whose real
# program is a stub. The stub prints each argument in brackets, then the
# environment that the program reads. A file:// broker URL stands in for
# the broker:
#   cli.test.sh <agy-cli-acp> <agy-acp>
set -eu

cli_wrapper=$1
server_wrapper=$2
fail=0
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT

aid=0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0
gh=$t/root/agents/$aid
creds='{"client_id":"c","client_secret":"s","refresh_token":"agy-broker-dummy-refresh-token","scopes":[]}'
mkdir -p "$t/broker"
printf '%s\n' "$creds" >"$t/broker/dummy-credentials"
printf 'test CA\n' >"$t/ca.crt"
secret=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
printf '%s\n' "$secret" >"$t/secret"
cat >"$t/stub" <<'STUB'
#!/bin/sh
for a do printf '[%s]' "$a"; done
echo
echo "${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-} ${AGY_CLI_DISABLE_AUTO_UPDATE:-} ${DBUS_SESSION_BUS_ADDRESS-unset}"
echo "${AGY_SESSION_MODEL:-}"
echo "$GEMINI_HOME $HTTPS_PROXY $https_proxy $SSL_CERT_FILE"
STUB
chmod 755 "$t/stub"
sed "s|^real=.*|real=$t/stub|" "$cli_wrapper" >"$t/agy-cli-acp"
sed "s|^real=.*|real=$t/stub|" "$server_wrapper" >"$t/agy-acp"
chmod 755 "$t/agy-cli-acp" "$t/agy-acp"
grep -qx "kind=cli" "$t/agy-cli-acp"
grep -qx "kind=server" "$t/agy-acp"

# run <wrapper> [argument ...]: AGY_CLI_PROBE and GEMINI_MODEL come from
# the caller.
run() {
  w=$1
  shift
  env HOME="$t" DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent AGY_HOME_ROOT="$t/root" \
    PAPERCLIP_AGENT_ID=$aid AGY_BROKER_URL="file://$t/broker" AGY_BROKER_CA="$t/ca.crt" \
    AGY_BROKER_CALLER_SECRET="$t/secret" "$t/$w" "$@" </dev/null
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
line() { printf '%s\n' "$1" | sed -n "$2p"; }

# Without AGY_CLI_PROBE=1 the CLI does not start, and no file changes.
rc=0
run agy-cli-acp >"$t/out" 2>"$t/err" || rc=$?
check "no probe switch: exit" 69 "$rc"
check "no probe switch: no start" "" "$(cat "$t/out")"
grep -q "AGY_CLI_PROBE=1" "$t/err" || check "no probe switch: message" "AGY_CLI_PROBE=1" "$(cat "$t/err")"
check "no probe switch: no home" absent "$( [ -e "$gh" ] && echo present || echo absent)"

proxy="file://agy:$secret@$t/broker"
out=$(AGY_CLI_PROBE=1 run agy-cli-acp "an argument")
check "arguments" "[acp][--gemini-dir][$gh][--disable-telemetry][an argument]" "$(line "$out" 1)"
check "file token storage" "1 1 unset" "$(line "$out" 2)"
check "no model: no session model" "" "$(line "$out" 3)"
check "home, proxy and CA" "$gh $proxy $proxy $gh/ca-bundle.crt" "$(line "$out" 4)"
check "token file" \
  '{"token":{"access_token":"expired","token_type":"Bearer","refresh_token":"agy-broker-dummy-refresh-token","expiry":"2000-01-01T00:00:00Z"},"auth_method":"consumer"}' \
  "$(cat "$gh/antigravity-cli/antigravity-oauth-token")"
check "token file mode" 600 "$(stat -c %a "$gh/antigravity-cli/antigravity-oauth-token")"
check "no server files" absent "$( [ -e "$gh/antigravity-acp" ] && echo present || echo absent)"
check "no temporary files" "antigravity-oauth-token" "$(ls -A "$gh/antigravity-cli")"
out=$(AGY_CLI_PROBE=1 GEMINI_MODEL=claude-opus-5-5-medium run agy-cli-acp)
check "model: session model" claude-opus-5-5-medium "$(line "$out" 3)"

# The tool gate (DIL-1215): config/hooks.json runs tool-gate.mjs before
# each tool call, with --allow-subagents only when the agent allows them.
# A file that a run changed is replaced at the next start.
gate='/usr/local/bin/node /usr/local/lib/agy-acp/tool-gate.mjs'
hooks() { printf '{"paperclip-tool-gate":{"PreToolUse":[{"matcher":"","hooks":[{"type":"command","command":"%s","timeout":10}]}]}}' "$1"; }
printf '{"planted":{}}\n' >"$gh/config/hooks.json"
AGY_CLI_PROBE=1 run agy-cli-acp >/dev/null
check "hooks: default" "$(hooks "$gate")" "$(cat "$gh/config/hooks.json")"
AGY_CLI_PROBE=1 AGY_ACP_ALLOW_SUBAGENTS=1 run agy-cli-acp >/dev/null
check "hooks: sub-agents allowed" "$(hooks "$gate --allow-subagents")" "$(cat "$gh/config/hooks.json")"
check "hooks: no temporary files" "" "$(ls -A "$gh/config" | grep -F 'hooks.json.' || true)"
# A directory or a link planted at hooks.json is replaced by the file.
rm -f "$gh/config/hooks.json"
mkdir -p "$gh/config/hooks.json/inner"
AGY_CLI_PROBE=1 run agy-cli-acp >/dev/null 2>&1
check "hooks: planted directory" "$(hooks "$gate")" "$( [ -f "$gh/config/hooks.json" ] && cat "$gh/config/hooks.json")"
rm -f "$gh/config/hooks.json"
ln -s /dev/null "$gh/config/hooks.json"
AGY_CLI_PROBE=1 run agy-cli-acp >/dev/null
check "hooks: planted link" "file" "$( [ -f "$gh/config/hooks.json" ] && [ ! -L "$gh/config/hooks.json" ] && echo file)"

# Credentials with no valid refresh token stop the run before the CLI
# starts: missing, empty, with a space, and not JSON.
for bad in '{"client_id":"c"}' '{"refresh_token":""}' '{"refresh_token":"a b"}' 'not json'; do
  printf '%s\n' "$bad" >"$t/broker/dummy-credentials"
  rc=0
  AGY_CLI_PROBE=1 run agy-cli-acp >"$t/out" 2>"$t/err" || rc=$?
  check "bad token $bad: exit" 69 "$rc"
  check "bad token $bad: no start" "" "$(cat "$t/out")"
  grep -q "no valid refresh token" "$t/err" || check "bad token $bad: message" "no valid refresh token" "$(cat "$t/err")"
  check "bad token $bad: no temporary files" "antigravity-oauth-token" "$(ls -A "$gh/antigravity-cli")"
done
printf '%s\n' "$creds" >"$t/broker/dummy-credentials"

# The server kind: its arguments, its files and its environment stay as
# they were. GEMINI_MODEL and AGY_CLI_PROBE change nothing for it.
out=$(GEMINI_MODEL=claude-opus-5-5-medium run agy-acp "an argument")
check "server: arguments" "[--uid=][an argument]" "$(line "$out" 1)"
check "server: environment" "  unix:path=/nonexistent" "$(line "$out" 2)"
check "server: no session model" "" "$(line "$out" 3)"
check "server: home, proxy and CA" "$gh $proxy $proxy $gh/ca-bundle.crt" "$(line "$out" 4)"
check "server: token file" "$creds" "$(cat "$gh/antigravity-acp/acp_token.json")"
check "server: settings" '{"auth":{"type":"oauth-personal"}}' "$(cat "$gh/antigravity-acp/settings.json")"
# The server kind writes no hooks file. One that a CLI run of the same agent
# left behind only denies tools, so the server kind leaves it alone.
rm -f "$gh/config/hooks.json"
run agy-acp >/dev/null
check "server: no hooks file" absent "$( [ -e "$gh/config/hooks.json" ] && echo present || echo absent)"

[ "$fail" = 0 ] && echo "cli.test.sh: all passed"
exit "$fail"
