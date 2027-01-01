#!/bin/sh
# Google Antigravity's ACP server, for gemini_local agents with agentCommand
# `agy-acp` (DIL-963). The server signs in to Google through the agy-broker
# (runner/agy-broker), which keeps the real token in its own pod (DIL-973).
# The runner reaches it through its Service. A NetworkPolicy admits only the
# runner pods from the cluster, but kube-router also admits the broker node's
# own processes, so the broker also wants a caller secret (DIL-989). Only the
# runner mounts it. This wrapper puts it into the proxy URL, and sends it as
# Proxy-Authorization on its own request. An agent cannot take over the
# address, as it could on the shared loopback of a sidecar.
# This wrapper gives the server only dummy credentials, sends its traffic
# through the broker, and makes it trust the broker's CA.
#
# Paperclip runs come in over SSH, so they do not see the container's
# environment: the defaults below are the deployment's fixed paths.
# GEMINI_HOME is fixed too, because Paperclip points HOME at a new directory
# for each remote run. Each agent gets its own GEMINI_HOME (DIL-1187):
# /home/node/.antigravity/agents/<PAPERCLIP_AGENT_ID>. So two agents that run
# at once do not change each other's token files or skills link. A GEMINI_HOME
# from the caller is ignored. Every agent on the runner shares one user, so
# every agent can still read and change every agent's directory, transcripts
# included, also while a server runs. It holds no secret.
# Installed as /usr/local/bin/agy-acp (the server) and as
# /usr/local/bin/agy-cli-acp (the CLI) by the Dockerfile, which fills in the
# real program and its kind.
set -eu

real=@AGY_REAL@
# server: the agy ACP server (agy_acp_server.par). cli: the agy CLI, started
# as `agy acp` (DIL-1173). The server offers non-Gemini models only to a
# short list of editors (acp_server/model_selection.py,
# supports_third_party_models, in 1.4.3 and 1.5.2), so Paperclip gets
# Gemini only. The CLI has no such list.
kind=@AGY_KIND@
case $kind in
  server | cli) ;;
  *)
    echo "agy-acp: unknown kind $kind" >&2
    exit 69
    ;;
esac
# Until a live probe shows that the CLI honours the filter's disabledTools
# (DIL-1173), only an agent with AGY_CLI_PROBE=1 in its env starts the CLI.
# Without that check a CLI agent could start work that outlives the run
# (DIL-1201).
if [ "$kind" = cli ] && [ "${AGY_CLI_PROBE:-}" != 1 ]; then
  echo "agy-cli-acp: the agy CLI is for a probe agent only; set AGY_CLI_PROBE=1 in the agent's env (DIL-1173)" >&2
  exit 69
fi
# No start when the workspace has .agents/hooks.json (DIL-1204, case c).
# agy loads hooks from there, and a hook runs commands outside the run
# guard and may override the CLI's tool gate. A run or a repository it
# checks out can add the file. The check runs first, before the wrapper
# takes a slot or changes a file, and logs one `run-guard:
# event=hooks_refused` line (agy-acp/workspace-hooks.mjs). The filter also
# checks the cwd of each session request. Any failure of the check also
# refuses.
hooks_rc=0
/usr/local/bin/node /usr/local/lib/agy-acp/workspace-hooks.mjs . "$kind" || hooks_rc=$?
if [ "$hooks_rc" -ne 0 ]; then
  [ "$hooks_rc" -eq 77 ] || echo "agy-acp: the workspace hooks check failed (exit $hooks_rc); this run does not start" >&2
  exit 77
fi
broker=${AGY_BROKER_URL:-http://agy-broker.paperclip-agents.svc.cluster.local:8787}
ca=${AGY_BROKER_CA:-/etc/paperclip-runner/agy/ca.crt}
caller_secret_file=${AGY_BROKER_CALLER_SECRET:-/run/secrets/agy-broker-caller/secret}
home_root=${AGY_HOME_ROOT:-/home/node/.antigravity}

# Paperclip sets PAPERCLIP_AGENT_ID for every run (buildPaperclipEnv in
# packages/adapter-utils/src/server-utils.ts:3308, which the ACP engine uses
# in acpx-engine/execute.ts:2025). Only a lowercase UUID makes a path: no
# fallback to a shared home, which would bring back the race between agents.
h='[0-9a-f]'
case ${PAPERCLIP_AGENT_ID:-} in
  $h$h$h$h$h$h$h$h-$h$h$h$h-$h$h$h$h-$h$h$h$h-$h$h$h$h$h$h$h$h$h$h$h$h) ;;
  *)
    echo "agy-acp: PAPERCLIP_AGENT_ID is missing or not a UUID; no GEMINI_HOME for this run" >&2
    exit 69
    ;;
