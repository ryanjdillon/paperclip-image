#!/bin/sh
# pi through a slot: at most N pi processes run at once on this runner. Its
# pi agents share one gateway key with other clients. airouter has no limit
# on parallel requests, only a maximum request rate and a cache-hit
# requirement (owner, 2026-12-30), so the slots are our own limit: a busy
# board must not use up the shared request rate. N comes from the
# deployment's pi mount (`max-concurrent`, 1 to 16), default 2. A run that
# finds every slot busy waits for one.
#
# This shell holds the slot's lock and runs pi with the lock's descriptor
# closed, so a background process that a run leaves behind does not keep the
# slot. The lock files are opened for append, so a symlink planted in their
# place cannot truncate anything. It is a cooperative limit (an agent on the
# runner can get around it); the gateway's and the upstream's rate limits
# are the hard ones.
# pi runs through the run guard (run-guard/run-guard.mjs, DIL-1204), which
# ends a run that takes too long or gives no output, and stops the processes
# that the run leaves behind.
# Installed as /usr/local/bin/pi by the Dockerfile, which fills in the real pi.
set -eu

real=@PI_REAL@
guard=/usr/local/bin/run-guard

# The image's own pi extensions: web_search (DIL-994) and the MCP tools
# (mcp.ts, DIL-1089). Paperclip's pi_local adapter starts pi with
# `--tools read,bash,edit,write,grep,find,ls`, an allowlist that also applies
# to extension tools, and it can point PI_CODING_AGENT_DIR at its own
# directory, so neither auto-discovery nor a tool that is not on the list
# reaches a run. So, for an agent run (the first argument is an option, not
# a subcommand such as `install`), add `-e <extension>` for each extension
# and add the extension tools to each `--tools`/`-t` list.
#
# The flags, from pi 0.74's dist/cli/args.js: `--tools`/`-t` take the next
# argument as the list (:74); `--no-tools`/`-nt` (:68) and
# `--no-extensions`/`-ne` (:107) are real flags. pi does not read
# `--tools=x` as a tool list: a `--name=value` argument becomes an unknown
# (extension) flag (:150-153), so the wrapper leaves it alone too.
#
# The arguments stay as they are with `--no-extensions` or `--no-tools`. An
# empty list (`--tools ""`) stays empty. The wrapper stops reading options at
# `--`; the arguments after it pass through unchanged.
ws_ext=/opt/pi-extensions/web-search.ts
mcp_ext=/opt/pi-extensions/mcp.ts
mcp_conf=${PI_MCP_CONFIG:-/etc/paperclip-runner/pi/mcp.json}

# The MCP tool names for this agent, as mcp.ts registers them:
# `<server>__<tool>` with `-` as `_`, from each server in mcp.json that
# allows PAPERCLIP_AGENT_ID (or every agent). mcp.ts makes the same names;
# keep the two in step. A name that mcp.ts does not register (the server is
# down, or has no such tool) does nothing on the list. A file that jq cannot
# read gives no names and one warning.
mcp_tools() {
  [ -r "$mcp_conf" ] || return 0
  jq -r --arg id "${PAPERCLIP_AGENT_ID:-}" '
    .servers[]?
    | select(type == "object")
    | select((.name | type) == "string" and (.name | test("^[a-z0-9][a-z0-9-]{0,31}$")))
    | select(.agents == null
        or ((.agents | if type == "array" then . elif type == "object" then keys else [] end)
            | index($id) != null and $id != ""))
    | .name as $s
    | (.tools // [])[]?
    | select(type == "string" and test("^[A-Za-z0-9_-]{1,64}$"))
    | "\($s)__\(.)" | gsub("-"; "_")
    | select(length <= 64)
  ' "$mcp_conf" 2>/dev/null || echo "pi: $mcp_conf is not valid JSON; no MCP tools" >&2
}

case "${1:-}" in
  -*)
    add=1
    for a do
      case "$a" in
        --) break ;;
        --no-extensions | -ne | --no-tools | -nt) add=0 ;;
      esac
    done
    exts=
    extra=
    if [ "$add" = 1 ]; then
      if [ -r "$ws_ext" ]; then
        exts=$ws_ext
        extra=web_search
      fi
      # mcp.ts only for an agent that gets MCP tools: pi then does not
      # compile it for every other run.
      if [ -r "$mcp_ext" ]; then
        names=$(mcp_tools | tr '\n' ' ')
        case "$names" in
          *[!\ ]*)
            exts="$exts $mcp_ext"
            extra="$extra $names"
            ;;
        esac
      fi
    fi
    if [ -n "$exts" ]; then
      tools_next=0
      first=1
      rest=0
      for a do
        if [ "$first" = 1 ]; then
          set --
          for e in $exts; do
            set -- "$@" -e "$e"
          done
          first=0
        fi
        if [ "$rest" = 1 ]; then
          :
        elif [ "$tools_next" = 1 ]; then
          # A list with at least one name gets each extension tool that it
          # does not have yet.
          case "$a" in
            *[!,[:space:]]*)
              for t in $extra; do
                case ",$a," in
                  *,"$t",*) ;;
                  *) a="$a,$t" ;;
                esac
              done
              ;;
          esac
          tools_next=0
        else
          case "$a" in
            --) rest=1 ;;
            --tools | -t) tools_next=1 ;;
          esac
        fi
        set -- "$@" "$a"
      done
    fi
    ;;
esac

# pi started by a pi run (its bash tool sets PI_CODING_AGENT) belongs to that
# run's slot; waiting for another would deadlock when every slot is a parent.
if [ "${PI_CODING_AGENT:-}" = true ]; then
  exec "$real" "$@"
fi

conf=${PI_SLOTS_FILE:-/etc/paperclip-runner/pi/max-concurrent}
slots=2
if [ -r "$conf" ]; then
  n=$(tr -dc 0-9 <"$conf" | cut -c1-3)
  if [ -n "$n" ] && [ "$n" -ge 1 ] && [ "$n" -le 16 ]; then
    slots=$n
  else
    echo "pi: ignoring max-concurrent in $conf (want 1 to 16); using $slots" >&2
  fi
fi

# The longest a run waits for a slot before giving up (seconds).
max_wait=${PI_SLOT_WAIT_MAX:-3600}
dir=/tmp/pi-slots
mkdir -p "$dir"
waited=0
while :; do
  i=1
  while [ "$i" -le "$slots" ]; do
    exec 9>>"$dir/$i"
    if flock -n 9; then
      rc=0
      "$guard" "$real" "$@" 9>&- || rc=$?
      exit "$rc"
    fi
    exec 9>&-
    i=$((i + 1))
  done
  # A cancelled run's session is gone, but nothing signals this shell (no
  # TTY, so no SIGHUP): stop once the parent (the SSH session) has exited,
  # and say so on stderr every half minute, which also ends this shell
  # (SIGPIPE) once the session's stderr is closed.
  if ! kill -0 "$PPID" 2>/dev/null; then
    exit 129
  fi
  if [ $((waited % 30)) -eq 0 ]; then
    echo "pi: all $slots pi slots on this runner are busy; waiting (${waited}s)" >&2
  fi
  if [ "$waited" -ge "$max_wait" ]; then
    echo "pi: no pi slot free after ${waited}s; giving up" >&2
    exit 75
  fi
  sleep 2
  waited=$((waited + 2))
done
