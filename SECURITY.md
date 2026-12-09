# Security model

`cortico-world-self-evolution` is a Cortico/Coopanion **World** extension (World API 6) that
gives an agent file, command, coding-agent, sandbox-lane, and opt-in local-skill tools inside a host process.
This document describes the trust boundaries it enforces, what it does not enforce, and what
operators remain responsible for. It reflects version 2.6.2.

## Trust model

- **Trusted**: the Cortico/Coopanion host, the World's own code, host-managed out-of-band
  signals (`CORTICO_WSE_PROFILE`, external `profile.json`), and the Persona/Memory the host manages.
- **Untrusted**: workspace content (downloaded repositories, web pages, subagent output, job
  output, unapproved local skill files) and anything that can drive the model through prompt
  injection.
- **Same-account attacker**: another process on the machine that runs as the same OS user, or
  can write into the workspace root.
- **Operator**: the person granting or tightening permissions through the WebUI, `config.json`,
  out-of-band host profile settings, or `approved-skills.json`.

Coo ingests untrusted social text (group chats, comments, direct messages) in normal operation,
so this World is designed assuming prompt injection is the norm rather than trusted operator
instruction. A World runs in the host process, so `execute` is equivalent to giving the model
the full rights of the host OS account. Permission toggles are a capability boundary for the
agent, not an OS sandbox.

## Compile-time dual-profile policy kernel (`src/policy/`)

All boundary checks route through `src/policy/` (`createPolicy` / `policy.check(op, targetPath, ctx)`):

- **Compile-time ceiling (`MAX_PROFILE`)**: Public releases compile with `MAX_PROFILE = 'public'`.
  Effective profile is `min(MAX_PROFILE, requestedProfile)`. On a `public` build, no environment
  variable or configuration file can escalate to `unbound`.
- **Out-of-band profile signals only**: Requested profile is read exclusively from
  `CORTICO_WSE_PROFILE` (`public` or `unbound`) or an external read-only profile file
  (`CORTICO_WSE_PROFILE_FILE`, or `~/.config/cortico-wse/profile.json` / `%APPDATA%\cortico-wse\profile.json`)
  located outside any writable workspace `root`. Writable `config.json` inside a workspace can
  never escalate profile.
- **Public `execute` constraint**: In `public` profile, if `root` covers `botDir`, command
  execution (`execute` and `subagent`) is forced off regardless of `allowExecute` / `unconfinedExecute`.
- **`unbound` startup self-check**: When `MAX_PROFILE === 'unbound'` and `unbound` is requested,
  startup refuses (`WORKSPACE_UNBOUND_UNSAFE_ROOT`) if `config.json` or `packageDir` is writable
  (inside `root`, or anywhere under `danger-full-access`) without deployment/protected-path isolation.
- **Dual-package verification (`scripts/build-profiles.mjs`)**: Stages and verifies both `public`
  (`cortico-world-self-evolution`) and private `unbound` (`cortico-world-self-evolution-unbound`,
  `private: true`) distributions.

## Defaults

| Setting | Default | Effect |
| --- | --- | --- |
| `mode` | `workspace-write` | File tools and command `cwd` stay inside `root`. |
| `root` | `""` → `<dataDir>/workspace` | Created at startup; an explicit root must already exist. Without a `dataDir` the legacy `botDir` fallback applies. |
| `allowRead` / `allowWrite` | `true` | File tools are exposed. |
| `allowExecute` / `allowSubagent` | `false` | Command execution and coding agents stay off until manually enabled. |
| `unconfinedExecute` | `false` | `workspace-write` + execute requires an explicit acknowledgement. |
| `allowDeploymentAccess` | `false` | Deployment/Memory paths are read+write guarded (see below). |
| `sandboxEngine` | `"auto"` | Tiered OS sandbox engine preference (`auto` / `podman` / `docker` / `bwrap` / `wsl-bwrap` / `weak`). |
| `allowWeakSandbox` | `false` | Refuses Tier C (`weak-node-permission`) unless explicitly opted in; never claims strong isolation. |
| `laneTtlMs` | `3600000` | Retention TTL (ms) before automatic orphan/expired lane teardown. |
| `allowSkills` | `false` | Local skills seeding and prompt index stay disabled until enabled. |
| `requireSkillApproval` | `false` | When enabled (recommended for public deployments), only sha256-approved skills in `approved-skills.json` enter the prompt index. |
| `protectedPaths` | `[]` | Write-only guard for operator-chosen paths (cannot be bypassed via `TINA_ALLOW_PROTECTED_WRITES=1` in `public` profile). |
| `envDenylist` | wildcard defaults in `public` | Environment variable name patterns stripped from child/subagent environments (`*_API_KEY`, `*_SECRET`, `*_TOKEN`, `CORTICO_KEY_*`, etc.). |

