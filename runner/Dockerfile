# Paperclip agent runner: the target of a Paperclip "ssh" execution
# environment. The Paperclip server opens an SSH session per run and executes
# the agent CLI here, so agents never share a process space, environment or
# filesystem with the server and its secrets.
#
# Paperclip's SSH driver needs sh, tar and git (the workspace arrives as a tar
# plus a git bundle), node (it runs the callback bridge), and the agent CLIs.
# The base is pinned by digest and the CLIs by version (Renovate bumps both);
# apt packages float, so a rebuild picks up Debian security fixes.
#
# Toolchains beyond the base set come from each repo's own flake, through
# single-user Nix: `nix develop -c <cmd>` (see /etc/profile.d and README).

# Nix, as one static binary (no store closure of its own), so it lives in the
# read-only image while the store (/nix) is the runner's volume. Realised by
# store path from cache.nixos.org, whose signature and NAR hash the nixos/nix
# image verifies; the binary's own hash is pinned too, so the image does not
# rest on that key alone.
#
# To bump (Renovate opens a PR for a new NIX_VERSION but cannot do this):
#   1. NIX_STATIC: `nix eval --raw nixpkgs#pkgsStatic.nix.outPath` on a
#      nixpkgs that has the new version;
#   2. the nixos/nix tag and digest below, to the same version;
#   3. NIX_STATIC_SHA256: build once, take the hash from the failing check.
# NIX_VERSION is only a Renovate trigger (nothing reads it): a new Nix release
# opens a PR that reminds us to do the three steps above.
# renovate: datasource=github-releases depName=NixOS/nix
ARG NIX_VERSION=2.34.8
FROM nixos/nix:2.34.8@sha256:1a711b619c8a713eff32c3f8d8781b3b4d0130cb91c0a57f67e87abfeeb90b01 AS nix
ARG NIX_STATIC=/nix/store/3xmxs0yzg4z038drg96wds1z5h1mggk6-nix-static-x86_64-unknown-linux-musl-2.34.8
ARG NIX_STATIC_SHA256=7363d39abe68fdc3311b2243c22ce219df384ee9ae236dd603df7b6ae62cbd15
RUN nix-store --realise "$NIX_STATIC" \
 && install -m 755 "$NIX_STATIC/bin/nix" /nix-static \
 && echo "$NIX_STATIC_SHA256  /nix-static" | sha256sum -c - \
 && /nix-static --version

# Paperclip's own runner (ACP, DIL-968). Its ssh transport cannot copy the
# provider pack to this host, so the image carries the pack and the runner
# daemon (paperclip-runnerd) from the Paperclip release that the server runs.
# Bump this digest together with the base image of the server
# (paperclip-linear's Dockerfile). The index digest resolves to the build
# platform, linux/amd64.
FROM ghcr.io/paperclipai/paperclip:2026.1117.0@sha256:bdf38d10544dc6c831e16dc027f23ad586353ef3be1a1b2c6979e63b956aceb1 AS paperclip

# Debian 13: Paperclip's own runner needs glibc 2.39 or newer on the
# execution host (PAPERCLIP_RUNNER_MINIMUM_GLIBC_VERSION in
# packages/shared/src/agent-runner.ts). Debian 12 has 2.36.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

# ripgrep and fd (Debian's fdfind, which pi also looks for): for agent CLIs
# that want system rg/fd (pi's grep and find tools; Claude Code bundles its own
# rg); without them some try to download one at run time, which fails behind
# restricted egress. The rest is the base toolset agents expect (DIL-889); the
# image is not the security boundary (node alone can do what these do).
# xz-utils: Nix unpacks .tar.xz sources and NARs. gh: GitHub's CLI, for
# `gh pr create` with a gh-broker token (DIL-1047). Debian's build is older
# than GitHub's own, and needs no extra apt source.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      fd-find \
      file \
      gh \
      git \
      jq \
      less \
      make \
      netcat-openbsd \
      openssh-server \
      python3 \
      python3-venv \
      ripgrep \
      tini \
      unzip \
      xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /etc/ssh/ssh_host_*

# Installed as root: the global modules stay root-owned and, on a read-only
# root filesystem, immutable to the agent user.
# renovate: datasource=npm depName=@anthropic-ai/claude-code
ARG CLAUDE_CODE_VERSION=2.1.353
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version \
 && rm -rf /root/.claude /root/.claude.json