esac
GEMINI_HOME=$home_root/agents/$PAPERCLIP_AGENT_ID

if [ ! -r "$ca" ]; then
  echo "agy-acp: the broker CA $ca is missing" >&2
  exit 69
fi
# The caller secret: hex only, so that it goes into a URL unchanged. It is
# read with builtins and never put on a command line, where every process on
# the node could see it in /proc.
caller_secret=
if [ -r "$caller_secret_file" ]; then
  IFS= read -r caller_secret <"$caller_secret_file" || true
fi
case $caller_secret in
  '' | *[!0-9a-f]*)
    echo "agy-acp: the broker caller secret $caller_secret_file is missing or not hex" >&2
    exit 69
    ;;
esac
# The broker URL with the secret as user info: agy's clients send it as
# Proxy-Authorization on each CONNECT (checked with agy 1.4.3).
case $broker in
  *://*@*)
    echo "agy-acp: AGY_BROKER_URL must not carry user info" >&2
    exit 69
    ;;
  *://*) proxy="${broker%%://*}://agy:$caller_secret@${broker#*://}" ;;
  *)
    echo "agy-acp: AGY_BROKER_URL is not a URL" >&2
    exit 69
    ;;
esac

# A slot for each agy run (DIL-1187): at most N servers run at once on this
# runner, N from `max-concurrent` in the agy mount (1 to 16), default 3. The
# runs share one Gemini quota, so this is a safety cap. One run per agent at
# a time comes from Paperclip (the agent's heartbeat.maxConcurrentRuns 1),
# and each agent has its own GEMINI_HOME, so runs of different agents do not
# need to wait for each other.
#
# The lock files are in the image. root owns the directory and the files,
# and the wrapper opens them read-only, so an agent cannot plant, replace or
# truncate them. An agent can still hold one (it is the same user), so this
# is a cooperative limit.
#
# A run that finds every slot busy waits, but not for long. Paperclip gives
# the ACP handshake (start, initialize and session/new) 60 s
# (ACPX_HANDSHAKE_TIMEOUT_MS, Paperclip 2026.1117.0
# packages/adapter-utils/src/acpx-engine/constants.ts:13), and the wait
# counts against it. So the default wait is 30 s. Then the run fails with
# exit 75 and the reason on stderr. AGY_SLOT_WAIT_MAX (seconds, 0 to 3600)
# changes the wait. Above about 45 s, the handshake times out first.
slot_dir=/usr/local/lib/agy-acp/slots
slots_file=${AGY_SLOTS_FILE:-/etc/paperclip-runner/agy/max-concurrent}
slots=3
# Only digits, 1 to 16 (a trailing newline is fine). Anything else, such
# as "-3" or "1.5", gets a warning and the default.
if [ -r "$slots_file" ]; then
  n=$(cat "$slots_file")
  case $n in
    '' | *[!0-9]* | ???*) n=0 ;;
  esac
  if [ "$n" -ge 1 ] && [ "$n" -le 16 ]; then
    slots=$n
  else
    echo "agy-acp: ignoring max-concurrent in $slots_file (want 1 to 16); using $slots" >&2
  fi
fi
max_wait=30
case ${AGY_SLOT_WAIT_MAX:-} in
  '') ;;
  *[!0-9]* | ?????*)
    echo "agy-acp: ignoring AGY_SLOT_WAIT_MAX (want 0 to 3600); using $max_wait" >&2
    ;;
  *)
    if [ "$AGY_SLOT_WAIT_MAX" -le 3600 ]; then
      max_wait=$AGY_SLOT_WAIT_MAX
    else
      echo "agy-acp: ignoring AGY_SLOT_WAIT_MAX (want 0 to 3600); using $max_wait" >&2
    fi
    ;;
