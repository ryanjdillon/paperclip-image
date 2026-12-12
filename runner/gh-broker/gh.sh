#!/bin/sh
# gh in front of the real gh (DIL-1047), installed as /usr/local/bin/gh.
# With a token in the environment (a managed run: Paperclip's launcher has
# set GH_TOKEN from gh-broker), it runs the real gh unchanged. Without one
# (a host-mode Legacy run), it asks gh-broker for a token first. The token
# goes to gh in GH_TOKEN, never in argv. If the broker has no token, gh runs
# without one, and gh-broker-client says why on stderr.
#
# It never shows the token to the agent (DIL-1162). A token in the model's
# context makes the gateway's secret scan refuse every later request of the
# run, so `gh auth token` is refused and `gh auth status` has its token
# masked.
real=@GH_REAL@
client=@GH_BROKER_CLIENT@
if [ -z "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
  if token=$("$client" token); then
    GH_TOKEN=$token
    export GH_TOKEN
  fi
  unset token
fi
if [ "${1:-}" = auth ]; then
  case ${2:-} in
    token)
      echo "gh: this runner does not print tokens. Run a gh command that uses the token instead." >&2
      exit 1
      ;;
    status)
      out=$("$real" "$@" 2>&1)
      rc=$?
      printf '%s\n' "$out" | sed -E \
        -e 's/(Token:[[:space:]]*).*/\1(hidden by the runner)/' \
        -e 's/("token"[[:space:]]*:[[:space:]]*")[^"]*"/\1(hidden by the runner)"/g'
      exit "$rc"
      ;;
  esac
fi
exec "$real" "$@"
