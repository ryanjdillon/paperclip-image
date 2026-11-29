#!/bin/bash
# The command of the runner container. It keeps the shared Nix store in
# order, then starts the runner.
#
# More than one runner pod can mount the same store volume. Nix locks each
# store path and its database, so two jobs can use the store at the same
# time. The garbage collector cannot see the roots of a job in another pod,
# so it must run only when no job uses the store:
#
# - Each runner holds a shared lock on /nix/var/arc-runner.lock for as long
#   as it runs. The runner and its jobs inherit the descriptor.
# - Before that, the runner tries to get the lock exclusively, without a
#   wait. If it gets the lock, no job runs: it removes the build directories
#   of killed jobs, and if the store is larger than
#   ARC_NIX_STORE_MAX_GIB (default 40), it collects all garbage. A job's GC
#   roots do not outlive its pod, so this empties the store, and the next
#   job downloads its closure again.
#
# Without a writable /nix (a scale set with no store volume), it only starts
# the runner. Logs give sizes only, never paths.
set -euo pipefail

lock=/nix/var/arc-runner.lock
max_gib="${ARC_NIX_STORE_MAX_GIB:-40}"

if [ -w /nix ]; then
  mkdir -p /nix/var
  exec 9>>"$lock"
  if flock --exclusive --nonblock 9; then
    rm -rf /nix/var/nix/builds
    if [ -d /nix/store ]; then
      used_kib="$(du -sxk /nix/store | cut -f1)"
      echo "arc-runner-start: store uses $((used_kib / 1024 / 1024)) GiB, limit ${max_gib} GiB"
      if [ "$used_kib" -gt $((max_gib * 1024 * 1024)) ]; then
        echo "arc-runner-start: collecting garbage"
        nix store gc --quiet
        used_kib="$(du -sxk /nix/store | cut -f1)"
        echo "arc-runner-start: store uses $((used_kib / 1024 / 1024)) GiB after GC"
      fi
    fi
  else
    echo "arc-runner-start: another job uses the store; no maintenance"
  fi
  # Converting the lock is not atomic: another runner can collect garbage
  # in between. Then this waits until it ends, before any job starts.
  flock --shared 9
fi

exec /home/runner/run.sh "$@"