# pi (Paperclip's pi_local adapter): pinned to the version the adapter
# installs itself (SANDBOX_INSTALL_COMMAND in its index.ts); pi breaks its CLI
# between 0.x minors, so bump it only with Paperclip's adapter pin.
# renovate: datasource=npm depName=@earendil-works/pi-coding-agent
ARG PI_VERSION=0.74.0
RUN npm install -g "@earendil-works/pi-coding-agent@${PI_VERSION}" \
 && npm cache clean --force \
 && pi --version \
 && rm -rf /root/.pi
# The run guard (DIL-1204): claude, pi and the agy ACP server run through
# it. It ends a run that takes too long or gives no output, and stops the
# processes that a run leaves behind. Its tests run here. It comes after the
# CLI installs, so a change to it does not install them again.
COPY run-guard /usr/local/lib/run-guard
RUN cd /usr/local/lib/run-guard \
 && node --test run-guard.test.mjs \
 && rm run-guard.test.mjs \
 && chmod 755 run-guard.mjs \
 && chmod -R go-w,a+rX /usr/local/lib/run-guard \
 && ln -s /usr/local/lib/run-guard/run-guard.mjs /usr/local/bin/run-guard \
 && [ "$(run-guard sh -c 'echo ok; exit 3'; echo "rc=$?")" = "$(printf 'ok\nrc=3')" ]
# claude through the guard (claude.sh).
COPY claude.sh /tmp/claude.sh
RUN real=$(readlink -f /usr/local/bin/claude) \
 && test -x "$real" \
 && rm /usr/local/bin/claude \
 && sed "s|@CLAUDE_REAL@|$real|" /tmp/claude.sh >/usr/local/bin/claude \
 && chmod 755 /usr/local/bin/claude \
 && rm /tmp/claude.sh \
 && ! grep -q @CLAUDE_REAL@ /usr/local/bin/claude \
 && claude --version \
 && rm -rf /root/.claude /root/.claude.json
# A slot cap in front of pi (pi-slot.sh): at most `max-concurrent` pi runs at
# once, because the pi agents share one gateway key.
COPY pi-slot.sh /tmp/pi-slot.sh
RUN real=$(readlink -f /usr/local/bin/pi) \
 && test -x "$real" \
 && rm /usr/local/bin/pi \
 && sed "s|@PI_REAL@|$real|" /tmp/pi-slot.sh >/usr/local/bin/pi \
 && chmod 755 /usr/local/bin/pi \
 && rm -rf /tmp/pi-slot.sh /tmp/pi-slots \
 && ! grep -q @PI_REAL@ /usr/local/bin/pi \
 && pi --version \
 && rm -rf /tmp/pi-slots /root/.pi
# The image's own pi extensions, root-owned and read-only to the agent user.
# The wrapper (pi-slot.sh) loads them with `-e` and adds their tools to
# Paperclip's `--tools` list.
# - web_search (DIL-994): web search through the cluster's SearXNG.
# - mcp.ts (DIL-1089): tools of the MCP servers in the deployment's
#   /etc/paperclip-runner/pi/mcp.json, for the agents that each server
#   allows. Its own Streamable HTTP client, with no dependency.
# The tests run here: CI only builds this image, so a failed test fails the
# build. They load each extension through pi's own loader and run it against
# stubs (a SearXNG; MCP servers that answer, fail, hang or refuse the key),
# and start pi through the wrapper offline to check the active tools.
# pi-slot.test.sh tests the wrapper's argument changes on a copy of the
# installed wrapper whose real pi is a stub that prints its arguments.
# COPY --chmod also gives the new directory mode 644, so the RUN sets it to
# 755.
COPY --chown=0:0 --chmod=644 pi-extensions/web-search.ts pi-extensions/mcp.ts /opt/pi-extensions/
COPY pi-extensions/web-search.test.mjs pi-extensions/mcp.test.mjs pi-slot.test.sh /tmp/pi-ext-test/
RUN chmod 755 /opt/pi-extensions \
 && test "$(stat -c '%a %U %G' /opt/pi-extensions /opt/pi-extensions/web-search.ts /opt/pi-extensions/mcp.ts)" = "$(printf '755 root root\n644 root root\n644 root root')" \
 && cd /tmp/pi-ext-test \
 && printf '#!/bin/sh\nfor a do printf "[%%s]" "$a"; done\necho\n' >argv-stub \
 && sed "s|^real=.*|real=/tmp/pi-ext-test/argv-stub|" /usr/local/bin/pi >pi-under-test \
 && chmod 755 argv-stub pi-under-test \
 && grep -qx 'real=/tmp/pi-ext-test/argv-stub' pi-under-test \
 && sh pi-slot.test.sh ./pi-under-test /opt/pi-extensions/web-search.ts /opt/pi-extensions/mcp.ts \
 && PI_PACKAGE_DIR="$(npm root -g)/@earendil-works/pi-coding-agent" \
    WEB_SEARCH_EXTENSION=/opt/pi-extensions/web-search.ts \
    node --test web-search.test.mjs \
 && PI_PACKAGE_DIR="$(npm root -g)/@earendil-works/pi-coding-agent" \
    MCP_EXTENSION=/opt/pi-extensions/mcp.ts \
    node --test mcp.test.mjs \
 && cd / \
 && rm -rf /tmp/pi-ext-test /tmp/pi-slots /root/.pi
