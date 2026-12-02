#!/bin/sh
# Build-time tests for the argument changes in pi-slot.sh (DIL-994,
# DIL-1089). The Dockerfile runs this with the wrapper's real pi replaced by
# a stub that prints each argument as [arg], one line per run:
#   pi-slot.test.sh <wrapper> <web-search extension> <mcp extension>
# The wrapper adds the mcp extension only for an agent that gets MCP tools.
set -eu

wrapper=$1
ws=$2
mcp=$3
fail=0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# No mcp.json for the web_search tests.
PI_MCP_CONFIG=$tmp/absent.json
export PI_MCP_CONFIG
unset PAPERCLIP_AGENT_ID

check() {
  want=$1
  shift
  got=$(PI_SLOTS_FILE=/nonexistent "$wrapper" "$@")
  if [ "$got" != "$want" ]; then
    printf 'FAIL: pi %s\n  want %s\n  got  %s\n' "$*" "$want" "$got" >&2
    fail=1
  fi
}

e="[-e][$ws]"
em="[-e][$ws][-e][$mcp]"

# Paperclip's pi_local run and its environment test.
check "$e[--mode][json][-p][--tools][read,bash,edit,write,grep,find,ls,web_search][do it]" \
  --mode json -p --tools read,bash,edit,write,grep,find,ls "do it"
check "$e[-p][Respond with hello.][--tools][read,web_search]" -p "Respond with hello." --tools read
# The short form, and a list that already has web_search.
check "$e[-t][read,web_search]" -t read
check "$e[--tools][web_search,read]" --tools web_search,read
# Each list gets web_search (pi keeps the last one).
check "$e[--tools][read,web_search][-t][bash,web_search]" --tools read -t bash
# An empty list stays empty.
check "$e[--tools][]" --tools ""
check "$e[--tools][ , ]" --tools " , "
# pi does not read --tools=x as a tool list, so neither does the wrapper.
check "$e[--tools=read]" --tools=read
# Arguments with spaces stay whole.
check "$e[--append-system-prompt][a b  c][--tools][read,web_search][one two]" \
  --append-system-prompt "a b  c" --tools read "one two"
# After --, nothing changes, and --no-* there does not count.
check "$e[--tools][read,web_search][--][--tools][x][--no-tools]" --tools read -- --tools x --no-tools
# A value that looks like --: the next argument after --tools is the list.
check "$e[--tools][--,web_search]" --tools --
# --no-tools and --no-extensions (long and short): unchanged.
check "[--no-tools][--tools][read]" --no-tools --tools read
check "[-nt][-t][read]" -nt -t read
check "[--tools][read][--no-extensions]" --tools read --no-extensions
check "[-ne][--tools][read]" -ne --tools read
# A subcommand: unchanged.
check "[install][npm:foo][--tools][read]" install npm:foo --tools read
check "[list]" list
# --version and --help: only -e is added, which pi ignores for them.
check "$e[--version]" --version
check "$e[--help]" --help
# No arguments: unchanged.
check ""

# MCP tools (DIL-1089): the names of each server in mcp.json that allows
# PAPERCLIP_AGENT_ID, as `<server>__<tool>` with `-` as `_`.
cat >"$tmp/mcp.json" <<'EOF'
{"servers": [
  {"name": "cad-build123d", "url": "http://gw/cad-build123d", "tools": ["render_view", "execute"],
   "agents": {"agent-a": "Mechanical Design Engineer", "agent-b": "Design Reviewer"}},
  {"name": "listed", "url": "http://gw/l", "tools": ["x"], "agents": ["agent-b"]},
  {"name": "open", "url": "http://gw/o", "tools": ["y-z"]},
  {"name": "Bad Name", "url": "http://gw/b", "tools": ["q"]},
  {"name": "badtool", "url": "http://gw/t", "tools": ["a b", 7, "ok"]},
  {"name": "badagents", "url": "http://gw/a", "tools": ["n"], "agents": "agent-a"}
]}
EOF
PI_MCP_CONFIG=$tmp/mcp.json
cad="cad_build123d__render_view,cad_build123d__execute"
PAPERCLIP_AGENT_ID=agent-a
export PAPERCLIP_AGENT_ID
check "$em[-p][--tools][read,web_search,$cad,open__y_z,badtool__ok][x]" -p --tools read x
PAPERCLIP_AGENT_ID=agent-b
check "$em[--tools][read,web_search,$cad,listed__x,open__y_z,badtool__ok]" --tools read
# A name already on the list is not added again.
check "$em[--tools][listed__x,read,web_search,$cad,open__y_z,badtool__ok]" --tools listed__x,read
PAPERCLIP_AGENT_ID=other
check "$em[--tools][read,web_search,open__y_z,badtool__ok]" --tools read
PAPERCLIP_AGENT_ID=
check "$em[--tools][read,web_search,open__y_z,badtool__ok]" --tools read
unset PAPERCLIP_AGENT_ID
check "$em[--tools][read,web_search,open__y_z,badtool__ok]" --tools read
# --no-tools: unchanged.
check "[--no-tools][--tools][read]" --no-tools --tools read
# A file that is not valid JSON: no MCP names and no mcp extension, and one
# warning on stderr.
echo '{ not json' >"$tmp/bad.json"
PI_MCP_CONFIG=$tmp/bad.json
check "$e[--tools][read,web_search]" --tools read
err=$("$wrapper" --tools read 2>&1 >/dev/null)
if [ "$err" != "pi: $tmp/bad.json is not valid JSON; no MCP tools" ]; then
  printf 'FAIL: bad mcp.json warning\n  got  %s\n' "$err" >&2
  fail=1
fi
# An agent that no server allows: no mcp extension.
cat >"$tmp/only.json" <<'EOF'
{"servers": [{"name": "cad", "url": "http://gw/cad", "tools": ["x"], "agents": ["agent-a"]}]}
EOF
PI_MCP_CONFIG=$tmp/only.json
PAPERCLIP_AGENT_ID=agent-b
export PAPERCLIP_AGENT_ID
check "$e[--tools][read,web_search]" --tools read
PAPERCLIP_AGENT_ID=agent-a
check "$em[--tools][read,web_search,cad__x]" --tools read
unset PAPERCLIP_AGENT_ID
PI_MCP_CONFIG=$tmp/absent.json

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "pi-slot.sh argument tests: ok"
