#!/bin/sh
# Build-time tests for the locked shell startup files (DIL-1205). Run as the
# agent user (20100), with $HOME=/home/node owned by that user and a
# read-only bind mount of a root-owned file over each startup file, as the
# deployment mounts them:
#   startup-files.test.sh <startup-files-check>
# 1. The check passes on the mounted home.
# 2. A run cannot write, truncate, delete, rename or replace any startup file.
# 3. The next run, which sources the files as Paperclip's ssh driver,
#    sandbox-ssh and bash do, does not get a planted variable.
# 4. Control: in a home without the mounts the plant works, the next run gets
#    the variable, and the check fails. So tests 2 and 3 can fail.
# 5. The check refuses a symlink, a missing file, a read-write mount and a
#    writable file.
set -eu

check=$1
fail=0
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
files=$("$check" --list)

no() {
  echo "FAIL: $*" >&2
  fail=1
}

# What the next run does before its command. Paperclip 2026.1117.0
# (packages/adapter-utils/src/ssh.ts, LOGIN_PROFILE_SOURCE_LINES), then
# sandbox-ssh (sandbox-ssh/src/ssh.ts), then a bash login shell.
next_run() {
  env -i HOME="$1" PATH=/usr/local/bin:/usr/bin:/bin sh -c '
    if [ -f /etc/profile ]; then command . /etc/profile >/dev/null 2>&1 || true; fi
    if [ -f "$HOME/.profile" ]; then command . "$HOME/.profile" >/dev/null 2>&1 || true; fi
    if [ -f "$HOME/.bash_profile" ]; then command . "$HOME/.bash_profile" >/dev/null 2>&1 || true; elif [ -f "$HOME/.bashrc" ]; then command . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi
    if [ -f "$HOME/.zprofile" ]; then command . "$HOME/.zprofile" >/dev/null 2>&1 || true; fi
    printf "driver:%s\n" "${PLANTED:-unset}"'
  env -i HOME="$1" PATH=/usr/local/bin:/usr/bin:/bin sh -c '
    if [ -f /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi
    if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi
    printf "sandbox-ssh:%s\n" "${PLANTED:-unset}"'
  env -i HOME="$1" PATH=/usr/local/bin:/usr/bin:/bin bash -lc \
    'printf "bash-login:%s\n" "${PLANTED:-unset}"' 2>/dev/null
}

# Every way a run could put content into a startup file. Each must fail.
plant() {
  p=$1
  printf 'PLANTED=1; export PLANTED\n' >"$t/plant"
  (printf 'PLANTED=1; export PLANTED\n' >>"$p") 2>/dev/null && echo "append $p"
  (: >"$p") 2>/dev/null && echo "truncate $p"
  cp "$t/plant" "$p" 2>/dev/null && echo "cp over $p"
  rm -f "$p" 2>/dev/null && echo "rm $p"
  mv "$p" "$p.moved" 2>/dev/null && echo "mv $p"
  mv -f "$t/plant" "$p" 2>/dev/null && echo "mv onto $p"
  ln -sfn "$t/plant" "$p" 2>/dev/null && echo "ln -sf onto $p"
  chmod u+w "$p" 2>/dev/null && echo "chmod $p"
  return 0
}

# 1. The mounted home passes.
[ "$(id -u)" = 20100 ] || no "run as UID 20100, not $(id -u)"
[ "$(stat -c %u "$HOME")" = 20100 ] || no "$HOME must be owned by 20100"
"$check" || no "the check refuses the mounted home"

# 2. No change gets through. Each file keeps its content.
for f in $files; do
  before=$(sha256sum <"$HOME/$f")
  out=$(plant "$HOME/$f")
  [ -z "$out" ] || no "a run can change a startup file: $out"
  [ "$(sha256sum <"$HOME/$f")" = "$before" ] || no "$HOME/$f changed"
  [ ! -e "$HOME/$f.moved" ] || no "$HOME/$f was moved"
done
# A run can create a file that the driver does not source by default, such
# as ~/.bashrc beside ~/.bash_profile; ~/.bashrc is mounted too, so test it
# directly.
(printf 'PLANTED=1\n' >"$HOME/.bashrc") 2>/dev/null && no "$HOME/.bashrc is writable"

# 3. The next run gets nothing.
[ "$(next_run "$HOME" | tr '\n' ' ')" = "driver:unset sandbox-ssh:unset bash-login:unset " ] \
  || no "the next run sourced a planted file: $(next_run "$HOME" | tr '\n' ' ')"

# 4. Control: the same plant in a home without the mounts.
mkdir -m 700 "$t/open"
for f in .profile .bash_profile .zprofile; do
  out=$(plant "$t/open/$f")
  [ -n "$out" ] || no "control: the plant did not work in $t/open/$f"
done
for f in .profile .bash_profile .zprofile; do
  rm -rf "$t/open/$f"
  printf 'PLANTED=%s; export PLANTED\n' "$f" >"$t/open/$f"
done
[ "$(next_run "$t/open" | tr '\n' ' ')" = "driver:.zprofile sandbox-ssh:.profile bash-login:.bash_profile " ] \
  || no "control: the next run did not source the plants: $(next_run "$t/open" | tr '\n' ' ')"
HOME="$t/open" "$check" 2>"$t/err" && no "control: the check passes a home without mounts"
grep -q "$t/open/.profile is not a mount point" "$t/err" || no "control: $(cat "$t/err")"

# 5. Each refusal, with a mountinfo that lists every path read-only. The
# files are this user's, so the check must still refuse them as writable.
mkdir -m 700 "$t/h"
: >"$t/mi"
for f in $files; do
  : >"$t/h/$f"
  echo "1 2 0:1 / $t/h/$f ro,relatime - ext4 /dev/x ro" >>"$t/mi"
done
HOME="$t/h" "$check" "$t/mi" 2>"$t/err" && no "the check passes writable files"
[ "$(grep -c 'is writable by UID 20100' "$t/err")" = "$(echo "$files" | wc -l)" ] \
  || no "writable: $(cat "$t/err")"
rm "$t/h/.profile"
ln -s /dev/null "$t/h/.profile"
rm "$t/h/.zshenv"
echo "1 2 0:1 / $t/h/.bashrc rw,relatime - ext4 /dev/x rw" >>"$t/mi"
HOME="$t/h" "$check" "$t/mi" 2>"$t/err" && no "the check passes a bad home"
grep -q "$t/h/.profile is a symlink" "$t/err" || no "symlink: $(cat "$t/err")"
grep -q "$t/h/.zshenv is not a regular file" "$t/err" || no "missing: $(cat "$t/err")"
grep -q "$t/h/.bashrc is mounted read-write" "$t/err" || no "read-write: $(cat "$t/err")"
"$check" "$t/none" 2>/dev/null && no "the check passes without a mountinfo"

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "startup-files.test.sh: ok"