### Deployment/Memory guard

While `allowDeploymentAccess` is `false`, file tools and the command `cwd` cannot read or write:

- `<botDir>/memory`, `<botDir>/workspace` (the host Persona Memory location),
- `<botDir>/.env`, `<botDir>/config.json`, `<botDir>/providers`,
- `dataDir`, `packageDir`.

Hits raise `WORKSPACE_DEPLOYMENT_PATH`. The current `root`, the built-in
`skills/workspace/SKILL.md` manual inside `packageDir`, and `<jobsDir>/worktrees` stay reachable
inside the guarded root that contains them; a deeper guarded root (for example `memory`) still
wins, so setting `root` or `packageDir` to `botDir` does not unlock Memory. `packageDir` is also
appended to `protectedPaths` (write-only) when it differs from both `botDir` and `root`. The guard
is computed when the World starts, so changing the switch requires a restart, and
`TINA_ALLOW_PROTECTED_WRITES` cannot lift it.

`allowDeploymentAccess: true` restores access. Only enable it when the agent is meant to manage
the deployment itself.

## Enforced boundaries

- **Root containment**: after `realpath` (including dangling symlink resolution), targets outside
  `root` are rejected with `WORKSPACE_PATH_OUTSIDE` unless `mode` is `danger-full-access`.
- **Check-then-open verification**: file reads, edits, and writes re-verify `lstat` (no trailing
  symlink swap), `dev`/`ino` parity against the opened file descriptor, parent directory `realpath`,
  and policy containment (`O_NOFOLLOW` on POSIX).
- **Multi-hardlink rejection (`WORKSPACE_HARDLINK_DENIED`)**: in restricted mode (`!unrestricted` /
  `workspace-write`), sandbox lanes (`src/sandbox/lane-runner.mjs`), and the host Apply Gate
  (`src/sandbox/apply-gate.mjs`), regular files are checked via the opened descriptor's `fstat.nlink`
  and rejected with `WORKSPACE_HARDLINK_DENIED` whenever `nlink > 1`, preventing hardlink aliasing to
  files outside the allowed root or protected targets. Directories (which naturally have `nlink >= 2`
  on POSIX) and `danger-full-access` (`unrestricted`) mode are not blocked.
- **Protected paths**: `workspace_write`/`workspace_edit` cannot write into `protectedPaths`
  (`WORKSPACE_PROTECTED_PATH`). This is write-only; reads remain allowed.
- **Live execute gate**: re-read from live config and policy on every call. Tightening `mode`,
  `unconfinedExecute`, or `root` after start takes effect immediately; unparseable config fails closed.
- **Job limits**: at most 8 command/subagent jobs run at once (`WORKSPACE_JOB_LIMIT`), and
  `workspace_edit` refuses files over 8 MiB (`WORKSPACE_FILE_TOO_LARGE`).
