#!/usr/bin/python3 -I
"""Check the runner's Nix store before any run can use it.

Called by the entrypoint before sshd starts. In single-user mode every run
owns the store and its database, so a run can rewrite a store path that later
runs reuse: a path is named after its build inputs, not its contents. A path
survives only if

- its contents match the hash in the database (nix store verify), and
- it is signed by cache.nixos.org (the image's nix.conf is the only trust
  source here; --sigs-needed 1 also overrides a planted `ultimate` flag), or
- it is a recursive sha256 fixed-output path whose verified NAR hash is the
  hash its name is computed from, or a flat sha256 fixed-output file whose
  contents hash to it. Nix treats every content-addressed path as trusted,
  but it only checks that the `ca` field reproduces the name, not that the
  contents match `ca`, so a run could edit a .drv, rewrite its NAR hash in
  the database and pass. Text paths (.drv files, builtins.toFile) are
  deleted outright: evaluation writes them again for free.

The database must have exactly the schema of a fresh Nix database (recorded
when the image is built): a planted trigger could otherwise re-register a
tampered path while paths are deleted. The keep set is fixed before anything
is deleted, and the store must end up as exactly that set.

Failing paths are deleted with everything that refers to them (unsigned paths
are local builds, rebuilt when needed). GC roots, profiles, logs and anything
else on the volume but the store and its database go too. If anything about
the check fails, the store is wiped; the exit status is non-zero, and the
runner does not start, only if the wipe itself fails. Logs counts only, never
paths or contents.

The check has a time limit (NIX_STORE_CHECK_TIMEOUT, seconds, default 300,
at most 480), under the pod's startup probe (600 s). A check that runs out is
a check that did not complete, so the store is wiped, as for any other
failure: the next start finds an empty store and is fast, so a large store
cannot make the pod restart in a loop. The only deletion before sshd is
`nix store delete` of failing paths, inside the time limit. Everything else
that goes (a wiped store, a stale trash, volume extras, unregistered store
entries) is renamed into this start's trash directory, which a detached
process deletes after sshd starts. The volume's `lost+found` is left alone. Verifying only part of the store would not hold: a run can
use any valid path in the store by name, so every path is checked or gone.
"""

import base64
import contextlib
import hashlib
import json
import os
import re
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

NIX = "/nix"
STORE = "/nix/store"
DB = "/nix/var/nix/db"
SCHEMA = "/usr/local/share/nix-store-check/schema.json"
STORE_NAME = re.compile(r"^[0-9a-df-np-sv-z]{32}-[A-Za-z0-9+._?=-]+$")
NIX32 = "0123456789abcdfghijklmnpqrsvwxyz"
# Set by main() from the environment (see env_int).
GC_MB = 20000
TIMEOUT_S = 300
TIMEOUT_MAX_S = 480
# Created by mkfs at the volume's root, usually owned by root.
LOST_FOUND = "lost+found"

# Nix sees the image's config and nothing a run could have planted.
NIX_ENV = {
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "HOME": os.environ.get("HOME", "/home/node"),
    "NIX_CONF_DIR": "/etc/nix",
    "NIX_USER_CONF_FILES": "",
    "NIX_SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt",
}


class Wipe(Exception):
    """The store cannot be trusted or checked: empty it."""


class Timeout(Wipe):
    """The check ran out of time: it did not complete."""


@contextlib.contextmanager
def deadline(seconds):
    """Raise Timeout in the main thread after `seconds`. A Nix child that is
    running then is killed (subprocess.run kills it on any exception)."""
    def expire(signum, frame):
        raise Timeout(f"check over its {seconds}s limit")
    old = signal.signal(signal.SIGALRM, expire)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old)


def log(msg):
    print(f"nix-store-check: {msg}", file=sys.stderr, flush=True)


def nix(*args, stdin=None):
    return subprocess.run(list(args), env=NIX_ENV, input=stdin, capture_output=True,
                          text=True, check=False,
                          stdin=None if stdin is not None else subprocess.DEVNULL)


