#!/bin/bash
# The command of the runner container. It keeps the shared Nix store in
# order, then starts the runner. A scale set must not override it.
#
# More than one runner pod can mount the same store volume. Nix locks each
# store path and its database, so two jobs can use the store at the same
# time. The garbage collector cannot see the roots of a job in another pod
# (its GC roots link into that pod's work directory, its runtime roots are
# in that pod's /proc, and temp roots are files named by PID, which another
# PID namespace can reuse). So the collector must run only when no job uses
# the store, and a job must not run it:
#
# - Each runner holds a shared lock on /nix/var/arc-runner.lock for as long
#   as it runs, also while it waits for a job. The runner and its jobs
#   inherit the descriptor.
# - Before that, the runner tries to get the lock exclusively, without a
#   wait. If it gets the lock, no other runner is alive: it removes the
#   build directories of killed jobs and the build logs, and if the store is
#   larger than ARC_NIX_STORE_MAX_GIB (default 40), it collects all garbage.
#   A job's GC roots do not outlive its pod, so this empties the store, and
#   the next job downloads its closure again.
# - Thus garbage is collected only when a runner starts with no other runner
#   alive. Keep minRunners at 0 or 1, or it never runs.
#
# Maintenance is best effort: a failure is logged, and the runner starts.
# Without a writable /nix (no store volume), it only starts the runner.
# Logs give sizes only, never paths.
set -uo pipefail

lock=/nix/var/arc-runner.lock
max_gib="${ARC_NIX_STORE_MAX_GIB:-40}"
[[ $max_gib =~ ^[0-9]+$ ]] || max_gib=40

log() { echo "arc-runner-start: $*"; }

store_gib() {
  local kib
  kib="$(du -sxk /nix/store 2>/dev/null | cut -f1)"
  echo $(( ${kib:-0} / 1024 / 1024 ))
}

maintain() {
  # A killed build can leave read-only directories.
  if [ -d /nix/var/nix/builds ]; then
    chmod -R u+w /nix/var/nix/builds 2>/dev/null
    rm -rf /nix/var/nix/builds || log "could not remove old build directories"
  fi
  rm -rf /nix/var/log/nix/drvs || log "could not remove build logs"
  [ -d /nix/store ] || return 0
  local used
  used="$(store_gib)"
  log "store uses ${used} GiB, limit ${max_gib} GiB"
  if [ "$used" -gt "$max_gib" ]; then
    log "collecting garbage"
    nix store gc --quiet || log "garbage collection failed"
    log "store uses $(store_gib) GiB after GC"
  fi
}

if [ -w /nix ] && mkdir -p /nix/var && exec 9>>"$lock"; then
  if flock --exclusive --nonblock 9; then
    maintain
  else
    log "another runner uses the store; no maintenance"
  fi
  # Converting the lock is not atomic: another runner can collect garbage
  # in between. Then this waits until it ends, before any job starts.
  flock --shared 9 || { log "cannot lock the store"; exit 1; }
fi

exec /home/runner/run.sh "$@"
