#!/bin/sh
# Checks that no run can change a shell startup file in the home (DIL-1205).
#
# Every run on a runner uses the same UID and the same home. Paperclip's ssh
# driver sources ~/.profile, ~/.bash_profile (or else ~/.bashrc) and
# ~/.zprofile before each command, and sandbox-ssh sources ~/.profile. bash
# and zsh read the others. So a startup file that one run writes would steer
# every later run of every agent on the runner, before any wrapper starts.
#
# The deployment must mount a read-only file over each path below. The kernel
# then refuses every change: a write (read-only mount, root-owned file), and
# also unlink, rename and replace (a mount point is busy, EBUSY), although
# the agent user owns the home. The agent user cannot unmount (no
# CAP_SYS_ADMIN). A file that root owns but that is not a mount point is not
# sufficient: the owner of a directory can rename or delete any file in it.
#
# For each path this script requires: not a symlink, a regular file, a mount
# point in mountinfo whose newest mount is read-only, and not writable by the
# current user. If one check fails, it prints all failures and exits 1, and
# the entrypoint does not start sshd.
#
#   startup-files-check [mountinfo]   check $HOME (default /proc/self/mountinfo)
#   startup-files-check --list        print the paths, one per line
set -eu

files='.profile
.bash_profile
.bash_login
.bashrc
.bash_logout
.zshenv
.zprofile
.zshrc
.zlogin
.zlogout'

if [ "${1:-}" = --list ]; then
  printf '%s\n' "$files"
  exit 0
fi

mountinfo=${1:-/proc/self/mountinfo}
home=${HOME:?}
if [ ! -r "$mountinfo" ]; then
  echo "startup-files-check: cannot read $mountinfo" >&2
  exit 1
fi

failed=0
fail() {
  echo "startup-files-check: $1" >&2
  failed=1
}

for f in $files; do
  p="$home/$f"
  if [ -L "$p" ]; then
    fail "$p is a symlink"
    continue
  fi
  if [ ! -f "$p" ]; then
    fail "$p is not a regular file"
    continue
  fi
  # Field 5 is the mount point, field 6 its options. With more than one
  # mount on a path, the last line is the mount that is visible.
  opts=$(awk -v t="$p" '$5 == t { o = $6 } END { print o }' "$mountinfo")
  if [ -z "$opts" ]; then
    fail "$p is not a mount point"
    continue
  fi
  case ",$opts," in
    *,ro,*) ;;
    *) fail "$p is mounted read-write ($opts)" ; continue ;;
  esac
  if [ -w "$p" ]; then
    fail "$p is writable by UID $(id -u)"
  fi
done

if [ "$failed" -ne 0 ]; then
  echo "startup-files-check: mount a read-only file at each of these paths in $home:" >&2
  printf '  %s\n' $files >&2
  exit 1
fi
