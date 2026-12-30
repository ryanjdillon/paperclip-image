#!/bin/sh
# Claude Code through the run guard (run-guard/run-guard.mjs, DIL-1204):
# the guard ends a run that takes too long or gives no output, and stops the
# processes that a run leaves behind. Paperclip's legacy SSH environment
# does neither for claude_local. Installed as /usr/local/bin/claude by the
# Dockerfile, which fills in the real program.
exec /usr/local/bin/run-guard @CLAUDE_REAL@ "$@"