# web-fetch (DIL-994): reads one web page through the cluster's web-fetch
# service and prints it as Markdown. It is a command, not a pi tool, so pi
# agents (bash) and Claude Code agents (Bash) use the same one. Root-owned and
# read-only to the agent user. The tests run the installed command against a
# stub service: success, truncation, each error code, a service that is down
# or hangs, bad URLs and options, and --json.
COPY --chown=0:0 --chmod=755 web-fetch /usr/local/bin/web-fetch
COPY web-fetch.test.mjs /tmp/web-fetch-test/
RUN test "$(stat -c '%a %U %G' /usr/local/bin/web-fetch)" = '755 root root' \
 && grep -q '"http://web-fetch.aitools.svc.cluster.local:8080/fetch"' /usr/local/bin/web-fetch \
 && WEB_FETCH_BIN=/usr/local/bin/web-fetch node --test /tmp/web-fetch-test/web-fetch.test.mjs \
 && rm -rf /tmp/web-fetch-test

# Google Antigravity's ACP server (DIL-963), for gemini_local agents with
# agentCommand `agy-acp` (runner/agy-acp.sh). The URL and the archive sha256
# are the linux-x64 pins in Paperclip 2026.1117.0
# (packages/paperclip-runner/antigravity-distributions.json). Paperclip marks
# this build inventory-only and does not run it itself. The server links only
# against glibc, and localharness_external is static. Unpacked, it is about
# 1 GB. The build does not start it: its tcmalloc aborts at start when it
# cannot count the CPUs, as in the BuildKit sandbox. It starts in a container.
ARG AGY_ACP_VERSION=1.4.3
ARG AGY_ACP_SHA256=0634ce5306ba92c932945455e7a83fda78e2d99c33fa8aa6ee0566206a382714
# The next stage, the CLI, also installs from /tmp/agy-acp.sh and then
# removes it.
COPY agy-acp.sh /tmp/agy-acp.sh
RUN dir="/opt/antigravity/${AGY_ACP_VERSION}" \
 && curl -fsSL -o /tmp/agy.zip \
      "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-${AGY_ACP_VERSION}-linux-x86_64.zip" \
 && echo "${AGY_ACP_SHA256}  /tmp/agy.zip" | sha256sum -c - \
 && mkdir -p "$dir" \
 && unzip -q /tmp/agy.zip -d "$dir" \
 && rm /tmp/agy.zip \
 && chmod -R go-w,a+rX /opt/antigravity \
 && test -x "$dir/agy_acp_server.par" \
 && test -x "$dir/localharness_external" \
 && sed -e "s|@AGY_REAL@|$dir/agy_acp_server.par|" -e "s|@AGY_KIND@|server|" \
      /tmp/agy-acp.sh >/usr/local/bin/agy-acp \
 && chmod 755 /usr/local/bin/agy-acp \
 && ! grep -q -e @AGY_REAL@ -e @AGY_KIND@ /usr/local/bin/agy-acp \
 && grep -qx 'kind=server' /usr/local/bin/agy-acp