- **win32 names**: on Windows, alternate data streams, drive-relative names, device namespaces
  (including `\\?\`, `\\.\`, `//./`, `//?/`), trailing dots or spaces, and reserved device names
  (including space-before-extension variants such as `CON .txt`) are rejected (`WORKSPACE_PATH_OUTSIDE`).
- **Job records & redaction**: `src/runtime/redact.mjs` redacts bearer/`sk-`/GitHub (`ghp_`/`github_pat_`)/AWS
  (`AKIA`/`ASIA`)/Google (`AIza`)/Slack (`xox*`)/JWT/PEM/`key=value` patterns plus host `.env` secret
  values (length >= 8, stripping unquoted inline `#` comments) in command previews, event
  notifications, and persisted `result.output` / `outputTail`. `JobStore` validates restored records
  (`id`/filename, `startedAt`, state enum), sanitizes `preview`/`command`/`outputTail`/`result.output`,
  drops malformed `noticeAttempts`, and skips bad records via `onError`.
- **Local skills approval (`requireSkillApproval`)**: when enabled, both `SKILL.md` and any
  declared `entry` script bytes are hashed with SHA-256 and checked against `approved-skills.json`
  (stored in `jobsDir` outside writable `root` when available, and protected against tool writes).
  Unapproved (`pending_review`) or modified (`tampered`) skills never enter `workspace.skills`.

## Sandbox lanes & human-only Apply Gate (`src/sandbox/`)

`workspace_subagent` with `sandbox: true` keeps the LLM loop in the host and executes only a
credential-free worker (`src/sandbox/lane-runner.mjs`) inside the selected isolation tier:

- **Tier A (`podman` / `docker`)**: Rootless Podman preferred; launches with `--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --memory 1g --tmpfs /tmp:rw,noexec,nosuid,size=128m`. Never mounts `docker.sock`. When `docker` group membership is detected on non-rootless Docker, `dockerGroupEquivalentToRoot: true` is surfaced honestly.
- **Tier B-Linux (`bwrap`) / Tier B-Win (`wsl-bwrap`)**: Verified via a real `--unshare-all --die-with-parent --clearenv` smoke probe. On Linux hosts with AppArmor userns restrictions, `CORTICO_WSE_BWRAP_PATH` may point out-of-band to an approved absolute `bwrap` binary (invalid overrides fail closed without falling back to `PATH`); otherwise `bwrap` reports `available: false` with actionable remediation rather than silent false availability. Both `bwrap` and `wsl-bwrap` apply built-in process `rlimit` ceilings (`RLIMIT_CORE=0`, `RLIMIT_CPU`, `RLIMIT_FSIZE`, `RLIMIT_NOFILE`, `RLIMIT_NPROC`) via `prlimit` (or a zero-dependency POSIX `/bin/sh` `ulimit` fallback when `prlimit` is absent) even on hosts without `systemd-run` cgroups (`RLIMIT_AS` is intentionally omitted so Node.js 24 V8 virtual address space reservations do not crash on startup). Native Windows AppContainer isolation remains deferred to a future release (Windows hosts currently use `wsl-bwrap` or Podman/Docker).
- **Tier C (`weak-node-permission`)**: Honest weak fallback (`isolation: 'weak'`, `isTrueSandbox: false`). Runs `node --permission --allow-fs-read=<laneDir> --allow-fs-write=<laneDir>` without `child_process` and with a minimal environment whitelist. Refused by default (`WORKSPACE_SANDBOX_UNAVAILABLE`) unless `allowWeakSandbox` / `allowWeakFallback` is explicitly enabled.
- **Tracked snapshots instead of `git worktree`**: `createTrackedSnapshot()` exports tracked files (excluding `.git/`, `node_modules/`, `.env*`, and outside symlinks) into `<dataDir>/lanes/<laneId>/work/` and runs a standalone `git init` with `core.hooksPath=/dev/null` and `core.fsmonitor=false`. `<dataDir>/lanes/` remains inside guarded `dataDir`, blocking direct LLM tampering via `workspace_read`/`workspace_write`.
- **Evidence trust separation & `bundleHash`-bound Apply Gate**: `evidence.json` separates `hostVerified` (`trusted: true`) from `sandboxReported` (`trusted: false`). Patch application (`apply`) is never exposed as an LLM tool; only the human CLI (`cortico-wse lane apply <id> --approve-hash <hash> --target <dir>`) and exported host API can apply bundles, after recomputing `bundleHash` (TOCTOU protection) and rejecting `..`, `.git/`, `.gitmodules`, symlinks (`120000`), mode changes (`100755`), multi-hardlink targets (`WORKSPACE_HARDLINK_DENIED`), `guardedPaths`, and unconfirmed `protectedPaths`.
- **Zero-dependency MCP stdio server (`cortico-wse mcp`)**: Exposes tools over JSON-RPC 2.0 stdio with `public` profile ceiling enforced, `.env` path guardrails, disabled `workspace_run` by default (only enabled with `--execute`), `--sandbox-only` enforcement on `workspace_subagent`, `--max-wait-ms` wait clamping, and no `lane apply` tool exposed.

## Validation before promotion

This World provides the execution, isolation, and skill-storage **foundation** for self-evolution;
it is not a closed self-improving loop. Unvalidated skills are unverified prose that risk freezing
a one-off mistake or prompt-injected workaround into cross-session, cross-bot "experience".

- **Minimum promotion bar**: a draft skill under `_draft/<name>/` must pass deterministic
  `--check` and `--selftest` verification and prove useful in at least a second independent real
  reuse before promotion.
- **Stronger evaluation**: whenever practical, pair promotion with blind with/without-skill A/B
  evaluation (ZooEval-style) or an external task verifier (VERSE-style) to confirm net gain and
  catch regressions.
- **Human promotion gate**: keep `requireSkillApproval: true` on shared or public deployments so
  human review and approval (similar in spirit to MaiBot's expression review and human recovery)
  gate what enters `approved-skills.json` and `workspace.skills`. Both `SKILL.md` and any
  declared `entry` script are SHA-256 pinned at approval time.

References:
- Voyager (Wang et al., TMLR 2024)
- Reflexion
- STOP
- ADAS
- ZooEval
- VERSE
- letta-code
- MaiBot
- *A Survey of Self-Evolving Agents* (arXiv:2507.21046)

## Residual risks (accepted or platform-inherent)

1. **`execute` without `sandbox: true` means full account rights.** Once host command execution is on, read/write toggles,
   `protectedPaths` and the deployment guard do not constrain unsandboxed `workspace_run` or `sandbox: false` subagent processes.
   Use `workspace_subagent { sandbox: true }` with Tier A/B for OS-isolated execution.
2. **Environment inheritance.** Child processes and subagents inherit the host environment,
   including API keys, unless `envDenylist` is configured.
3. **Coding agents have no OS sandbox.** The CLI runs with host-account rights. A Git worktree
   isolates files only, not execution or network access.
4. **Path-resolution & kernel/mount boundaries.** Restricted mode, sandbox lanes, and the Apply Gate
   reject multi-hardlink regular files via opened-handle `fstat.nlink > 1` (`WORKSPACE_HARDLINK_DENIED`).
   However, hard links created or mutated outside file-tool calls (such as unsandboxed `workspace_run` or
   `danger-full-access`), bind mounts, kernel/mount-layer aliasing, NTFS alternate data streams, TOCTOU
   windows outside atomic file descriptor operations, and case-sensitive directory semantics on Windows
   remain inherent platform boundaries.
5. **Orphan processes and pinned worktrees.** After a crash or forced kill, background
   processes may survive as orphans, and unfinished worktrees can stay pinned. Clean up
   manually if needed.
6. **Job output on disk.** Previews and persisted command outputs/tails are redacted for known
   secret patterns and `.env` values before persistence (files `0o600`, 48 records / 7 days);
   dynamic runtime secrets that do not match `.env` values or token patterns remain a residual risk.
7. **Windows-only surfaces.** Job Objects, `csc` supervisor compilation, batch escaping and ADS
   handling were reviewed statically and tested with unit fixtures on Linux; Windows real-machine
   regression should be run separately on Windows hosts.
8. **systemd scope is best effort.** When a scope cannot start, the command may run without
   memory isolation; the receipt then says `enforcement: 'none'` with a diagnostic. An explicit
   `isolateScope: true` never silently reruns.
9. **Shared-directory handoffs.** With `isolateWorktree: false`, subagent changes share the
   caller's directory and the handoff summary may include unrelated edits.
10. **`danger-full-access` consent.** The WebUI exposes a single dropdown; whether the host
    adds a second confirmation depends on the host version.
11. **Rename races.** A lost update between version validation and rename is possible on
    filesystems with coarse timestamps.

## Operator responsibilities

- Keep `allowExecute` and `allowSubagent` off unless the deployment needs them.
- Enable `requireSkillApproval: true` on public or multi-user deployments if `allowSkills` is on.
- Configure `envDenylist` for secrets in the environment.
- Keep `jobsDir` on a local disk (SQLite locking is unreliable on NFS/SMB).
- Leave `allowDeploymentAccess` off unless the agent must manage the deployment.
- Treat the `unsafe` package tag as an honest declaration: enabling execution is equivalent
  to handing over the OS account.

## Reporting

When reporting a vulnerability, include the World version, host platform, configuration
(redact secrets), and a minimal reproduction. Do not include live credentials in reports.