def env_int(name, default, maximum=None):
    """A positive integer from the environment, else the default, capped at
    `maximum`: a bad value must not crash the check (the runner would then
    not start)."""
    raw = os.environ.get(name)
    try:
        value = int(raw) if raw is not None else None
    except ValueError:
        value = None
    if value is None or value <= 0:
        log(f"{name} {'unset' if raw is None else 'invalid'}; using {default}")
        return default
    if maximum is not None and value > maximum:
        log(f"{name} over {maximum}; using {maximum}")
        return maximum
    return value


def purge(path):
    """Delete a tree without following symlinks, at any depth, and go on past
    errors. Every directory is made accessible first: store paths are
    read-only, and a run may have left a directory with no permissions at
    all. GNU chmod -R and rm -rf walk with directory descriptors (fts), so
    neither path length nor depth limits them, and -R does not follow
    symlinks."""
    for cmd in (["chmod", "-R", "u+rwx", "--", path], ["rm", "-rf", "--", path]):
        try:
            result = subprocess.run(cmd, env=NIX_ENV, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, check=False)
            if result.returncode != 0:
                log(f"{cmd[0]} exited {result.returncode} while deleting a trash")
        except Exception as exc:  # noqa: BLE001 - keep going
            log(f"{cmd[0]} failed while deleting a trash ({type(exc).__name__})")


def real_dir(path):
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except FileNotFoundError:
        return False


class Trash:
    """This start's trash directory on the volume, made on first use. Moving
    an entry into it is a rename (instant, whatever its size); purge()
    deletes it in a detached process after the check."""

    def __init__(self):
        self.path = None
        self.count = 0

    def add(self, src):
        if self.path is None:
            os.chmod(NIX, 0o755)
            self.path = tempfile.mkdtemp(dir=NIX, prefix=".trash-")
        if real_dir(src):
            os.chmod(src, 0o700)  # moving a directory updates its "..".
        self.count += 1
        os.rename(src, os.path.join(self.path, str(self.count)))


def wipe(reason, trash):
    """Move everything on the volume aside (instant); purge_trash() deletes it
    in the background. A failed move raises: the store must not stay in use."""
    os.chmod(NIX, 0o755)
    for name in os.listdir(NIX):
        src = os.path.join(NIX, name)
        if src != trash.path and name != LOST_FOUND:
            trash.add(src)
    log(f"{reason}; store wiped")


def du_mb(path):
    total = 0
    for root, dirs, files in os.walk(path):  # does not follow symlinks
        for name in dirs + files:
            try:
                total += os.lstat(os.path.join(root, name)).st_blocks * 512
            except FileNotFoundError:
                pass
    return total // (1024 * 1024)