# The agy CLI (DIL-1173), started as `agy acp` by the same wrapper with the
# kind cli, as /usr/local/bin/agy-cli-acp. Unlike the server, it offers the
# Claude models of the account to Paperclip. The URL, the archive sha256 and
# the program sha256 are the linux-x64 pins in Paperclip master
# (packages/paperclip-runner/antigravity-cli-distributions.json, 1.5.19).
# The archive holds one program, `antigravity`, which Paperclip installs as
# `agy`; so does this stage. The build does not start it. Only agents with
# agentCommand agy-cli-acp and AGY_CLI_PROBE=1 use it.
ARG AGY_CLI_BUILD=1.5.19-4821414830800896
ARG AGY_CLI_SHA256=971a4aa707fb0886d4e1df5f1f50bad7b01aa492d0b1f13df4ea7402e96dae90
ARG AGY_CLI_EXE_SHA256=1030610322de110757a2e4b811187ba06ff14a81a8f1cb10ac66935690250cbe
RUN dir="/opt/antigravity-cli/${AGY_CLI_BUILD}" \
 && curl -fsSL -o /tmp/agy-cli.tar.gz \
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_CLI_BUILD}/linux-x64/cli_linux_x64.tar.gz" \
 && echo "${AGY_CLI_SHA256}  /tmp/agy-cli.tar.gz" | sha256sum -c - \
 && mkdir -p "$dir" \
 && tar --no-same-owner -xzf /tmp/agy-cli.tar.gz -O antigravity >"$dir/agy" \
 && rm /tmp/agy-cli.tar.gz \
 && echo "${AGY_CLI_EXE_SHA256}  $dir/agy" | sha256sum -c - \
 && chmod 755 "$dir/agy" \
 && chown -R root:root /opt/antigravity-cli \
 && chmod -R go-w,a+rX /opt/antigravity-cli \
 && test -f "$dir/agy" && test ! -L "$dir/agy" && test -x "$dir/agy" \
 && sed -e "s|@AGY_REAL@|$dir/agy|" -e "s|@AGY_KIND@|cli|" \
      /tmp/agy-acp.sh >/usr/local/bin/agy-cli-acp \
 && chmod 755 /usr/local/bin/agy-cli-acp \
 && rm /tmp/agy-acp.sh \
 && ! grep -q -e @AGY_REAL@ -e @AGY_KIND@ /usr/local/bin/agy-cli-acp \
 && grep -qx 'kind=cli' /usr/local/bin/agy-cli-acp
