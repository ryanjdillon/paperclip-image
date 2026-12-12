#!/bin/sh
# Build-time tests for the skills link in agy-acp.sh (DIL-963), and for its
# caller secret (DIL-989), and for the agent's own GEMINI_HOME (DIL-1187). The
# Dockerfile runs this on a copy of the installed wrapper whose real server
# is a stub. The stub prints where $GEMINI_HOME/config/skills points, or
# "none". A file:// broker URL stands in for the broker:
#   skills.test.sh <wrapper> <stub>
set -eu

wrapper=$1
stub=$2
fail=0
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT

# Each agent's GEMINI_HOME is <root>/agents/<PAPERCLIP_AGENT_ID> (DIL-1187).
aid=0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0
gh=$t/root/agents/$aid
mkdir -p "$t/broker"
printf '{}\n' >"$t/broker/dummy-credentials"
printf 'test CA\n' >"$t/ca.crt"
secret=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
printf '%s\n' "$secret" >"$t/secret"
sed "s|^real=.*|real=$stub|" "$wrapper" >"$t/agy-acp"
chmod 755 "$t/agy-acp"
grep -qx "real=$stub" "$t/agy-acp"

# run <HOME or -> : starts the wrapper, with HOME unset for "-".
run() {
  if [ "$1" = - ]; then
    env -u HOME AGY_HOME_ROOT="$t/root" PAPERCLIP_AGENT_ID=$aid AGY_BROKER_URL="file://$t/broker" \
      AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" "$t/agy-acp" </dev/null
  else
    env HOME="$1" AGY_HOME_ROOT="$t/root" PAPERCLIP_AGENT_ID=$aid AGY_BROKER_URL="file://$t/broker" \
      AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" "$t/agy-acp" </dev/null
  fi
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

mkdir -p "$t/run1/.gemini/skills/paperclip" "$t/run2/.gemini/skills/other" "$t/run3"
printf 'one\n' >"$t/run1/.gemini/skills/paperclip/SKILL.md"
printf 'two\n' >"$t/run2/.gemini/skills/other/SKILL.md"

# A run with skills gets the link, and the skill reads through it.
check "first run" "$t/run1/.gemini/skills" "$(run "$t/run1")"
check "skill file" one "$(cat "$gh/config/skills/paperclip/SKILL.md")"
# Each start replaces the link; a second start of the same run is the same.
check "same run again" "$t/run1/.gemini/skills" "$(run "$t/run1")"
check "next run" "$t/run2/.gemini/skills" "$(run "$t/run2")"
# A run without skills, or without HOME, does not see an older run's skills.
check "run without skills" none "$(run "$t/run3")"
run "$t/run1" >/dev/null
check "no HOME" none "$(run -)"
run "$t/run1" >/dev/null
check "relative HOME" none "$(cd "$t" && run run1)"
# The source went away after the link was made: the link goes.
run "$t/run2" >/dev/null
rm -rf "$t/run2/.gemini"
check "source removed" none "$(run "$t/run2")"
# No temporary link is left behind.
left=$(find "$gh/config" -mindepth 1 -maxdepth 1 ! -name skills)
check "no temporary files" "" "$left"
# A real directory (another agent can plant one) is replaced by the run's
# link. rm -rf does not follow a link inside it, so the link's target stays.
rm -f "$gh/config/skills"
mkdir -p "$gh/config/skills/planted" "$t/outside"
printf 'keep\n' >"$t/outside/file"
ln -s "$t/outside" "$gh/config/skills/planted/out"
check "real directory replaced" "$t/run1/.gemini/skills" "$(run "$t/run1" 2>"$t/replace.err")"
check "real directory says so" yes "$(grep -q 'replacing it' "$t/replace.err" && echo yes || echo no)"
check "outside target kept" keep "$(cat "$t/outside/file" 2>/dev/null)"
# A real directory and no skills for this run: the directory goes too.
rm -f "$gh/config/skills"
mkdir -p "$gh/config/skills/planted"
check "real directory, no skills" none "$(run "$t/run3" 2>/dev/null)"

# The caller secret (DIL-989). A second stub prints the proxy that the
# server gets.
printf '#!/bin/sh\nprintf "%%s %%s\\n" "$HTTPS_PROXY" "$https_proxy"\n' >"$t/proxy-stub"
chmod 755 "$t/proxy-stub"
sed "s|^real=.*|real=$t/proxy-stub|" "$wrapper" >"$t/agy-acp-proxy"
chmod 755 "$t/agy-acp-proxy"
# proxy <secret file> [broker URL]: the server's proxy, or "exit <code>".
proxy() {
  out=$(env HOME="$t/run3" AGY_HOME_ROOT="$t/root2" PAPERCLIP_AGENT_ID=$aid AGY_BROKER_URL="${2:-file://$t/broker}" \
    AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$1" "$t/agy-acp-proxy" </dev/null 2>/dev/null) \
    && echo "$out" || echo "exit $?"
}
check "proxy URL carries the secret" "file://agy:$secret@$t/broker file://agy:$secret@$t/broker" "$(proxy "$t/secret")"
printf '%s' "$secret" >"$t/secret-no-newline"
check "secret without a newline" "file://agy:$secret@$t/broker file://agy:$secret@$t/broker" "$(proxy "$t/secret-no-newline")"
check "missing secret" "exit 69" "$(proxy "$t/none")"
: >"$t/secret-empty"
check "empty secret" "exit 69" "$(proxy "$t/secret-empty")"
printf 'abc@def\n' >"$t/secret-bad"
check "secret not hex" "exit 69" "$(proxy "$t/secret-bad")"
check "broker URL with user info" "exit 69" "$(proxy "$t/secret" "file://u:p@$t/broker")"
check "broker URL without a scheme" "exit 69" "$(proxy "$t/secret" "$t/broker")"

# The agent's own GEMINI_HOME (DIL-1187). A second agent gets its own home
# and link, and the first agent's link stays.
bid=9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d
rm -rf "$gh/config/skills"
run "$t/run1" >/dev/null
check "other agent's home" "$t/run2b/.gemini/skills" "$(mkdir -p "$t/run2b/.gemini/skills" \
  && env HOME="$t/run2b" AGY_HOME_ROOT="$t/root" PAPERCLIP_AGENT_ID=$bid AGY_BROKER_URL="file://$t/broker" \
    AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" "$t/agy-acp" </dev/null)"
check "first agent's link stays" "$t/run1/.gemini/skills" "$(readlink "$gh/config/skills")"
check "second agent's link" "$t/run2b/.gemini/skills" "$(readlink "$t/root/agents/$bid/config/skills")"
check "token file in the agent's home" yes "$([ -f "$gh/antigravity-acp/acp_token.json" ] && [ -f "$gh/antigravity-acp/settings.json" ] && [ -f "$gh/ca-bundle.crt" ] && echo yes || echo no)"
check "nothing in the shared root" "agents" "$(ls "$t/root")"
# A GEMINI_HOME from the caller is ignored.
check "caller's GEMINI_HOME ignored" "$t/run1/.gemini/skills" "$(env HOME="$t/run1" GEMINI_HOME="$t/elsewhere" \
  AGY_HOME_ROOT="$t/root" PAPERCLIP_AGENT_ID=$aid AGY_BROKER_URL="file://$t/broker" \
  AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" "$t/agy-acp" </dev/null)"
check "no caller's GEMINI_HOME made" no "$([ -e "$t/elsewhere" ] && echo yes || echo no)"
# A missing or wrong PAPERCLIP_AGENT_ID: exit 69, no server, no shared home.
# agent_id <value or -> : "exit <code>" of a start with that id ("-": unset).
agent_id() {
  if [ "$1" = - ]; then
    env -u PAPERCLIP_AGENT_ID HOME="$t/run1" AGY_HOME_ROOT="$t/root3" AGY_BROKER_URL="file://$t/broker" \
      AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" "$t/agy-acp" </dev/null >/dev/null 2>&1 \
      && echo "exit 0" || echo "exit $?"
  else
    env HOME="$t/run1" PAPERCLIP_AGENT_ID="$1" AGY_HOME_ROOT="$t/root3" AGY_BROKER_URL="file://$t/broker" \
      AGY_BROKER_CA="$t/ca.crt" AGY_BROKER_CALLER_SECRET="$t/secret" "$t/agy-acp" </dev/null >/dev/null 2>&1 \
      && echo "exit 0" || echo "exit $?"
  fi
}
check "no agent id" "exit 69" "$(agent_id -)"
check "empty agent id" "exit 69" "$(agent_id "")"
check "upper-case agent id" "exit 69" "$(agent_id 0F1E2D3C-4B5A-4968-8776-A5B4C3D2E1F0)"
check "agent id with a path" "exit 69" "$(agent_id ../0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0)"
check "agent id too long" "exit 69" "$(agent_id ${aid}0)"
check "agent id not hex" "exit 69" "$(agent_id 0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1fg)"
check "no home made for a bad id" no "$([ -e "$t/root3" ] && echo yes || echo no)"

[ "$fail" = 0 ] && echo "skills.test.sh: all passed"
exit "$fail"