esac
# A signal while the run waits ends the run. It has no slot yet.
trap 'exit 130' INT TERM HUP
waited=0
slot=
while :; do
  i=1
  while [ "$i" -le "$slots" ]; do
    # Try the open in a subshell first: a failed redirection on `exec` ends
    # this shell without a clear message.
    if ! (: <"$slot_dir/$i") 2>/dev/null; then
      echo "agy-acp: cannot open the slot lock $slot_dir/$i" >&2
      exit 69
    fi
    exec 9<"$slot_dir/$i"
    if flock -n 9; then
      slot=$i
      break
    fi
    exec 9<&-
    i=$((i + 1))
  done
  [ -n "$slot" ] && break
  # A cancelled run's process-session wrapper (the parent) goes away. Then
  # stop, and do not start the server.
  if ! kill -0 "$PPID" 2>/dev/null; then
    exit 129
  fi
  if [ $((waited % 10)) -eq 0 ]; then
    echo "agy-acp: all $slots agy slots on this runner are busy; waiting (${waited}s of ${max_wait}s)" >&2
  fi
  if [ "$waited" -ge "$max_wait" ]; then
    echo "agy-acp: no agy slot is free after ${waited}s; giving up" >&2
    exit 75
  fi
  sleep 1
  waited=$((waited + 1))
done

umask 077
# The CLI keeps its token in antigravity-cli/antigravity-oauth-token
# (Paperclip antigravity-auth.ts ANTIGRAVITY_CLI_TOKEN_FILE).
if [ "$kind" = cli ]; then
  state="$GEMINI_HOME/antigravity-cli"
  token_file=antigravity-oauth-token
else
  state="$GEMINI_HOME/antigravity-acp"
  token_file=acp_token.json
fi
mkdir -p "$state"
token_tmp="$state/.$token_file.$$"
cli_tmp="$token_tmp.cli"
settings_tmp="$state/.settings.json.$$"
bundle="$GEMINI_HOME/ca-bundle.crt"
bundle_tmp="$bundle.$$"
skills="$GEMINI_HOME/config/skills"
skills_tmp="$skills.$$"
hooks="$GEMINI_HOME/config/hooks.json"
hooks_tmp="$hooks.$$"
# A signal must run the EXIT trap, which removes the temporary files. sh
# runs the EXIT trap on `exit`, but not when a signal kills it.
trap 'exit 130' INT TERM HUP
trap 'rm -f "$token_tmp" "$cli_tmp" "$settings_tmp" "$bundle_tmp" "$skills_tmp" "$hooks_tmp"' EXIT

# Rewritten before every start, so that the server starts from known files:
# a missing or changed token file or setting makes the server wait for a
# browser sign-in until the run times out. The files hold no secret: the
# broker serves dummy tokens and public client IDs. --noproxy: this request
# goes to the broker itself, never through a proxy that the caller has set.
# The header goes in through curl's config on stdin, not its arguments.
if ! printf 'header = "Proxy-Authorization: Basic %s"\n' \
  "$(printf 'agy:%s' "$caller_secret" | base64 -w0)" \
  | curl -fsS --noproxy '*' --max-time 10 -K - "$broker/dummy-credentials" >"$token_tmp"; then
  echo "agy-acp: the broker at $broker does not answer" >&2
  exit 69
fi
if [ "$kind" = cli ]; then
  # The CLI's token format (Paperclip antigravity-auth.ts
  # antigravityCliStoredTokenFromCanonical): the broker's dummy refresh
  # token, and an access token that expired long ago, so that the CLI
  # refreshes it through the broker at start.
  # The refresh token must be 1 to 16384 printable characters, as upstream
  # requires (safeTokenText).
  if ! /usr/local/bin/node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; }).on("end", () => {
      let c;
      try { c = JSON.parse(s); } catch { process.exit(1); }
      const r = c?.refresh_token;
      if (typeof r !== "string" || !/^[^\x00-\x20\x7f]{1,16384}$/.test(r)) process.exit(1);
      process.stdout.write(JSON.stringify({
        token: { access_token: "expired", token_type: "Bearer",
          refresh_token: c.refresh_token, expiry: "2000-01-01T00:00:00Z" },
        auth_method: "consumer",
      }) + "\n");
    });' <"$token_tmp" >"$cli_tmp"; then
    echo "agy-acp: the broker's credentials have no valid refresh token" >&2
    exit 69
  fi
  mv -f "$cli_tmp" "$token_tmp"
fi
mv -f "$token_tmp" "$state/$token_file"
if [ "$kind" = server ]; then
  printf '{"auth":{"type":"oauth-personal"}}\n' >"$settings_tmp"
  mv -f "$settings_tmp" "$state/settings.json"