# The filter in front of the server that removes the HTTP and SSE MCP
# servers (runner/agy-acp, DIL-1006). Its tests run here, so a failed test fails the
# build. skills.test.sh tests the wrapper's skills link (DIL-963) on a copy
# of the installed wrapper, through the filter, with a stub server that
# prints where the link points. slot.test.sh tests the wrapper's slot
# (DIL-1187): a second start waits until the first one ends. cli.test.sh
# tests the cli kind (DIL-1173): the probe switch, the arguments, the
# environment, the model, the token file and the tool gate's hooks.json
# (DIL-1215) that agy-cli-acp gives the CLI. tool-gate.test.mjs tests the
# gate itself. hooks.test.sh tests that neither kind starts when the
# workspace, or the cwd of a session request, has .agents/hooks.json
# (DIL-1204), and the log line; workspace-hooks.test.mjs tests the check.
# It also checks that the server kind of agy-acp keeps its arguments, files
# and environment. session-model.test.mjs
# tests how the filter sets the model on each CLI session.
# The slot lock files (slots/1 to 16): root owns them and their directory,
# and the wrapper opens them read-only, so an agent cannot plant or replace
# them.
COPY agy-acp /usr/local/lib/agy-acp
RUN cd /usr/local/lib/agy-acp \
 && mkdir slots \
 && i=1 && while [ "$i" -le 16 ]; do : >"slots/$i"; i=$((i + 1)); done \
 && chmod 444 slots/* \
 && node --test mcp-filter.test.mjs session-model.test.mjs tool-gate.test.mjs workspace-hooks.test.mjs \
 && printf '{"toolCall":{"name":"schedule"}}' | node /usr/local/lib/agy-acp/tool-gate.mjs | grep -q '"deny"' \
 && printf '{"toolCall":{"name":"run_command"}}' | node /usr/local/lib/agy-acp/tool-gate.mjs | grep -q '"allow"' \
 && printf '#!/bin/sh\nl="$GEMINI_HOME/config/skills"\nif [ -L "$l" ]; then readlink "$l"; elif [ -d "$l" ]; then echo dir; else echo none; fi\n' >/tmp/agy-stub \
 && chmod 755 /tmp/agy-stub \
 && sh skills.test.sh /usr/local/bin/agy-acp /tmp/agy-stub \
 && sh slot.test.sh /usr/local/bin/agy-acp \
 && sh cli.test.sh /usr/local/bin/agy-cli-acp /usr/local/bin/agy-acp \
 && sh hooks.test.sh /usr/local/bin/agy-acp /usr/local/bin/agy-cli-acp \
 && rm -f mcp-filter.test.mjs session-model.test.mjs tool-gate.test.mjs workspace-hooks.test.mjs skills.test.sh slot.test.sh cli.test.sh hooks.test.sh /tmp/agy-stub \
 && chmod -R go-w,a+rX /usr/local/lib/agy-acp \
 && test "$(stat -c '%a %U %G' slots slots/1 slots/16)" = "$(printf '755 root root\n444 root root\n444 root root')" \
 && test ! -e slots/17
# The token broker for agy-acp (runner/agy-broker), run in its own pod from
# this image. Its tests run here: CI only builds this image, so a failed test fails
# the build.
COPY agy-broker /usr/local/lib/agy-broker
RUN cd /usr/local/lib/agy-broker \
 && node --test agy-broker.test.mjs \
 && rm agy-broker.test.mjs \
 && chmod -R go-w,a+rX /usr/local/lib/agy-broker
# The GitHub credential broker (runner/gh-broker, DIL-1047), run from this
# image as a sidecar in the runner pod, and its two host-mode clients: the
# git credential helper (gh-broker-client, in /etc/gitconfig) and the gh
# wrapper (/usr/local/bin/gh, in front of Debian's /usr/bin/gh). The tests
# run here, so a failed test fails the build. The launcher contract test
# runs Paperclip's own git launcher, from the server image of the pinned
# release (the `paperclip` stage), against the broker.
COPY gh-broker /usr/local/lib/gh-broker
COPY --from=paperclip /app/packages/adapter-utils/src/github-launcher.ts /tmp/gh-broker-test/github-launcher.ts
RUN cd /usr/local/lib/gh-broker \
 && PAPERCLIP_LAUNCHER_MODULE=/tmp/gh-broker-test/github-launcher.ts node --test gh-broker.test.mjs \
 && rm -rf gh-broker.test.mjs /tmp/gh-broker-test \
 && test -x /usr/bin/gh \
 && sed -e "s|@GH_REAL@|/usr/bin/gh|" -e "s|@GH_BROKER_CLIENT@|/usr/local/bin/gh-broker-client|" gh.sh >/usr/local/bin/gh \
 && chmod 755 /usr/local/bin/gh \
 && ! grep -q '@GH_' /usr/local/bin/gh \
 && sh -n /usr/local/bin/gh \
 && chmod -R go-w,a+rX /usr/local/lib/gh-broker \
 && chmod 755 gh-broker-client.mjs \
 && ln -s /usr/local/lib/gh-broker/gh-broker-client.mjs /usr/local/bin/gh-broker-client \
 && { GH_BROKER_URL=http://127.0.0.1:1 /usr/local/bin/gh-broker-client token 2>/dev/null; [ $? -eq 1 ]; } \
 && GH_TOKEN=unused /usr/local/bin/gh --version | grep -q '^gh version ' \
 && ! GH_TOKEN=unused /usr/local/bin/gh auth token 2>/dev/null \
 && printf '#!/bin/sh\necho "  - Token: ghs_LEAKCHECK"\necho "{\\"token\\": \\"ghs_LEAKCHECK\\"}"\nexit 3\n' >/tmp/fake-gh \
 && chmod 755 /tmp/fake-gh \
 && sed -e "s|@GH_REAL@|/tmp/fake-gh|" -e "s|@GH_BROKER_CLIENT@|/bin/false|" gh.sh >/tmp/gh-mask \
 && { GH_TOKEN=x sh /tmp/gh-mask auth status >/tmp/gh-mask.out; [ $? -eq 3 ]; } \
 && ! grep -q LEAKCHECK /tmp/gh-mask.out \
 && [ "$(grep -c 'hidden by the runner' /tmp/gh-mask.out)" -eq 2 ] \
 && ! GH_TOKEN=x sh /tmp/gh-mask auth git-credential get </dev/null 2>/dev/null \
 && ! GH_TOKEN=x sh /tmp/gh-mask alias set tk 'auth token' 2>/dev/null \
 && ! GH_TOKEN=x sh /tmp/gh-mask extension install x/y 2>/dev/null \
 && { GH_TOKEN=x sh /tmp/gh-mask alias list >/dev/null; [ $? -eq 3 ]; } \
 && rm -f gh.sh /tmp/fake-gh /tmp/gh-mask /tmp/gh-mask.out

# The provider pack (about 2.7 GB) and the daemon, root-owned and not writable
# by the agent user. Only then does the daemon report the pack as protected
# ("immutable"), and a protected pack keeps working across compatible server
# releases (Paperclip 2026.1117.0). The server finds both at these paths and
# uses the daemon only when its sha256 equals the server's own copy.
# Only entries with group or other write are changed: a recursive chmod would
# copy the whole pack into a new layer. The check runs as the agent user,
# because root can write any file and so never sees the pack as protected.
COPY --from=paperclip --chown=0:0 /opt/paperclip-runner/provider-pack /opt/paperclip-runner/provider-pack
COPY --from=paperclip --chown=0:0 --chmod=755 /app/server/dist/vendor/paperclip-runner/bin/paperclip-runnerd /opt/paperclip-runner/bin/paperclip-runnerd
RUN find /opt/paperclip-runner -perm /022 ! -type l -exec chmod go-w {} + \
 && setpriv --reuid=20100 --regid=20100 --clear-groups \
      /opt/paperclip-runner/bin/paperclip-runnerd --build-metadata \
      --provider-pack-root /opt/paperclip-runner/provider-pack >/tmp/runnerd.json \
 && jq -e '.prpTransportModes | index("dial_wss") != null' /tmp/runnerd.json >/dev/null \
 && jq -e '.providerPacks[0].immutable == true' /tmp/runnerd.json >/dev/null \
 && jq -e '.providerPacks[0].manifest.payload.target == {"platform": "linux", "architecture": "x64"}' \
      /tmp/runnerd.json >/dev/null \
 && rm /tmp/runnerd.json

# Claude Code's managed settings take precedence over user and project ones:
# only managed hooks run (none are defined), no self-update (it would install
# into the writable home and defeat the pin), no non-essential traffic.
COPY managed-settings.json /etc/claude-code/managed-settings.json
COPY profile.sh /etc/profile.d/paperclip-runner.sh

# Install hygiene: npm never runs dependency install scripts unless a run
# opts in per command (`--ignore-scripts=false`), which review can see.
COPY npmrc /usr/local/etc/npmrc

# Nix: the binary and its classic-command names, and an image-owned nix.conf.
# The user's own nix.conf (~/.config/nix) is reset at every start.
COPY --from=nix /nix-static /usr/local/bin/nix
RUN for n in nix-build nix-collect-garbage nix-env nix-hash nix-instantiate \
      nix-prefetch-url nix-shell nix-store; do \
      ln -s nix "/usr/local/bin/$n"; \
    done \
 && nix --version
COPY nix.conf /etc/nix/nix.conf
COPY nix-store-check.py /usr/local/bin/nix-store-check
# Record a fresh Nix database's schema for the start-time check, and test the
# hash formats it relies on against this Nix (a throwaway store) and that its
# time limit kills a running child.
RUN /usr/local/bin/nix-store-check --build /tmp/nix-store-check \
 && rm -rf /tmp/nix-store-check
# The agent user: the base image's node user, moved off UID/GID 1000, which is
# usually the first login user on the host whose disk backs the volumes.
# 20100 is outside the usual ranges for system, login, subordinate (100000+)
# and nixbld (30000+) IDs.
# The login shell is dash, not bash: sshd runs every command through it, and
# bash then runs ~/.bashrc first. Every run can write the home, so a profile
# could change commands that must not read one, such as the sandbox-ssh
# driver's own housekeeping. `dash -c` reads no file. Commands that source the
# profiles themselves still read them: Paperclip's ssh driver and the
# agent commands of sandbox-ssh do.
RUN groupmod -g 20100 node \
 && usermod -u 20100 -g 20100 -s /bin/sh node \
 && test "$(id -u node):$(id -g node)" = 20100:20100 \
 && test "$(getent passwd node | cut -d: -f7)" = /bin/sh
# The mount point for the store volume; owned by the agent user so a local
# `docker run` without the volume works too.
RUN mkdir -m 755 /nix && chown 20100:20100 /nix

# env/printenv print variable names only when listing (env-names.sh); running
# a command through env is unchanged. They live in their own directory
# (PAPERCLIP_SHIM_DIR, profile.sh), linked from /usr/local/bin, so a dev shell
# that puts its own coreutils first on PATH can put them back in front. The
# build checks the listing, pass-through and option-parsing paths.
COPY --chmod=755 env-names.sh /usr/local/lib/paperclip-shims/env
COPY --chmod=755 printenv-names.sh /usr/local/lib/paperclip-shims/printenv
RUN ln -s /usr/local/lib/paperclip-shims/env /usr/local/bin/env \
 && ln -s /usr/local/lib/paperclip-shims/printenv /usr/local/bin/printenv \
 && SHIM_TEST="$(printf 'secret\nline')" \
 && export SHIM_TEST \
 && e=/usr/local/bin/env \
 && $e | grep -qx SHIM_TEST \
 && ! $e | grep -q secret \
 && ! $e | grep -qx line \
 && [ "$($e A=ok sh -c 'echo "$A"')" = ok ] \
 && [ "$($e -i B=ok /bin/sh -c 'echo "$B"')" = ok ] \
 && [ "$($e -iu X C=ok /bin/sh -c 'echo "$C"')" = ok ] \
 && [ "$($e -vC / sh -c pwd 2>/dev/null)" = / ] \
 && [ "$($e -vS'sh -c pwd' 2>/dev/null)" = "$(pwd)" ] \
 && [ "$($e --uns=HOME sh -c 'echo "${HOME:-none}"')" = none ] \
 && [ "$($e --ch / sh -c pwd)" = / ] \
 && $e -0u HOME | grep -qx SHIM_TEST \
 && ! $e -0u HOME | grep -q secret \
 && $e --version | grep -q coreutils \
 && { $e --bogus >/dev/null 2>&1; [ $? -eq 125 ]; } \
 && [ "$(/usr/local/bin/printenv SHIM_TEST)" = "SHIM_TEST set" ] \
 && ! /usr/local/bin/printenv NOT_SET_HERE >/dev/null \
 && /usr/local/bin/printenv | grep -qx SHIM_TEST \
 && ! /usr/local/bin/printenv | grep -q secret \
 && [ "$(sh -lc 'command -v env')" = /usr/local/bin/env ]
# Shell startup files (DIL-1205): every run sources ~/.profile and the
# others (Paperclip's ssh driver, sandbox-ssh, bash), and every run can write
# the home. So the deployment mounts a read-only file over each one, and the
# entrypoint does not start sshd unless startup-files-check finds them all
# mounted read-only. The test runs here with the same kind of mount (a
# read-only bind of a root-owned file in the agent-owned home), as the agent
# user: no write, truncate, delete, rename or replace gets through, the next
# run sources nothing planted, a home without the mounts fails the check,
# and the check refuses each bad case. startup-file is the content that the
# deployment mounts.
COPY --chown=0:0 --chmod=755 startup-files-check.sh /usr/local/bin/startup-files-check
COPY --chown=0:0 --chmod=644 startup-files.test.sh /tmp/startup-files.test.sh
RUN \
    --mount=type=bind,source=startup-file,target=/home/node/.profile \
    --mount=type=bind,source=startup-file,target=/home/node/.bash_profile \
    --mount=type=bind,source=startup-file,target=/home/node/.bash_login \
    --mount=type=bind,source=startup-file,target=/home/node/.bashrc \
    --mount=type=bind,source=startup-file,target=/home/node/.bash_logout \
    --mount=type=bind,source=startup-file,target=/home/node/.zshenv \
    --mount=type=bind,source=startup-file,target=/home/node/.zprofile \
    --mount=type=bind,source=startup-file,target=/home/node/.zshrc \
    --mount=type=bind,source=startup-file,target=/home/node/.zlogin \
    --mount=type=bind,source=startup-file,target=/home/node/.zlogout \
    setpriv --reuid=20100 --regid=20100 --clear-groups \
      env -i HOME=/home/node PATH=/usr/local/bin:/usr/bin:/bin \
      sh /tmp/startup-files.test.sh /usr/local/bin/startup-files-check \
 && rm /tmp/startup-files.test.sh
COPY sshd_config /etc/ssh/sshd_config
# git over SSH to GitHub on port 443, with pinned host keys, for the jobs
# that use this image with a read-only deploy key at /run/secrets/git/skrap/key
# (nix-config: the paperclip-company reconcile, the benchmark and
# skrap-mirror). Agent runs use https and gh-broker only (DIL-1047); the
# runner pods mount no key. Through the egress proxy when https_proxy is set
# (ssh-proxy-connect, DIL-888).
COPY ssh_config_github.conf /etc/ssh/ssh_config.d/github.conf
COPY --chmod=755 ssh-proxy-connect.sh /usr/local/bin/ssh-proxy-connect
COPY github_known_hosts /etc/ssh/github_known_hosts
COPY gitconfig /etc/gitconfig
# The credential helper for https://github.com is gh-broker-client, after an
# empty helper, the author include points at the broker's file, and the
# deployment's include comes last. No URL rewrite (also not in an include
# that exists at build time): https GitHub URLs stay https, so git asks
# gh-broker-client (DIL-1047), and git@github.com: stays SSH for the jobs
# that use the ssh config above.
RUN [ "$(git config --system --get-all credential.https://github.com.helper | tr '\n' ,)" = ",/usr/local/bin/gh-broker-client," ] \
 && [ "$(git config --system --get-all include.path | tr '\n' ,)" = "/run/gh-broker/author.gitconfig,/etc/paperclip-runner/git/gitconfig," ] \
 && [ "$(git config --system --get user.name)" = "dillonteknisk agents" ] \
 && ! git config --system --includes --get-regexp '^url\.' \
 && [ "$(git ls-remote --get-url https://github.com/ryanjdillon/skrap)" = https://github.com/ryanjdillon/skrap ] \
 && [ "$(git ls-remote --get-url git@github.com:x/y)" = git@github.com:x/y ]
# ssh-proxy-connect, with a stub netcat that prints its arguments: direct
# without a proxy, a CONNECT tunnel with https_proxy and with HTTPS_PROXY
# only, and for a proxy URL with credentials exit code 64 without running
# netcat.
RUN sh -n /usr/local/bin/ssh-proxy-connect \
 && printf '#!/bin/sh\necho "$*"\n' >/tmp/nc-stub && chmod 755 /tmp/nc-stub \
 && [ "$(/usr/bin/env -u https_proxy -u HTTPS_PROXY SSH_PROXY_CONNECT_NC=/tmp/nc-stub \
        ssh-proxy-connect ssh.github.com 443)" = "-w 15 ssh.github.com 443" ] \
 && [ "$(/usr/bin/env -u HTTPS_PROXY https_proxy=http://proxy.test:3128/ SSH_PROXY_CONNECT_NC=/tmp/nc-stub \
        ssh-proxy-connect ssh.github.com 443)" = "-w 15 -X connect -x proxy.test:3128 ssh.github.com 443" ] \
 && [ "$(/usr/bin/env -u https_proxy HTTPS_PROXY=http://proxy.test:3128 SSH_PROXY_CONNECT_NC=/tmp/nc-stub \
        ssh-proxy-connect ssh.github.com 443)" = "-w 15 -X connect -x proxy.test:3128 ssh.github.com 443" ] \
 && { out=$(/usr/bin/env -u HTTPS_PROXY https_proxy=http://u:p@proxy.test:3128 SSH_PROXY_CONNECT_NC=/tmp/nc-stub \
        ssh-proxy-connect ssh.github.com 443 2>/dev/null); rc=$?; \
      [ "$rc" -eq 64 ] && [ -z "$out" ]; } \
 && rm /tmp/nc-stub \
 && /usr/bin/nc.openbsd -h 2>&1 | grep -q -- '-X proxy_protocol'
RUN grep -q '^Include /etc/ssh/ssh_config.d/\*.conf' /etc/ssh/ssh_config \
 && ssh -G github.com | grep -qx 'proxycommand /usr/local/bin/ssh-proxy-connect %h %p' \
 && ssh -G github.com | grep -qx 'serveraliveinterval 10' \
 && ssh -G github.com | grep -qx 'serveralivecountmax 3' \
 && ssh -G ssh.github.com | grep -qx 'proxycommand /usr/local/bin/ssh-proxy-connect %h %p' \
 && ssh -G ssh.github.com | grep -qx 'port 443' \
 && ssh -G ssh.github.com | grep -qx 'hostkeyalias github.com' \
 && ssh -G ssh.github.com | grep -qx 'stricthostkeychecking true' \
 && ssh -G github.com | grep -qx 'port 443' \
 && ssh -G github.com | grep -qx 'hostname ssh.github.com' \
 && ssh -G github.com | grep -qx 'hostkeyalias github.com' \
 && ssh -G github.com | grep -qx 'stricthostkeychecking true'
COPY entrypoint.sh /usr/local/bin/entrypoint.sh

# sshd runs as the image's node user, so it can only ever log that user in.
# Host and authorized keys are mounted from a Secret at /keys and copied into
# place by the entrypoint.
USER 20100:20100
WORKDIR /home/node
EXPOSE 2222
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
