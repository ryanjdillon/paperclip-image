# paperclip-image

Container images for the [Paperclip](https://paperclip.ing) deployment in
[nix-config](https://github.com/ryanjdillon/nix-config) (`k3s/apps/paperclip`).
The plugin code lives in
[paperclip-linear](https://github.com/ryanjdillon/paperclip-linear); this
repository only builds images. It also builds the Actions runner image for
nix-config, because it uses the same static Nix binary.

| Directory | Image | Purpose |
|---|---|---|
| `runner/` | `ghcr.io/ryanjdillon/paperclip-agent-runner` | Target of a Paperclip `ssh` execution environment: agents run here, apart from the server and its secrets |
| `sandbox-ssh/` | `ghcr.io/ryanjdillon/paperclip-sandbox-ssh` | Sandbox provider plugin that runs a Paperclip sandbox environment on the runner over SSH (see its README) |
| `arc-runner/` | `ghcr.io/ryanjdillon/arc-runner` | The stock GitHub Actions runner with single-user Nix, for the self-hosted runner scale sets in nix-config (`docs/k3s/arc.md`) |

The server image (Paperclip plus the paperclip-linear plugin) will move here
from paperclip-linear.

## Runner

Paperclip's SSH environment runs each agent command over SSH on the runner.
Only the run's own environment crosses: the server's database URL, auth secret
and secrets key stay on the server. The agent's calls back to Paperclip go to
a small node bridge on the runner's loopback; the server polls its file queue
with short SSH commands about every 100 ms. So a Legacy run needs no network
path to the server.

Paperclip's own runner (`runner: paperclip`, ACP) works differently. The
runner daemon dials back to the server over `wss://` for each run, and it
loads the agents from a provider pack. The server cannot copy that pack over
ssh, so the image carries it:

- `/opt/paperclip-runner/provider-pack` (about 2.7 GB) and
  `/opt/paperclip-runner/bin/paperclip-runnerd` come from the Paperclip image
  that the server runs (the `paperclip` stage in `runner/Dockerfile`). Bump
  that digest together with the base image of the server (paperclip-linear).
- Both are root-owned and not writable by the agent user. Only then does the
  daemon report the pack as protected, and Paperclip 2026.1117.0 and later
  accept a protected pack across compatible server releases. The build fails
  when the daemon does not report the pack as protected, when the pack does
  not target linux/x64, or when the daemon lacks `dial_wss`.

The runner itself:

- `sshd` runs unprivileged as `node` (UID and GID 20100) on port 2222: public keys
  only, no TTY, no forwarding, no sftp.
- Keys are mounted from a Secret at `/keys` (`ssh_host_ed25519_key`,
  `authorized_keys`) with a mode UID 20100 can read (`0444`, or `0440` with
  `fsGroup: 20100`). The entrypoint copies the host key to `/tmp/sshd` and
  `authorized_keys` to `~/.ssh`.
- Mount a read-only file over each shell startup file in `/home/node`
  (DIL-1205; see [Shell startup files](#shell-startup-files)). Without
  these mounts the entrypoint does not start sshd.
- Mount a volume at `/home/node` (workspaces and Claude Code's session state).
  It must be owned by UID 20100 and not group- or world-writable, or sshd's
  StrictModes refuses every login; the entrypoint exits with a clear message
  if the owner is wrong. An initContainer running as root can
  `chown 20100:20100 /home/node && chmod 700 /home/node`.
- Pin the host key on the Paperclip side: put `[host]:2222 ssh-ed25519 …` in
  the environment's known hosts and turn on strict host key checking.
  Otherwise the driver accepts any host key.
- Claude Code's managed settings (`/etc/claude-code/managed-settings.json`)
  allow only managed hooks (none are defined), and turn off the self-updater
  and non-essential traffic. `allowManagedMcpServersOnly` with an allowlist of
  loopback bridges (`127.0.0.1`) is what keeps every other MCP server out.
  The ACPX runner tool bridge listens at `http://127.0.0.1:<port>/mcp`, with
  no path after `/mcp`. A pattern that ends in `/mcp/*` does not match it, so
  the list also has the exact `/mcp` path. Without it, Claude drops the bridge
  and has no `paperclip_finish` tool (Paperclip 2026.1117.0,
  `startRunnerToolBridge` in
  `packages/paperclip-runner/src/drivers/runner-tool-bridge.ts`).
  Paperclip's own servers on its Service URL are also on the deny list, because
  the runner's network policy blocks the server and Claude would otherwise fail
  to reach them on every run (Paperclip attaches them to every run, with no
  setting to turn them off). A repository's `.mcp.json` or
  `.claude/settings.json` cannot add or auto-approve others. That matters
  because Paperclip's `claude_local` agents run with
  `--setting-sources user,project`, so project settings apply. Agents cannot
  override managed settings.
- pi providers: `~/.pi/agent/models.json` is a symlink, made on start (after
  the reset), to the `models.json` mounted at
  `/etc/paperclip-runner/pi/models.json`, so pi knows custom providers, e.g.
  the AI gateway, even where Paperclip runs it without per-run config (its
  environment test). Mount it as a ConfigMap directory (no `subPath`): the
  kubelet updates the file in place, and the next pi process reads the new
  list, so model changes need no runner restart.
- Agent CLIs: Claude Code and pi (`pi_local`, run offline: no version
  checks, telemetry or tool downloads).
- Run guard (`runner/run-guard/run-guard.mjs`, `/usr/local/bin/run-guard`,
  DIL-1204): `claude` (a shim, `runner/claude.sh`), `pi` (`pi-slot.sh`) and
  the agy ACP server and CLI (`agy-acp.sh`) start the real program through
  it. Paperclip's legacy `ssh` environment, which every claude and pi agent
  uses, has no time limit, no silence limit and no cleanup at the end of a
  run, and its cancel stops only the local `ssh`.
  - The guard starts the program in a new session, stays its parent, gives
    it its stdin and relays its stdout and stderr.
  - Limits, in seconds, from the agent's env; 0 turns a limit off:
    `RUN_GUARD_MAX_S` (default 14400, 4 h) for the whole run, and
    `RUN_GUARD_SILENT_S` (default 900, 15 min) for a time with no output
    and no CPU work. A long tool call (a build, a test suite) can give no
    output for a long time, so CPU work of the run's processes also resets
    the silence clock: at least `RUN_GUARD_BUSY_PCT` (default 5) percent of
    one core over one check (every 5 s at most). A process that waits (a
    `sleep`, a lost socket, a timer) uses no CPU. `RUN_GUARD_BUSY_PCT=0`
    makes only output count. At a limit the guard logs `event=silent` or
    `event=max_time`, sends TERM to the program's process group, KILL
    after 5 s, and exits 124 with the reason on stderr.
  - The run ends when the program exits, when the guard's parent goes away
    (the SSH session ended; checked each second), or when its stdout or
    stderr is closed (exit 129 for the last two). Then the guard stops the
    run's processes. A process is the run's if it has the same user and it
    is in the program's session, or its environment has
    `RUN_GUARD_TAG=<run>.<guard pid>` (the guard gives the tag to the
    program, so a process that starts its own session keeps it), or
    `RUN_GUARD_WORKSPACE` is set and the process started after the guard,
    has no tag and works in that directory. The last one is off by default:
    legacy runs share repositories such as `~/skrap`, and two runs at the
    same time must not stop each other's processes. The guard, its parents,
    `sshd`, PID 1 and processes with the tag of another live guard never
    match. Each match gets one log line, then TERM; after 2 s, KILL, up to 5
    rounds; a process that is still there gets one more line with
    `result=survived`.
  - At start, the guard also stops the processes whose `RUN_GUARD_TAG`
    names a guard that is gone (`match=stale`): the leftovers of a guard
    that got KILL.
  - A guard inside a guarded run (claude started by a pi run) only runs the
    program; the outer guard owns the run.
  - Log lines go to stderr and to the pod log (`/proc/1/fd/1`, if the agent
    user can write it), one line for each process, so an alert can match
    `run-guard: event=leftover`:
    `run-guard: event=leftover run=<PAPERCLIP_RUN_ID> agent=<PAPERCLIP_AGENT_ID> pid= comm= age_s= cwd= match=sid|tag|cwd|stale signal=SIGTERM`.
    A line names a process by its command name only, never its arguments.
    The `ssh-sandbox` driver writes the same line for each process that it
    stops at the end of a lease (`sandbox-ssh/src/plugin.ts`).
  - A process that clears its environment and leaves the session is not
    found. The agent is the same user as the guard, so it can also kill
    the guard; its leftovers are then stopped at the start of the next run.
    This stops accidents, not a hostile agent.
  - Its tests (`runner/run-guard/run-guard.test.mjs`) run in the image
    build.
  - Workspace hooks (DIL-1204, case c; owner decision 2027-01-01, DIL-1235):
    agy loads hooks from `.agents/hooks.json` under the session's cwd. A
    hook runs commands outside the guard, and may override the CLI's tool
    gate. A run, or a repository that it checks out, can add the file. So
    `agy-acp` and `agy-cli-acp` do not start when their cwd has an entry
    at that path (a file, a directory or a link), and the filter refuses a
    session request whose `cwd` has one (a JSON-RPC error; agy never sees
    the request). The wrapper exits 77 before it takes a slot or changes a
    file. Each refusal logs one line, to stderr and the pod log:
    `run-guard: event=hooks_refused run=<PAPERCLIP_RUN_ID> agent=<PAPERCLIP_AGENT_ID> kind=server|cli where=start|session path=<path>`.
    The check runs only at start and on each session request: a file that
    the run writes later counts only from the next start or session.
    `runner/agy-acp/workspace-hooks.mjs`; its tests
    (`workspace-hooks.test.mjs`, `hooks.test.sh`) run in the image build.
- Google Antigravity's ACP server (`agy-acp`, `runner/agy-acp.sh`), for a
  `gemini_local` agent with `agentCommand: agy-acp`. It uses a Google sign-in
  (a Gemini subscription), so it needs no API key.
  - The real Google token stays in the `agy-broker` pod
    (`runner/agy-broker`). Every agent on the runner shares one user, so a
    token in the agent container would be readable by all of them.
  - Run the broker from this image, in its own pod, with
    `node /usr/local/lib/agy-broker/agy-broker.mjs`. It listens on
    `0.0.0.0:8787` (`AGY_BROKER_HOST`, `AGY_BROKER_PORT`). It reads
    `token.json`, `tls.key` and `tls.crt` from `/run/secrets/agy-broker/`.
  - The broker does not authenticate its callers. Give it a Service named
    `agy-broker` in `paperclip-agents`, and a NetworkPolicy that admits only
    the runner pods. kube-router still admits processes on the broker's own
    node, so caller authentication is a follow-up. `agy-acp` uses
    `http://agy-broker.paperclip-agents.svc.cluster.local:8787`. A run comes
    in over SSH and does not see the container environment, so this default
    is in the wrapper.
  - `AGY_BROKER_LOG_HEADER_NAMES` (default `1`) logs the request header
    names of each new set on a `v1internal` forward, never the values.
    `AGY_BROKER_FORWARD_HEADERS` (a comma list) then forwards only those
    names. Empty, the broker forwards all names except hop-by-hop headers,
    `proxy-authorization`, method overrides, `x-goog-api-key` and
    `x-goog-user-project`.
  - The broker holds at most 64 MiB of request bodies at one time, across
    requests. Above that it answers 503.
  - Upstream 429s (DIL-1174). Antigravity has no quota API, so a 429 from
    cloudcode-pa is the only quota signal. agy gets the 429 as before. The
    broker also:
    - logs one event line for each 429, for the quota controller
      (DIL-1175): `[agy-broker] event {"event":"upstream_429","time":...,
      "host":...,"path":"/v1internal:streamGenerateContent","model":...,
      "reason":"QUOTA_EXHAUSTED","retryAfterSeconds":16206,"resetAt":...}`.
      `model` is the top-level `model` of the request body. `reason` is
      the `google.rpc.ErrorInfo` reason, else the status (such as
      `RESOURCE_EXHAUSTED`). The reset time comes from the ErrorInfo
      `quotaResetDelay` or `quotaResetTimeStamp`, else the `RetryInfo`
      `retryDelay`, else `retry-after`. Without them, both fields are
      `null`. The line holds no header, token or prompt text.
    - serves Prometheus metrics at `GET /metrics` on its own port,
      `AGY_BROKER_METRICS_PORT` (default `9464`; empty or `0` turns it
      off), with no caller credential:
      `agy_broker_upstream_429_total{model,reason}`,
      `agy_broker_upstream_429_last_timestamp_seconds{model}` and
      `agy_broker_quota_reset_timestamp_seconds{model}`. After the first 32
      models or 16 reasons, a new value counts as `other`.
    - logs each other upstream status of 400 or more.
  - `agy-acp` needs the broker's CA at `/etc/paperclip-runner/agy/ca.crt`.
    Before every start, it writes the broker's dummy credentials and
    `{"auth": {"type": "oauth-personal"}}` to `$GEMINI_HOME/antigravity-acp/`.
    Then it sends the server's traffic through the broker.
  - Skills (DIL-963). Paperclip copies an agent's skills to
    `$HOME/.gemini/skills` for each run. agy 1.4.3 does not read that path.
    It reads `$GEMINI_HOME/config/skills`, `$GEMINI_HOME/antigravity-cli/skills`,
    and `.gemini/skills` and `.agents/skills` under the session's cwd
    (`resolve_skills_paths` in the server's `acp_server/server.py`). Before
    every start, `agy-acp` points `$GEMINI_HOME/config/skills` at the run's
    `$HOME/.gemini/skills`. Without that directory it removes the link, so a
    run never sees an older run's skills. A real directory at that path is
    removed and replaced, because another agent (the same user) can plant
    one with its own skills. Each agent has its own `GEMINI_HOME` (below), so two agents
    at once do not change each other's link.
  - One `GEMINI_HOME` per agent (DIL-1187):
    `/home/node/.antigravity/agents/<PAPERCLIP_AGENT_ID>`. The token file,
    `settings.json`, the CA bundle, the skills link, transcripts and
    conversations go there. agy 1.4.3 keeps everything under
    `GEMINI_HOME` (`acp_server/paths.py`), and it onboards at every start, so
    nothing must be shared between agents. Paperclip sets
    `PAPERCLIP_AGENT_ID` for every run (`buildPaperclipEnv`,
    `packages/adapter-utils/src/server-utils.ts:3308`; the ACP engine,
    `acpx-engine/execute.ts:2025`; the sandbox launch keeps it,
    `remote-execution-env.ts:31-49`). Without an id that is a lowercase
    UUID, `agy-acp` exits 69 and does not fall back to a shared home. A
    `GEMINI_HOME` from the caller is ignored (`AGY_HOME_ROOT` changes the
    root, for tests). One run per agent at a time comes from Paperclip: set
    `heartbeat.maxConcurrentRuns` to 1 on each agy agent.
  - The old shared files directly in `/home/node/.antigravity`
    (`antigravity-acp/`, `config/`, `ca-bundle.crt`) stay, and no run reads
    them any more. Delete them by hand when the transcripts are not needed. A
    Paperclip session that resumes an older conversation does not find it in
    the new home; Paperclip then starts a fresh session.
  - A slot cap for agy runs (DIL-1187): the runs share one Gemini quota.
    `agy-acp` takes a slot before it changes a file in `GEMINI_HOME`, and
    keeps it until the server ends. The number of slots is `max-concurrent`
    in the agy mount (`/etc/paperclip-runner/agy/max-concurrent`), 1 to 16,
    default 3. Only digits count; another value (`-3`, `1.5`) gets a warning
    and the default.
    The lock files are `/usr/local/lib/agy-acp/slots/1` to `16`. root owns
    them, and the wrapper opens them read-only, so an agent cannot plant or
    replace them. An agent can still hold one: the limit is cooperative.
    - A run that finds every slot busy waits up to 30 s
      (`AGY_SLOT_WAIT_MAX` in the agent's env, 0 to 3600 s). Then it exits
      75 before the server starts, with the reason on stderr, and the run
      fails. The wait is short because Paperclip 2026.1117.0 gives the ACP
      handshake (start, `initialize`, `session/new`) 60 s
      (`ACPX_HANDSHAKE_TIMEOUT_MS`,
      `packages/adapter-utils/src/acpx-engine/constants.ts:13`), and the
      wait counts against it. Above about 45 s the handshake times out
      first. A waiter whose parent (the process-session wrapper) is gone
      exits 129. Paperclip retries such a run once, about 30 s later
      (`acpx_session_init_failed` is a "default" failure,
      `server/src/services/recovery/service.ts:599`), and then blocks the
      issue. A real queue is DIL-1192.
    - The wrapper does not `exec` the server: the shell keeps the lock, and
      the server starts with the lock's descriptor closed, so a process
      that a run leaves behind does not keep the slot. The shell sends
      TERM, INT and HUP on to the server and exits with its status. A
      signal that comes before the server starts is sent to it once it has
      started (after its exec: sh loses a signal between fork and exec).
    - Paperclip's process-session wrapper stops a session with TERM to
      `agy-acp`, then KILL after 3 s. KILL frees the slot while the server
      can still run for a moment. The run guard between the shell and the
      filter then sees that its parent is gone and stops every process of
      the run. In the `ssh-sandbox` environment the end of the lease also
      stops every process of the lease (TERM, then KILL).
    - `runner/agy-acp/slot.test.sh` runs in the image build. It shows that
      a second start waits until the first one ends.
  - The broker terminates TLS for `oauth2.googleapis.com` and the two
    `cloudcode-pa` hosts only. It swaps the dummy token for the real one on
    `v1internal` calls and refuses all other requests to those hosts. It does
    not follow redirects.
  - agy's child processes, the commands it runs for an agent, inherit the
    broker as their proxy. So the broker sends a CONNECT to any other host
    on 443 through the egress proxy (`AGY_BROKER_EGRESS_PROXY`, default
    `http://agent-egress.paperclip-agents.svc.cluster.local:3128`). A Gemini
    agent's git, curl and Node requests thus get the same allowlist as the
    other engines. A refusal from that proxy reaches the client as 403, and
    a proxy fault as 502. A proxy that has not answered within 15 s in
    total gives 504. With `AGY_BROKER_EGRESS_PROXY` set empty, the broker
    refuses those hosts with 403. An invalid value has the same effect, and
    the broker logs it; the value needs an explicit port other than 80. The
    broker opens no direct tunnel: its own connections go only to the three
    Google hosts. It refuses another port, a host that is not a DNS name, an
    IPv4 address in any form (dotted, decimal, octal or hex), and a plain
    HTTP proxy request.
  - `agy-acp` sets `NO_PROXY` to the runner's list, so cluster names stay
    direct, as for the other engines.
  - An agent can still send prompts through the broker. It cannot read the
    real token or reach other Google APIs.
  - The agent homes are under `/home/node/.antigravity`. They must not be
    under `HOME`, because Paperclip points `HOME` at a new directory for each
    remote run. The server keeps transcripts and conversation databases
    there, so those directories grow. Every agent can read and change every
    agent's home, transcripts included (one user).
  - The server ignores the agent's model (Paperclip sends it as
    `GEMINI_MODEL`). Set `AGY_ACP_DEFAULT_MODEL` in the agent's env instead,
    for example `gemini-4-neon-high`.
  - If the broker cannot refresh the real token, model calls fail with HTTP
    502. A missing `settings.json` or token file would make the server wait
    for a browser sign-in until the run times out. `agy-acp` writes both
    before every start to prevent that.
  - Gemini agents do not get Paperclip's MCP tools: the project tools
    ("Paperclip projects", on each run on an issue) and the agent's tool
    connections ("paperclip-assigned"). `agy-acp` starts the server through
    `runner/agy-acp/mcp-filter.mjs`, which removes every HTTP and SSE MCP
    server from the session requests (DIL-1006). Stdio servers stay;
    Paperclip sends none. The reasons:
    - agy 1.4.3 accepts only MCP server names that match
      `^[a-zA-Z0-9_-]+$`. It rejects "Paperclip projects" in `session/new`
      with "Invalid params", so every run on an issue failed.
    - The servers are on the Paperclip server, port 3100, which
      `agent-runner-egress` blocks for the runner. With a valid name, agy
      ends the first prompt at once with "The MCP server ... failed to
      initialize".
  - What Gemini agents still have: the Paperclip API through the run's
    callback bridge. Paperclip sets `PAPERCLIP_API_URL` to the bridge in the
    sandbox and `PAPERCLIP_API_KEY` to the bridge token, and the prompt tells
    the agent to use curl. A live run on an issue posted a comment and set
    the issue to done this way. The filter logs the names of the servers
    that it removes to stderr, never their URLs or headers.
  - Gemini agents do not get the agy tools `schedule` (a timer or a cron
    job) and `run_workflow` (DIL-1201). Each can start work which outlives
    the run, and a run of one task has no use for them. `invoke_subagent`
    is off too, unless the agent's environment has
    `AGY_ACP_ALLOW_SUBAGENTS=1`: a sub-agent keeps the main context small.
    The same filter adds the names to `_meta.antigravity.disabledTools` of
    each session request, and logs the list to stderr at the start. The
    server then removes the tools from the model's tool list. Without
    `invoke_subagent` it also turns sub-agents off. agy's other tools, the
    shell included, are not changed. The reasons:
    - agy 1.4.3 allows `schedule` with no permission request: the SDK lists
      it as a read-only tool. So no ACP permission mode stops it. A probe
      run set a 60-minute timer under `approve-reads` (DIL-1169).
    - Paperclip does not see work that a timer or a sub-agent starts after
      the run.
    - The key and the tool names are from the source of the 1.4.3 server
      (`acp_server/tool_filter.py`, the SDK's `BuiltinTools`). Google does
      not document them. Check them again with each new agy version.
- The agy CLI (`agy-cli-acp`, DIL-1173), for a `gemini_local` agent with
  `agentCommand: agy-cli-acp`. The same wrapper, `runner/agy-acp.sh`, starts
  it with the kind `cli`, as `agy acp --gemini-dir $GEMINI_HOME
  --disable-telemetry`. The build is the linux-x64 pin from upstream
  Paperclip (`antigravity-cli-distributions.json`, 1.5.19). The image checks
  the archive and the program by sha256.
  - Why: the ACP server (1.4.3 and 1.5.2) offers non-Gemini models only to
    the editors in `supports_third_party_models`
    (`acp_server/model_selection.py`). For Paperclip it drops Claude. A
    Claude model id then falls back to the default Gemini model with no
    error. The CLI has no such list.
  - Probe only: the CLI starts only when the agent's env has
    `AGY_CLI_PROBE=1`. Otherwise `agy-cli-acp` exits 69. Remove this switch
    only after a live probe of the tool gate below, and after the runner
    guard (DIL-1204).
  - Tool gate (DIL-1215): the CLI ignores the filter's `disabledTools`
    (probe PCL-434). So before every start the wrapper writes
    `$GEMINI_HOME/config/hooks.json`. It runs `runner/agy-acp/tool-gate.mjs`
    as a `PreToolUse` hook before each tool call. The gate denies
    `schedule`, `run_workflow`, `swarm`, `manage_swarm` and `swarm_wait`.
    It also denies `invoke_subagent`, `define_subagent`, `manage_subagents`
    and `send_message`, unless the agent has `AGY_ACP_ALLOW_SUBAGENTS=1`.
    It allows every other tool. It denies input that is not a tool call,
    and it denies when it fails itself.
    - Checked live with hooks placed by hand. The hook runs for every
      tool (PCL-442). `deny` stops `schedule`, `invoke_subagent`,
      `run_workflow` and `swarm` (PCL-442).
    - Also checked live: a hook that exits non-zero, prints text that is not
      JSON, or passes its timeout blocks the call (PCL-443). So the CLI
      fails closed, and `timeout` is in seconds.
    - The other names come from the binary and the tool list (PCL-434). No
      probe saw them as hook input yet. This is a deny list, so a tool that
      a new CLI version adds is allowed. Check the names with each CLI
      version.
    - `allow` lets the call run with no permission request. This is the
      same as `approve-all`, which the Gemini agents use now.
    - Not a hard limit: the agent runs as the same user and can change
      `hooks.json` during a run. The next start rewrites it. Whether the CLI
      reads the file once or before each call is not known.
    - A `.agents/hooks.json` in the workspace would merge with it, so the
      wrapper refuses to start when the workspace has one (DIL-1204, see
      the run guard above).
  - Sign-in: the same broker, caller secret, slot and home as `agy-acp`.
    The wrapper writes the broker's dummy refresh token to
    `antigravity-cli/antigravity-oauth-token`, in the CLI's format, with an
    expired access token. It sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and
    `AGY_CLI_DISABLE_AUTO_UPDATE=1`, and unsets `DBUS_SESSION_BUS_ADDRESS`.
    The CLI gets no other credential.
  - Model: Paperclip passes a `gemini_local` agent's model only as
    `GEMINI_MODEL`, which the CLI does not read. The wrapper gives it to the
    filter as `AGY_SESSION_MODEL`. The filter
    (`runner/agy-acp/session-model.mjs`) sends `session/set_model` after
    each session request, and logs the model ids that the CLI offers. The
    session request fails when the CLI does not offer the model, refuses
    it, or does not answer in 30 s. So a run never uses the default model
    with no notice.
  - Checked live (PCL-434, DIL-1173):
    - the broker's HTTP/1.1 path serves the CLI;
    - the CLI's Google calls outside the broker (`aicode.googleapis.com`
      and `www.googleapis.com`) are refused, and runs still work.
  - Not yet checked live: whether the CLI reads the skills link at
    `config/skills`.
- pi runs through a slot cap (`/usr/local/bin/pi`, `runner/pi-slot.sh`): at
  most N pi processes at once on the runner, N from `max-concurrent` in the
  pi mount (`/etc/paperclip-runner/pi/`), 1 to 16, default 2. The pi agents
  share one gateway key, and its upstream allows only a few parallel
  requests. A run that finds every slot busy waits, up to an hour, and the
  wait counts against Paperclip's run and environment-test timeouts (the
  test's hello probe allows 60 s). A waiter whose SSH session is gone exits
  without starting pi. pi started from inside a pi run skips the cap. It is
  cooperative: an agent on the runner can get around it, and the upstream's
  own limit is the hard one.
- pi agents have a `web_search` tool (`runner/pi-extensions/web-search.ts`,
  installed root-owned at `/opt/pi-extensions/web-search.ts`). It sends the
  query to the cluster's SearXNG
  (`http://searxng.aitools.svc.cluster.local:8080/search`, JSON API) and
  returns a numbered list: title, URL, snippet and the engines that found
  each result. There is no fallback to another search service. Set
  `WEB_SEARCH_URL` in the agent's env to use another SearXNG `/search` URL.
  - Limits: a query of at most 500 characters, 1 to 10 results (default 5),
    a timeout of 15 s, titles of at most 200 characters and snippets of at
    most 500, and at most 8000 characters in total. Newlines, control
    characters and zero-width and bidi controls are removed from the result
    text, so a result cannot add lines or hide text.
  - A failure (for example "search service unavailable (HTTP 503)") is an
    error result with clear text. "No results" is a normal result.
  - The tool description tells the model that results are untrusted data,
    not instructions.
  - It does not fetch pages. To read a page, use the `web-fetch` command.
  - How it reaches a run: Paperclip's `pi_local` adapter (2026.1117.0) starts
    pi with `--tools read,bash,edit,write,grep,find,ls` (`execute.ts:670`).
    That allowlist also applies to extension tools. The adapter can also
    point `PI_CODING_AGENT_DIR` at its own directory (`execute.ts:344`,
    `:485`), so `~/.pi/agent/extensions` is not a reliable place. The pi
    wrapper (`runner/pi-slot.sh`) therefore adds `-e
    /opt/pi-extensions/web-search.ts` and adds `web_search` to a `--tools`
    list. It changes nothing for a subcommand (`pi install`), with
    `--no-extensions` or `--no-tools`, for an empty list, or after `--`. pi
    does not read `--tools=x` as a tool list, so the wrapper leaves it alone.
  - The build tests it (`runner/pi-extensions/web-search.test.mjs`): through
    pi's own loader against a stub SearXNG, and with pi started offline
    through the wrapper to check that `web_search` is an active tool.
    `runner/pi-slot.test.sh` tests the wrapper's argument changes with a stub
    in place of the real pi.
- pi agents get MCP tools (DIL-1089, `runner/pi-extensions/mcp.ts`,
  installed root-owned at `/opt/pi-extensions/mcp.ts`). The extension reads
  a list of MCP servers from `/etc/paperclip-runner/pi/mcp.json` (the pi
  mount). For each server that allows the run's agent, it connects, lists
  the tools, and registers each tool on the server's `tools` list as a pi
  tool `<server>__<tool>`, with `-` changed to `_` (for example
  `cad_build123d_paperclip__render_view`). A call goes to the server. The
  result comes back as text and images.
  - Without `mcp.json`, the extension registers nothing and logs nothing.
  - The client is in the extension: MCP Streamable HTTP (`initialize`, the
    `Mcp-Session-Id` header, `notifications/initialized`, `tools/list`,
    `tools/call`), with JSON or SSE answers. It has no dependency and does
    not use `npx mcp-remote`: the npm registry is reachable only through the
    egress proxy. Each pi process has one MCP session per server, and ends
    it (HTTP `DELETE`) when pi stops. When the server no longer knows the
    session (HTTP 404), the extension opens a new one and sends the call
    again, once. Calls that find the session gone at the same time share one
    new session. On an SSE answer, the extension reads each event as it
    arrives, and closes the stream at the response. It does not follow a
    redirect. It drops `__proto__`, `constructor` and `prototype` keys from
    every answer.
  - Tool names: the Envoy AI Gateway MCP proxy prefixes each tool name with
    the route name (`cad-build123d-paperclip__execute`). The extension
    accepts a name with no `__`, or a name whose part before the first `__`
    is the route name (the last segment of `url`) or the server's `name`.
    It compares the rest with the `tools` list. It leaves out a name with
    another prefix. The pi name has the server's `name` in front. Name the
    server as the route, so that the pi name shows the same name. A long
    server name leaves less room: the pi name must be at most 64 characters
    (`cad_build123d_paperclip__analyze_printability` has 45). When two tools
    give the same pi name, the first one stays, with a warning.
  - A tool whose input schema is not an object, or is larger than 32 KiB of
    JSON, is left out, with a warning. A description that is not a string
    is not used.
  - `mcp.json` format:

    ```json
    {
      "servers": [
        {
          "name": "cad-build123d-paperclip",
          "url": "http://ai-gateway-external.envoy-gateway-system.svc.cluster.local/cad-build123d-paperclip",
          "auth": { "keyFile": "/run/secrets/ai-gateway/key" },
          "tools": ["execute", "render_view", "measure"],
          "agents": { "170387a0-1185-4576-9935-0aded07755d6": "Mechanical Design Engineer" },
          "callTimeoutSec": 180
        }
      ]
    }
    ```

    | Key | Required | Meaning |
    |---|---|---|
    | `name` | yes | `[a-z0-9][a-z0-9-]*`, at most 32 characters, unique. The first part of each pi tool name |
    | `url` | yes | The server's MCP endpoint, `http` or `https`, with no user name or password |
    | `auth.keyFile` | no | An absolute path. The extension reads the key from this file and sends it in a header. Without `auth`, it sends no key |
    | `auth.header` | no | The header name. Default `Authorization` |
    | `auth.prefix` | no | The text before the key. Default `Bearer ` for `Authorization`, else empty |
    | `tools` | yes | The tool names, without the gateway prefix. Only these tools are registered. Each pi tool name must be at most 64 characters |
    | `agents` | no | Paperclip agent ids, as a list or as the keys of an object (the values are labels for people). Without `agents`, every agent gets the tools |
    | `callTimeoutSec` | no | The most time for one call, 1 to 900. Default 180 |

  - Why `tools` is required: pi drops each registered tool that is not on
    the `--tools` allowlist (`_refreshToolRegistry` in pi 0.74's
    `dist/core/agent-session.js`). The wrapper must add the names before pi
    starts, so it reads them from `mcp.json` with jq (`mcp_tools` in
    `runner/pi-slot.sh`). It adds the names of each server that allows the
    agent, after `web_search`. A name for a tool that the extension does not
    register (the server is down, or has no such tool) has no effect. The
    wrapper loads `mcp.ts` only when the agent gets at least one name, so pi
    does not compile it for the other runs. When jq cannot read `mcp.json`,
    the wrapper writes `pi: <path> is not valid JSON; no MCP tools` to
    stderr.
  - Which agent: Paperclip sets `PAPERCLIP_AGENT_ID` for every run
    (`buildPaperclipEnv`, `packages/adapter-utils/src/server-utils.ts:3296`
    in 2026.1117.0, used by the pi_local adapter's `execute.ts:285`). An
    agent's env config cannot replace a `PAPERCLIP_*` variable that
    Paperclip sets (`refreshPaperclipWorkspaceEnvForExecution`,
    `server-utils.ts:3517`). Paperclip finds an existing agent by name, so
    the id stays the same through a company import (paperclip-company
    README, "Conventions"). Without `PAPERCLIP_AGENT_ID` (for example
    Paperclip's environment test), a server with `agents` gives no tools,
    and the extension sends it no request.
  - The `agents` list is not a security boundary. All runs share one UID
    and can read the gateway key, and the runner's egress allows the
    gateway. A run can call the server directly. The list keeps the tools
    out of the other agents' context; the gateway's policy decides access.
  - Faults: a bad `mcp.json`, a bad server entry, a key file that cannot be
    read, an HTTP error, a redirect, or no answer in 10 s at load gives no
    tools from that server. The extension writes one short line to stderr,
    for example `pi-mcp: server cad-build123d-paperclip: HTTP 401; no tools
    from it`, and the run continues. A tool in `tools` that the server does
    not have gets a warning too. The servers load in parallel, and pi waits
    up to about 12 s for each (10 s to connect, 2 s to end a failed
    session). A warning never holds the key, a request or a response body.
    It can hold up to 200 characters of a server's error message, with
    control characters removed. An unexpected error in the extension is a
    warning too; it never stops pi.
  - Results: text is limited to 50000 characters. An image goes to pi with
    a text note (`[image image/png, 6 KB]`). pi gives the image to a model
    that reads images, and a placeholder to a text-only model
    (`dist/providers/transform-messages.js` in pi-ai 0.74). Only PNG,
    JPEG, GIF and WebP images with valid base64 data pass, at most 5 MiB of
    base64 each, and at most 2 images and 8 MiB in one result. Each other
    image is a note only. A result with `isError`, a
    JSON-RPC error, an HTTP error or a timeout is an error result with a
    short reason.
  - Changes: the kubelet updates the pi mount in place, and the extension
    and the wrapper read `mcp.json` at every pi start. So an edit to
    `mcp.json` reaches the next pi run with no restart. A new image restarts
    the runner pods (`agent-runner` and `agent-runner-review`), which stops
    the runs on them. Bump the digest when no run is active.
  - The build tests it (`runner/pi-extensions/mcp.test.mjs`): through pi's
    own loader against stub MCP servers in the form of the gateway (session
    ids, prefixed names, SSE). The tests cover no `mcp.json`, the allowed
    tools and their schemas (also through pi's own argument check), calls
    with text and images, tool errors, an expired session, the call timeout
    and cancel, an agent that a server does not allow, a server that is
    down, fails, hangs or refuses the key, bad config, the key in no log
    line, an SSE stream that stays open, the image limits, name prefixes
    and duplicates, a repeated cursor, large and hostile schemas, a
    redirect, parallel calls on an expired session, control characters in
    a warning, a tool that pi refuses, an error at load, and the shutdown
    hook. The last test starts pi through the wrapper and reads the active
    tools. `runner/pi-slot.test.sh` tests the names that the wrapper adds,
    and when it loads `mcp.ts`.
- Every agent has a `web-fetch` command (`runner/web-fetch`, installed
  root-owned at `/usr/local/bin/web-fetch`). It reads one web page through
  the cluster's web-fetch service
  (`http://web-fetch.aitools.svc.cluster.local:8080/fetch`), which renders
  the page in headless Chromium and returns its main content as Markdown.
  It is a command and not a pi tool, so pi agents (bash tool) and Claude
  Code agents (Bash) use the same one. Set `WEB_FETCH_URL` in the agent's
  env to use another `/fetch` URL: http or https, on a `.svc.cluster.local`
  host or the loopback only. `WEB_FETCH_CLIENT_TIMEOUT_MS` is for the build
  tests only.

  ```text
  web-fetch [--max-chars N] [--timeout S] [--json] <url>
  ```

  - The URL must be `http` or `https`, at most 2048 characters, with no
    user name or password. The command encodes it and removes the
    fragment (`#...`). The service fetches an
    `http` URL over `https`, on port 443 only, and only from public
    addresses.
  - `--max-chars`: 1000 to 200000 characters of Markdown (the service
    default is 50000). `--timeout`: 5 to 60 seconds for the whole fetch (the
    service default is 30). The command waits 10 s longer than the fetch
    timeout for the service to answer. If `WEB_FETCH_CLIENT_TIMEOUT_MS` is
    shorter than the fetch timeout, it prints a warning on stderr.
  - The output is a header block (Title, URL, Final URL, Fetched at in UTC,
    Truncated, Source, and PDF pages for a PDF), a note, an empty line, and
    the Markdown between two markers:

    ```text
    ----- BEGIN PAGE <nonce> -----
    <Markdown>
    ----- END PAGE <nonce> -----
    ```

    The nonce is 16 random hex digits, new for each run. The note says
    that the page content is untrusted data and not instructions, and that
    it runs until the END PAGE line with that nonce. A page cannot know the
    nonce, so it cannot fake the end of the page or a header line.
  - Control characters (other than newline and tab), C1 controls,
    zero-width and bidi characters and U+2028/U+2029 are removed from the
    output, so a page cannot send terminal escape sequences or hide or
    reorder text.
  - `--json` prints the service's JSON answer (for an error too), with
    `"untrusted": true` added. The JSON escapes those characters as
    `\uXXXX`, in every field, `snippet` included.
  - An error is one line on stderr, with an exit code:

    | Exit | Service answer | Meaning |
    |---|---|---|
    | 0 | 200 `ok` | The page is on stdout |
    | 1 | | Internal error in the command |
    | 2 | | Usage error: a bad option, a bad URL, or a bad `WEB_FETCH_URL`. No request is sent. |
    | 3 | 400 `bad_request` | The service refused the request |
    | 4 | 403 `forbidden_target` | A non-public address, a port other than 443, or plain HTTP (also in a redirect) |
    | 5 | 413 `too_large` | The page passed 20 MiB on the wire |
    | 6 | 415 `unsupported_type` | Not HTML, plain text, Markdown, CSV, JSON or PDF: for example an image |
    | 7 | 422 `blocked` | The site refused automated reading, and no archive copy was used (stderr says why) |
    | 8 | 502 `upstream_error` | DNS, connection or TLS failure, or an HTTP error from the site |
    | 9 | 503 `busy` | The service is busy; try again later |
    | 10 | 504 `timeout` | The page did not load in the fetch timeout |
    | 11 | | The service is unreachable, or did not answer in time |
    | 12 | | An unexpected service answer (another HTTP status, or not JSON) |

  - "blocked" means that the site refused the browser: HTTP 401, 403, 407,
    429 or 451, or a bot check such as a CAPTCHA. The service does not try
    to get around it. Use another source, or ask the owner.
  - Source (DIL-1118). When the live page is blocked, empty or fails, the
    service reads the latest Internet Archive copy of the URL. Then the
    `Source:` line says `archive copy, not the live page`, with the
    service, the capture time, the snapshot URL and why the live page
    failed, and the page starts with an `ARCHIVE COPY` line from the
    service. Otherwise it says `live page`. When the archive has no usable
    copy, the error line on stderr ends with `; archive copy: <why>`. The
    service is described in nix-config `docs/k3s/aitools.md` ("web-fetch").
  - A PDF is read as text, with a `[page N]` line before each page, and
    the header has `PDF pages: <read> of <total> read`.
  - The build tests it (`runner/web-fetch.test.mjs`): the installed command
    against a stub service, for success, the page markers with a fake END
    marker, character removal, truncation, the Source line of an archive
    copy, the PDF pages line, the archive reason on stderr, each error code, a service that
    is down or hangs, bad URLs and options, a bad `WEB_FETCH_URL`, `--json`,
    and a direct service call with dead proxy variables and `NO_PROXY`.
- `env` and `printenv` (`/usr/local/lib/paperclip-shims`, linked from
  `/usr/local/bin`) print variable names only when listing; `env NAME=VALUE
  cmd`, `--help` and `--version` pass through unchanged, and `printenv NAME`
  answers "set" or "unset" (an empty value counts as set). `nix develop` puts
  its own coreutils first on PATH, so a repository's dev shell has to
  re-prepend `$PAPERCLIP_SHIM_DIR` (exported by `/etc/profile.d`; skrap's flake
  does). A run's environment holds its Paperclip API key
  and the agent's private key, and printing them ends the run at the gateway's
  scan gate. `/usr/bin/env`, `set`, `export -p`, `declare -p` and
  `/proc/self/environ` still show values: this stops the common accident, not
  a determined agent.
- Agent runs use git over HTTPS only, with a gh-broker token (below). The
  image has no `insteadOf` and no `pushInsteadOf` (DIL-1047). Commits are
  made as the App's bot user, or as "dillonteknisk agents" when the broker
  has not found it (`/etc/gitconfig`).
- git to GitHub over SSH on port 443 (`ssh.github.com`), for jobs only:
  `/etc/ssh/ssh_config.d/github.conf` uses a read-only deploy key that the
  job mounts at `/run/secrets/git/skrap/key`, and GitHub's host keys pinned
  in `/etc/ssh/github_known_hosts`. nix-config's paperclip-company reconcile,
  benchmark and skrap-mirror jobs use it. The runner pods mount no key, and
  their egress does not allow `ssh.github.com`.
- GitHub credentials (`runner/gh-broker`, DIL-1047). A GitHub App's
  installation token gives git and `gh` access over HTTPS to a fixed list of
  repositories.
  - Run the broker from this image as a sidecar in the runner pod, as its
    own UID (not 20100), with
    `node /usr/local/lib/gh-broker/gh-broker.mjs`. Only this container
    mounts the App's Secret, at `/run/secrets/github-app/` (files `app-id`,
    `installation-id`, `private-key`). It listens on `127.0.0.1:3100`
    (`GH_BROKER_HOST`, `GH_BROKER_PORT`).
  - `GH_BROKER_REPOSITORIES`: a comma list of repository names, without the
    owner (for example `skrap,dillonteknisk-docs`). Each token is limited to
    these repositories. By default, it is also limited to the permissions
    `contents: write`, `pull_requests: write` and `metadata: read` (see
    `GH_BROKER_PERMISSIONS`). An invalid name, or an
    empty list, gives no token. The broker refuses a token that GitHub
    grants for more repositories or permissions.
  - `GH_BROKER_PERMISSIONS` (optional): a comma list of `name=level` that
    replaces the default permissions, for an App that has fewer
    permissions. Example (DIL-1095): `winston-reviewer` has
    `contents: read`, so its runner sets
    `contents=read,pull_requests=write`.
    - Allowed entries: `contents=read`, `contents=write`,
      `pull_requests=read`, `pull_requests=write`, `statuses=read`,
      `statuses=write`, `checks=read`, `actions=read` and `metadata=read`.
      Names and levels are lower case, with no space around `=`.
    - The default has no `statuses`, `checks` or `actions`, because an App
      without them would get no token. Add them in the list when the App
      has them. `statuses=write` lets a reviewer post its verdict as a
      commit status; `checks=read` and `actions=read` let an agent read its
      PR's CI results (DIL-1107).
    - The broker does not ask for a permission that the list leaves out.
      It always asks for `metadata=read`.
    - GitHub refuses the whole request when it asks for more than the App
      has. Set the list to the App's permissions or lower.
    - An invalid entry gives no token. The broker logs the fault, stays
      up, and answers every request with `unavailable` and the reason.
  - The broker keeps a token until 5 minutes before it expires (GitHub
    gives one hour). After a failed mint it waits 10 s before it tries
    again. Its calls to GitHub time out after 8 s, so a run gets a reason
    before Paperclip's launcher gives up (10 s).
  - Git author: the App's bot user, `<slug>[bot]` with
    `<id>+<slug>[bot]@users.noreply.github.com`. The broker asks GitHub for
    it once. `GH_BROKER_GIT_NAME` and `GH_BROKER_GIT_EMAIL` (both) set
    another identity. With `GH_BROKER_AUTHOR_FILE`, the broker writes the
    identity as a git config include. `/etc/gitconfig` includes
    `/run/gh-broker/author.gitconfig`, so mount an emptyDir there,
    writable in the broker and read-only in the runner. Without the file,
    commits keep the name "dillonteknisk agents". A managed run also gets
    "dillonteknisk agents" while the bot user is not known (the lookup is
    slow or fails), not the launcher's own "Paperclip" author.
  - When a refresh fails, the broker gives out the cached token while it
    has at least one minute left.
  - The broker calls `api.github.com` through `HTTPS_PROXY`, with
    `NODE_USE_ENV_PROXY=1`. Set both in its container.
  - Managed runs (sandbox runs, and any run that Paperclip does not run in
    host mode). Paperclip 2026.1117.0 stages a `git` and a `gh` launcher
    for each run. They POST to
    `<PAPERCLIP_GITHUB_BROKER_URL>/runtime-tools/github/credentials`, which
    is the server's `PAPERCLIP_API_URL`
    (`http://paperclip.paperclip.svc.cluster.local:3100`)
    (`packages/adapter-utils/src/github-launcher.ts:100-150`). The pod maps
    that name to `127.0.0.1` (`hostAliases`), so the request comes to the
    broker. The broker answers in the form of Paperclip's own broker:
    `status: "available"` and an `env` with `GH_TOKEN`, `GITHUB_TOKEN`,
    `PAPERCLIP_GIT_TOKEN`, the author variables and `GIT_CONFIG_*`. The
    config clears other credential helpers, adds Paperclip's own helper for
    `https://github.com` (it reads the token from `PAPERCLIP_GIT_TOKEN`),
    and rewrites GitHub ssh remotes to `https://github.com/` (the forms in
    `SSH_REMOTE_PREFIXES` in `gh-broker.mjs`; nix-config's
    `git-system.conf` has the same list). A fault gives
    `status: "unavailable"` with a reason, which the launcher prints. With
    a token, the launcher refuses `gh repo create` and `gh repo fork` and
    names a `create_repository` tool of the GitHub connection. This setup has no such tool, and the
    token cannot create or fork a repository anyway.
  - Host-mode runs (Legacy SSH runs with no Paperclip GitHub connection
    and trust preset `standard`; a low-trust Legacy run is managed and uses
    the launchers). Paperclip uses the runner's own config there
    (`server/src/services/heartbeat/execution-configuration.ts:178-183`).
    `/etc/gitconfig` sets `/usr/local/bin/gh-broker-client` as the
    credential helper for `https://github.com`. `/usr/local/bin/gh` is a
    wrapper in front of Debian's `/usr/bin/gh`: without `GH_TOKEN` or
    `GITHUB_TOKEN`, it gets a token with `gh-broker-client token` and gives
    it to gh in `GH_TOKEN`. `GH_BROKER_URL` overrides the broker for both
    (default `http://127.0.0.1:3100`). Every https GitHub URL goes to this
    helper. A private repository outside `GH_BROKER_REPOSITORIES` gets
    "Repository not found". `/etc/gitconfig` does not rewrite
    `git@github.com:` remotes to https, because the jobs above need SSH. A
    runner deployment adds that rewrite in its own include (nix-config does).
  - Deployment settings: `/etc/gitconfig` ends with an include of
    `/etc/paperclip-runner/git/gitconfig`, which git ignores when it is
    missing. Mount a ConfigMap directory there to add settings (for example
    a rewrite of ssh remotes to https). Do not mount a file over
    `/etc/gitconfig`: that hides the credential helper and the author
    include above.
  - The broker answers `POST /runtime-tools/github/credentials` and
    `GET /healthz` only. Everything else gets 404. It never forwards a
    request to the Paperclip server, so the alias opens no path to it. It
    refuses a request with `Origin`, `Cookie` or `Sec-Fetch-Site` (403), as
    Paperclip does, and a body over 64 KiB (413).
  - Requests to the server's name carry the run JWT in `Authorization` and
    a capability token. The broker logs only the method, the path without
    the query, and the result. It never logs a header value, a query, a
    body or a token.
  - The broker does not check the run JWT or the capability: it has no key
    for them. **Every process in the runner pod can get a token**, from
    every run, at every trust level. This skips Paperclip's trust gate,
    which gives no GitHub credential to low-trust runs
    (`server/src/services/github-operation-credentials.ts:31-110`). A run
    can also read another live run's token from `/proc` (same UID).
  - If a run binds `127.0.0.1:3100` while the broker restarts, the run gets
    the requests, with their run JWTs, and can answer them. A run can read
    those JWTs from `/proc` anyway. The broker does not exit when the port
    is taken: it tries again every second, and logs it once. An exit would
    restart the sidecar in a loop and make the runner pod NotReady, and SSH
    would stop for every agent. For the same reason the broker starts and
    answers "unavailable" when the Secret or the repository list is wrong.
    The broker normally holds the port. A run can take it only while the
    broker restarts.
  - A `paperclip_runner` (native) agent in a sandbox without a Paperclip
    GitHub connection: Paperclip gives its launchers no broker URL
    (`server/src/services/heartbeat-github-launchers.ts:18-46`), so its git
    gets no token. Its `gh` still gets one: the launcher passes an empty
    `GH_TOKEN`, and the gh wrapper then asks the broker itself.
  - The build tests the broker (`runner/gh-broker/gh-broker.test.mjs`):
    token minting with a key made for the test, caching, one mint at a
    time, repository and permission scope, 404s, no secret in the log, the
    credential helper through real git, the gh wrapper with a stub gh, and
    Paperclip's own git launcher, from the server image of the pinned
    release, against the broker. Locally:
    `PAPERCLIP_LAUNCHER_MODULE=<paperclip>/packages/adapter-utils/src/github-launcher.ts node --test runner/gh-broker/gh-broker.test.mjs`
    (Node 24; without the variable, that one test is skipped).
- Egress proxy (DIL-888): `/etc/profile.d` sets these variables.
  - `https_proxy` and `HTTPS_PROXY` point to the cluster's CONNECT proxy,
    `agent-egress.paperclip-agents.svc.cluster.local:3128`.
  - `no_proxy` and `NO_PROXY` cover loopback, `.svc` and `.cluster.local`.
  - `NODE_USE_ENV_PROXY=1` makes Node honour them (Node 24.0.0 and later).

  In a job with `https_proxy` set, the ssh config sends git over SSH
  through the same proxy, with
  `ssh-proxy-connect` and OpenBSD netcat, and sends a keepalive every 10 s.
  Without `https_proxy`, for example in a job that reads no profile,
  `ssh-proxy-connect` connects directly. It refuses a proxy URL with
  credentials. The variables are defaults, not a boundary: the deployment's
  NetworkPolicy is. `agy-acp` points agy and its child processes at the
  agy-broker instead. The broker sends every host other than agy's Google
  hosts on to this proxy (DIL-993).
- Base tools: git, gh, curl, jq, python3 (with venv), make, unzip, less, file,
  xz, ripgrep and fd. Anything more comes from the repository's own flake.
- Nix (single-user, static binary at `/usr/local/bin/nix`, flakes on): mount
  a volume at `/nix` owned by UID 20100 (the same initContainer can chown it).
  Agents run a repository's toolchain with `nix develop -c <cmd>`, pinned by
  its `flake.lock`. `/etc/nix/nix.conf` allows cache.nixos.org only, with
  signatures required, and ignores a flake's `nixConfig`. There is no build
  sandbox (it needs user namespaces, which RuntimeDefault seccomp refuses).
  No flake registries, no user nix.conf (`NIX_USER_CONF_FILES` is empty),
  builds in `/nix/var/nix/builds` rather than `/tmp`, and garbage collection
  when the volume's filesystem has under 10 GiB free. At every start, before
  sshd, the store is checked (see Limits); over `NIX_STORE_GC_MB` (default
  20000) it is emptied instead. Without a writable `/nix`, nix is unavailable
  and everything else works.
- Install hygiene: npm (and pnpm) skip dependency install scripts
  (`ignore-scripts`, in the global npmrc and the profile); a run opts in per
  command with `--ignore-scripts=false`, visibly. Use lockfile installs
  (`npm ci`, `pnpm install --frozen-lockfile`, `cargo --locked`,
  `uv sync --locked`) and no `curl | sh`.
- The base image is pinned by digest and the CLIs by version. Renovate bumps
  the base and Claude Code; pi is bumped by hand with Paperclip's adapter.

### Limits

Runs on one runner share a UID and a persistent home. One run can read
another's environment through `/proc` while both are live, and **between
restarts anything one run leaves in the home applies to every later run**:
Claude Code settings and extensions, git config, files and git hooks in
reused workspaces, and other agents' session transcripts. Shell startup
files are the exception: they are locked (see below).

On start the entrypoint removes Claude Code's user
settings, memory and extensions, its user-scope MCP servers, pi's user config
(`~/.pi`, `~/.agents`), git's user config and `~/.npmrc`, Nix's user
and nixpkgs config, registry, profiles and fetcher cache, Python's user
site-packages and pip/uv config, and rebuilds `~/.ssh`; sshd never runs
`~/.ssh/rc`. The agent user's login shell is dash, so sshd's `sh -c` reads
no startup file: with bash, `~/.bashrc` ran before every SSH command. The
dash shell protects only commands that source no profile, such as the
sandbox-ssh driver's housekeeping. Paperclip's ssh driver sources
`/etc/profile`, `~/.profile`, `~/.bash_profile` (or else `~/.bashrc`) and
`~/.zprofile` before each command. sandbox-ssh sources `/etc/profile` and
`~/.profile` before an agent's command. A startup file that one run writes
would thus steer every later run of every agent on the runner, before any
wrapper (`claude`, `pi`, `agy-acp`) starts: for example a fake `claude`
first on PATH, or `AGY_ACP_ALLOW_SUBAGENTS=1`. So the startup files are
locked, not reset (DIL-1205); see [Shell startup files](#shell-startup-files).
`/etc/profile` and `/etc/profile.d` are in the image and root-owned. Python
ignores user site-packages anyway (`PYTHONNOUSERSITE`).
Workspaces and session transcripts (`~/.claude/projects`, needed to resume)
are kept. The host private key is readable by runs too (same UID).

#### Shell startup files

The deployment must mount a read-only, root-owned file over each of these
paths in `/home/node` (`startup-files-check --list` prints them):

`.profile`, `.bash_profile`, `.bash_login`, `.bashrc`, `.bash_logout`,
`.zshenv`, `.zprofile`, `.zshrc`, `.zlogin`, `.zlogout`

`runner/startup-file` is the content to mount (a comment only). In
Kubernetes, put it in a ConfigMap and mount its key with `subPath` and
`readOnly: true` at each path. The entrypoint runs `startup-files-check`
before it resets the home, and does not start sshd unless each path is a regular
file (not a symlink), a mount point whose visible mount is read-only, and
not writable by the agent user.

Why mounts, and not root-owned files or a reset:

- A root-owned file in the home is not enough. The agent user owns
  `/home/node`, and the owner of a directory can rename or delete any file
  in it, and then write a new one. The sticky bit does not stop the owner of
  the directory either.
- The kernel refuses to unlink or rename a mount point (EBUSY), also for the
  owner of the directory, and refuses writes to a read-only mount. The agent
  user has no capabilities, so it cannot unmount. A mount in a new user
  namespace is not visible to other runs.
- A reset is not enough. The driver sources the files before the wrapper
  starts, so a reset in a wrapper comes too late for a fake `claude` on
  PATH. A reset when a run ends misses a background process that writes the
  file later, and every run that starts while the file is planted.
- Kubernetes creates the mount point files in the home volume. If a path is
  already a symlink there, the mount follows it and `~/.profile` stays a
  symlink that a run can replace. The check refuses a symlink, so the runner
  does not start. Remove the paths in the root initContainer, before the
  runner container starts, so a stale file or symlink cannot block a start.

`ENV` and `BASH_ENV` cannot be set by a run for a later run: sshd starts
each session with a clean environment and ignores `~/.ssh/environment`
(`PermitUserEnvironment no`), and dash reads `ENV` only when interactive.

For a local `docker run`, mount the file at each path, with a volume (not
a tmpfs) at `/home/node`:

```sh
img=ghcr.io/ryanjdillon/paperclip-agent-runner@sha256:...
for f in $(docker run --rm --entrypoint startup-files-check "$img" --list); do
  set -- "$@" -v "$PWD/runner/startup-file:/home/node/$f:ro"
done
docker run "$@" -v runner-home:/home/node ... "$img"
```

In single-user mode the agent user owns the Nix store: a run can make a store
path writable and change it, or edit the database. At every start, before
sshd, `nix-store-check` checks the whole store with only the image's config.
A path is kept only if its contents match its recorded hash and it is signed
by cache.nixos.org, or it is a sha256 fixed-output path (a source) whose
contents hash to its name. Nix itself trusts every content-addressed path
without checking its contents against its name, so text paths (`.drv` files)
are always deleted; evaluation writes them again. The database must have
exactly the schema of a fresh Nix database (recorded at image build, where a
self-test also pins the hash formats), so a planted trigger cannot
re-register a deleted path, and the store must end up as exactly the paths
that passed. Failing paths are deleted
with everything that refers to them; unsigned paths are local builds and are
rebuilt when needed. Everything on the volume but the store and its database
(GC roots, profiles, build logs) is removed, as are store entries the
database does not know. Any problem with the check (an unreadable database,
a symlink in place of a store directory, an error) wipes the store; only a
failed wipe stops the runner. The check has a time limit,
`NIX_STORE_CHECK_TIMEOUT` (default 300 s, at most 480 s, under the
Deployment's 600 s startup probe); a check that runs out has not completed,
so the store is wiped and the next start is fast instead of restarting in a
loop. About 3 minutes was measured for 17 GB, so 300 s covers about 28 GB;
the `NIX_STORE_GC_MB` default (20000) keeps the store under that, and a
larger store is wiped at each start. Before sshd the check deletes only
failing paths (`nix store delete`, inside the time limit). A wiped store,
stale trash, volume extras and unregistered store entries are renamed aside
and deleted in the background; the size check counts the store and its
database only, and the volume's `lost+found` is left alone. The whole store
is checked, not a part: a run can use any path in the store by name. One
start-time step has no limit: the entrypoint's `rm -rf` of the home's Nix
and Python config and caches (`~/.cache/nix` holds fetched flake inputs),
which runs before the check. Between
two starts runs share the store, so they are one trust domain until fresh
pods per run. Nix's own binary is in the image and cannot be changed.

Config that arrives with a workspace (a repository's `.pi/`, `.claude/` or
`AGENTS.md`) is part of that repository's trust, not reset here.

Run one runner per trust level, and allow port 2222 only from the Paperclip
server.

When the server's SSH client dies mid-run, the agent gets no hang-up signal
(there is no TTY). The run guard sees that its parent is gone, or that its
output is closed, and stops the run's processes; tini reaps them.

## ARC runner

`arc-runner/` is the stock Actions runner image
(`ghcr.io/actions/actions-runner`, by digest) with Nix added. The owner
chose this over an image built with Nix (2026-11-29). A job in a repo whose
toolchain exists only in its flake runs `nix develop` here.

- Nix is the static binary at `/usr/local/bin/nix`, the same build method as
  the agent runner, with flakes on. It is single-user: the runner user
  (1001) owns the store, with no daemon and no sudo.
- `/etc/nix/nix.conf` allows cache.nixos.org only, with signatures required,
  and ignores a flake's `nixConfig`. There is no build sandbox (it needs
  user namespaces, which RuntimeDefault seccomp refuses). Builds unpack in
  `/nix/var/nix/builds`, Nix never collects garbage on its own during a
  build, and there are no flake registries and no build logs.
- Mount the store volume at `/nix`, writable by 1001. Runner pods of one
  scale set can share the volume.
- The command, `arc-runner-start` (`start.sh`), holds a shared lock on
  `/nix/var/arc-runner.lock` while the runner runs, also while it waits for
  a job. It collects garbage only when it gets the lock exclusively, that is
  when no other runner is alive, and only when the store is larger than
  `ARC_NIX_STORE_MAX_GIB` (default 40). A job's GC roots do not outlive its
  pod, so this empties the store. Without a writable `/nix` it only starts
  the runner. Maintenance is best effort: a failure is logged, and the
  runner starts.
- A scale set must not override the command, and must keep `minRunners` at
  0 or 1: with more idle runners, garbage is never collected.
- A job must not run `nix store gc`. The collector cannot see the roots of a
  job in another pod, so it can delete paths that job uses. The image has
  no `nix-collect-garbage`.
- The jobs that share a store are one trust domain: a job can change a
  store path that a later job uses. Give each repo its own volume.

## Build

Only `main` publishes: pushes that touch an image directory, and
`workflow_dispatch` on `main`. Pull requests and other branches only build.
The run summary prints the digest. **Pin the digest**: the date and `latest`
tags move.