def nix32(digest):
    out = []
    for n in range((len(digest) * 8 + 4) // 5 - 1, -1, -1):
        b = n * 5
        i, j = b // 8, b % 8
        c = digest[i] >> j
        if i + 1 < len(digest):
            c |= digest[i + 1] << (8 - j)
        out.append(NIX32[c & 0x1F])
    return "".join(out)


def ca_ok(path, info, root=""):
    """Whether a content-addressed path's contents are bound to its name."""
    ca = info.get("ca") or ""
    if ca.startswith("fixed:r:sha256:"):
        # The NAR hash was checked against the contents by verify.
        algo, _, b64 = (info.get("narHash") or "").partition("-")
        return algo == "sha256" and nix32(base64.b64decode(b64)) == ca[len("fixed:r:sha256:"):]
    if ca.startswith("fixed:sha256:"):
        full = root + path
        if not stat.S_ISREG(os.lstat(full).st_mode):
            return False
        h = hashlib.sha256()
        with open(full, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return nix32(h.digest()) == ca[len("fixed:sha256:"):]
    return False


def schema(db_file):
    """The database's full schema (tables, indexes, triggers, views)."""
    conn = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True)
    try:
        rows = conn.execute("select type, name, tbl_name, sql from sqlite_master").fetchall()
    finally:
        conn.close()
    return sorted([list(r) for r in rows], key=lambda r: [str(x) for x in r])


def listing():
    result = nix("nix", "path-info", "--json-format", "1", "--json", "--all")
    if result.returncode != 0:
        raise Wipe("the store database is unreadable")
    infos = json.loads(result.stdout)
    if not isinstance(infos, dict):
        raise Wipe("unexpected path-info output")
    return infos


def clean_volume(trash):
    """Keep only /nix/store and /nix/var/nix/db, each a real directory at
    every level; everything else (roots, profiles, logs, planted files) goes
    to the trash.
    """
    # Includes the trash of an earlier start that died before purging it.
    for name in os.listdir(NIX):
        if name in ("store", "var", LOST_FOUND):
            continue
        trash.add(os.path.join(NIX, name))
    for path in (STORE, "/nix/var", "/nix/var/nix", DB):
        if os.path.lexists(path) and not real_dir(path):
            raise Wipe(f"{path} is not a directory")
    for parent, keep in (("/nix/var", "nix"), ("/nix/var/nix", "db")):
        if real_dir(parent):
            os.chmod(parent, 0o755)
            for name in os.listdir(parent):
                if name != keep:
                    trash.add(os.path.join(parent, name))
    if real_dir(DB):
        os.chmod(DB, 0o755)
        for name in os.listdir(DB):
            st = os.lstat(os.path.join(DB, name))
            # A hard link would let a run keep editing the file from elsewhere.
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                raise Wipe("the store database holds a non-file or a hard link")


def check(trash):
    started = time.time()
    clean_volume(trash)
    if not real_dir(DB):
        if os.path.lexists(STORE):
            raise Wipe("store without a database")
        return
    # The store and its database only: a stale trash is not the store.
    used = du_mb(STORE) + du_mb(DB)
    if used > GC_MB:
        raise Wipe(f"store is {used} MiB (over {GC_MB})")
    with open(SCHEMA) as f:
        if schema(os.path.join(DB, "db.sqlite")) != json.load(f):
            raise Wipe("the store database's schema is not Nix's")

    # Nix exits 1 for a corrupt database as for a modified path, so the
    # database is read on its own first. This listing fixes the keep set.
    infos = listing()
    verify = nix("nix", "store", "verify", "--all", "--sigs-needed", "1")
    bad = set(re.findall(r"path '(/nix/store/[^']+)'", verify.stderr + verify.stdout))
    # 1 = a path was modified, 2 = a path is untrusted; anything else, or a
    # failure that names no path, means the check did not complete.
    if verify.returncode & ~3 or (verify.returncode and not bad):
        raise Wipe(f"verify failed (exit {verify.returncode})")
    bad |= {p for p, info in infos.items() if info.get("ca") and not ca_ok(p, info)}

    # Everything that refers to a failing path goes with it. Kept paths are
    # signed, and a signature covers the path's references, so the database
    # cannot hide a referrer that is kept.
    referrers = {}
    for path, info in infos.items():
        for ref in info.get("references") or []:
            if ref != path:
                referrers.setdefault(ref, set()).add(path)
    doomed, todo = set(), list(bad)
    while todo:
        path = todo.pop()
        if path not in doomed:
            doomed.add(path)
            todo.extend(referrers.get(path, ()))
    keep = set(infos) - doomed

    if doomed:
        deleted = nix("nix", "store", "delete", "--ignore-liveness", "--stdin",
                      stdin="".join(f"{p}\n" for p in sorted(doomed & set(infos))))
        if deleted.returncode != 0:
            raise Wipe(f"could not delete {len(doomed)} failing paths")

    # The store must now be exactly the keep set: nothing re-registered, and
    # no entry the database does not know (Nix ignores those until it needs
    # the name), including anything that is not a store path name.
    if not set(listing()) <= keep:
        raise Wipe("paths reappeared in the database while deleting")
    keep_names = {os.path.basename(p) for p in keep}
    extra = 0
    if real_dir(STORE):
        for name in os.listdir(STORE):
            if name not in keep_names or not STORE_NAME.match(name):
                trash.add(os.path.join(STORE, name))
                # .links is Nix's own hard-link directory: it recreates it
                # whenever it opens the store, so it is not counted.
                extra += name != ".links"
    log(f"{len(keep)} paths kept, {len(doomed)} failing paths deleted (with referrers), "
        f"{extra} unregistered entries removed, in {time.time() - started:.0f}s")


def purge_trash(trash):
    """Delete what this start moved aside, in a detached process so sshd
    starts at once. (An earlier start's leftover is moved into this start's
    trash by clean_volume.)"""
    subprocess.Popen(
        [sys.executable, "-I", os.path.abspath(__file__), "--purge", trash],
        stdin=subprocess.DEVNULL, start_new_session=True)


def build(db_root):
    """At image build: record a fresh database's schema, and check the hash
    formats this script relies on against this Nix (so a format change fails
    the build instead of deleting every fixed-output path at each start)."""
    store = f"local?root={db_root}"
    work = tempfile.mkdtemp()
    with open(os.path.join(work, "flat"), "w") as f:
        f.write("flat\n")
    os.mkdir(os.path.join(work, "tree"))
    with open(os.path.join(work, "tree", "file"), "w") as f:
        f.write("tree\n")
    flat = nix("nix", "store", "add-file", "--store", store, os.path.join(work, "flat"))
    tree = nix("nix", "store", "add-path", "--store", store, os.path.join(work, "tree"))
    text = nix("nix", "eval", "--store", store, "--raw", "--impure", "--expr",
               'builtins.toFile "text" "text"')
    for r in (flat, tree, text):
        if r.returncode != 0:
            raise SystemExit(f"self-test: nix failed: {r.stderr.strip()}")
    infos = json.loads(nix("nix", "path-info", "--store", store, "--json-format", "1",
                           "--json", "--all").stdout)
    flat_p, tree_p, text_p = (r.stdout.strip() for r in (flat, tree, text))
    # The time limit kills a running Nix child and raises Timeout promptly.
    pid_file = os.path.join(work, "pid")
    t0 = time.time()
    try:
        with deadline(1):
            nix("sh", "-c", f"echo $$ > {pid_file}; exec sleep 30")
        raise SystemExit("self-test: the time limit did not fire")
    except Timeout:
        pass
    assert time.time() - t0 < 5, "time limit fired late"
    with open(pid_file) as f:
        pid = int(f.read())
    try:
        os.kill(pid, 0)
        raise SystemExit("self-test: the timed-out child is still running")
    except ProcessLookupError:
        pass
    assert infos[flat_p]["ca"].startswith("fixed:sha256:"), "flat ca format"
    assert infos[tree_p]["ca"].startswith("fixed:r:sha256:"), "recursive ca format"
    assert ca_ok(flat_p, infos[flat_p], db_root), "flat path not accepted"
    assert ca_ok(tree_p, infos[tree_p], db_root), "recursive path not accepted"
    assert not ca_ok(text_p, infos[text_p], db_root), "text path accepted"
    os.makedirs(os.path.dirname(SCHEMA), exist_ok=True)
    with open(SCHEMA, "w") as f:
        json.dump(schema(os.path.join(db_root, "nix/var/nix/db/db.sqlite")), f, indent=1)
    print("nix-store-check: self-test passed; schema recorded")


def main():
    if sys.argv[1:2] == ["--build"]:
        build(sys.argv[2])
        return 0
    if sys.argv[1:2] == ["--purge"]:
        for path in sys.argv[2:]:
            purge(path)
        return 0
    global GC_MB, TIMEOUT_S
    GC_MB = env_int("NIX_STORE_GC_MB", GC_MB)
    TIMEOUT_S = env_int("NIX_STORE_CHECK_TIMEOUT", TIMEOUT_S, TIMEOUT_MAX_S)
    try:
        trash = Trash()
        try:
            with deadline(TIMEOUT_S):
                check(trash)
        except Wipe as reason:
            wipe(str(reason), trash)
        except Exception as exc:  # noqa: BLE001 - any failure means wipe
            wipe(f"check failed ({type(exc).__name__})", trash)
        if trash.path:
            purge_trash(trash.path)
    except Exception as exc:  # noqa: BLE001 - only a failed wipe stops the runner
        log(f"wipe failed ({type(exc).__name__}); not starting")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