fi
cat /etc/ssl/certs/ca-certificates.crt "$ca" >"$bundle_tmp"
mv -f "$bundle_tmp" "$bundle"
# Skills. Paperclip copies the agent's skills to $HOME/.gemini/skills for
# each run, the Gemini CLI's path. agy 1.4.3 does not read that path. It
# reads $GEMINI_HOME/config/skills and $GEMINI_HOME/antigravity-cli/skills,
# and .gemini/skills and .agents/skills under the session's cwd
# (acp_server/server.py resolve_skills_paths, acp_server/paths.py). So
# config/skills becomes a link to this run's directory. Without that
# directory the link goes, so a run never sees the skills of an older run.
# GEMINI_HOME is the agent's own, so only a second run of the same agent
# at once could change the link. Paperclip runs one at a time per agent
# (heartbeat.maxConcurrentRuns 1).
# A real directory at config/skills goes: another agent (the same user)
# could plant one there with its own skills. rm -rf does not follow links
# inside it.
mkdir -p "$GEMINI_HOME/config"
if [ -d "$skills" ] && [ ! -L "$skills" ]; then
  echo "agy-acp: $skills is a directory, not a link; replacing it" >&2
  rm -rf -- "$skills"
fi
if case ${HOME:-} in /*) true ;; *) false ;; esac \
  && [ -d "$HOME/.gemini/skills" ]; then
  # A link that a killed start left behind would make ln fail.
  rm -f "$skills_tmp"
  ln -s "$HOME/.gemini/skills" "$skills_tmp"
  mv -Tf "$skills_tmp" "$skills"
else
  rm -f "$skills"
fi
# The tool gate of the CLI (DIL-1215). The CLI ignores the filter's
# disabledTools, so a PreToolUse hook in config/hooks.json runs
# tool-gate.mjs before each tool call, and it denies the tools that can
# start work which outlives the run. With AGY_ACP_ALLOW_SUBAGENTS=1 it
# keeps the sub-agent tools, as the filter does for the server. Written
# before every start, so a file that a run changed does not stay. A
# directory planted at that path goes, as at config/skills; mv -T then
# fails, and the start stops, rather than put the file inside it. The
# agent is the same user and can change the file during a run, so this is
# not a hard limit (README, the agy CLI). "timeout" is in seconds (the
# hooks doc in the agy CLI 1.5.19 binary; the default is 30).
if [ "$kind" = cli ]; then
  gate_args=
  [ "${AGY_ACP_ALLOW_SUBAGENTS:-}" = 1 ] && gate_args=' --allow-subagents'
  if [ -d "$hooks" ] && [ ! -L "$hooks" ]; then
    echo "agy-acp: $hooks is a directory, not a file; replacing it" >&2
    rm -rf -- "$hooks"
  fi
  rm -f "$hooks_tmp"
  printf '{"paperclip-tool-gate":{"PreToolUse":[{"matcher":"","hooks":[{"type":"command","command":"/usr/local/bin/node /usr/local/lib/agy-acp/tool-gate.mjs%s","timeout":10}]}]}}\n' \
    "$gate_args" >"$hooks_tmp"
  mv -Tf "$hooks_tmp" "$hooks"
fi
trap - EXIT

AGY_ACP_FORCE_FILE_STORAGE=1
if [ "$kind" = cli ]; then
  # The CLI's names for the same (Paperclip antigravity-models.test.ts): a
  # token file, not the keyring, and no update of the pinned build. Without
  # a D-Bus session the CLI uses the file anyway.
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
  AGY_CLI_DISABLE_AUTO_UPDATE=1
  export AGY_CLI_FORCE_FILE_TOKEN_STORAGE AGY_CLI_DISABLE_AUTO_UPDATE
  unset DBUS_SESSION_BUS_ADDRESS
  # Paperclip passes the agent's model only as GEMINI_MODEL, which the CLI
  # does not read. The filter sets it on each session (session-model.mjs).
  # Without a model the CLI keeps its default.
  if [ -n "${GEMINI_MODEL:-}" ]; then
    AGY_SESSION_MODEL=$GEMINI_MODEL
    export AGY_SESSION_MODEL
  fi
fi
# The broker is the proxy for the server and for every process it starts,
# the commands that it runs for an agent included. The server reads its
# proxy only from the environment, so its children inherit it. The broker
# keeps only agy's three Google hosts and sends every other host through
# the runner's egress proxy (agent-egress, DIL-888), so an agent's git or
# curl gets the same allowlist as under the other engines (DIL-993).
# NODE_USE_ENV_PROXY=1 from /etc/profile (DIL-888) reaches this tree too, so
# a Node process that agy starts also sends its HTTPS through the broker.
# The URL carries the caller secret, so these processes can use the broker
# too. They run as the agent's user, which can read the secret file anyway.
HTTPS_PROXY=$proxy
https_proxy=$proxy
# The runner's list from /etc/profile: cluster names stay direct, as for
# the other engines, and the NetworkPolicy decides which of them a run
# reaches. Through the broker they would go to agent-egress, which cannot
# reach private addresses.
NO_PROXY=localhost,127.0.0.1,::1,.svc,.cluster.local
no_proxy=$NO_PROXY
HTTPLIB2_CA_CERTS=$bundle
SSL_CERT_FILE=$bundle
REQUESTS_CA_BUNDLE=$bundle
# The filter names the kind in its hooks_refused line.
AGY_ACP_KIND=$kind
export GEMINI_HOME AGY_ACP_KIND AGY_ACP_FORCE_FILE_STORAGE HTTPS_PROXY https_proxy NO_PROXY \
  no_proxy HTTPLIB2_CA_CERTS SSL_CERT_FILE REQUESTS_CA_BUNDLE
# --uid= is the argument list that Paperclip 2026.1117.0 pins for the linux
# server builds (antigravity-distributions.json). Google does not document
# it; keep it with the pin. The CLI gets the arguments that Paperclip gives
# it (antigravity-auth.ts): acp, --gemini-dir and --disable-telemetry. The
# last one keeps it off play.googleapis.com, which the runner cannot reach.
# The filter's disabledTools is the server's request field
# (_meta.antigravity). The CLI ignores it (probe PCL-434); the tool gate in
# config/hooks.json above blocks those tools for the CLI (DIL-1215).
# mcp-filter.mjs starts the server and removes the HTTP and SSE MCP servers
# from the session requests. Paperclip sends its own servers on each run on
# an issue; the runner cannot reach them, and agy stops without them
# (DIL-1006). It also disables the built-in tools that can start work which
# outlives the run: the timer and the workflows, and the sub-agents unless
# AGY_ACP_ALLOW_SUBAGENTS is 1 (DIL-1201).
#
# This shell keeps the slot's lock until the server ends, so it does not
# exec. The server gets the lock's descriptor closed, so a process that a
# run leaves behind does not keep the slot. sh gives a background command
# /dev/null as stdin, so the server gets this shell's stdin (the ACP
# channel) back through descriptor 3. The shell sends TERM, INT and HUP on
# to the server, waits for it, and exits with its status.
# Paperclip's process-session wrapper stops a session with TERM to this
# shell, then KILL after 3 s. KILL ends this shell and frees the slot while
# the server can still run. The run guard (run-guard/run-guard.mjs,
# DIL-1204) between this shell and the filter sees that its parent is gone
# and stops every process of the run, and the lease's end stops every
# process of the lease (sandbox-ssh, stopProcessesScript). The guard also
# ends a run that takes too long or gives no output.
exec 3<&0
child=
pending=
self_exe=$(readlink "/proc/$$/exe" 2>/dev/null || true)
# send <signal>: to the server. sh loses a signal that reaches its child
# between fork and exec (checked with dash 0.5), so wait until the child
# is no longer this shell's program, at most 2 s.
send() {
  w=0
  while [ "$w" -lt 40 ] && [ -n "$self_exe" ] \
    && [ "$(readlink "/proc/$child/exe" 2>/dev/null || true)" = "$self_exe" ]; do
    sleep 0.05
    w=$((w + 1))
  done
  kill -"$1" "$child" 2>/dev/null || true
}
# A signal that comes before child is set is kept, and sent to the server as
# soon as it has started.
forward() {
  if [ -n "$child" ]; then
    send "$1"
  else
    pending=$1
  fi
}
trap 'forward TERM' TERM
trap 'forward INT' INT
trap 'forward HUP' HUP
if [ "$kind" = cli ]; then
  set -- "$real" acp --gemini-dir "$GEMINI_HOME" --disable-telemetry "$@"
else
  set -- "$real" --uid= "$@"
fi
/usr/local/bin/run-guard /usr/local/bin/node /usr/local/lib/agy-acp/mcp-filter.mjs "$@" <&3 3<&- 9<&- &
child=$!
exec 3<&-
if [ -n "$pending" ]; then
  send "$pending"
fi
while :; do
  rc=0
  wait "$child" || rc=$?
  # A trapped signal ends `wait` early, and the server still runs.
  kill -0 "$child" 2>/dev/null || break
done
exit "$rc"
