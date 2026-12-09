# Changelog

All notable changes to `cortico-world-self-evolution` are documented in this file.

## [2.6.1] - 2026-12-09

### Security
- **`allowSkills` real-core hardening (`src/runtime/paths.mjs`, `src/config.mjs`, `src/runtime/skills.mjs`, `src/world.mjs`)**: `realpathNearestSync()` now fails closed (rethrows) on non-`ENOENT`/`ENOTDIR` errors like `EACCES`/`EPERM`/`ELOOP` instead of returning the raw path; `skillsDir` in restricted mode is additionally validated against `guardedPaths`/`guardedExemptPaths`; `ensureSkillsWorkspace()` verifies every seeded child path stays inside the real skills root (blocking a pre-seeded `_template` symlink write-through) and only runs `git init` when `allowExecute` is enabled, using a clean env with all `GIT_*` variables stripped and checking the exit code; `SKILL.md`/`skill-usage.json` reads and directory scans are capped (`skillFileBytesMax`/`skillUsageBytesMax` = 256 KiB, `skillsScanMax` = 1000) with `skill-usage.json` keys validated as single-segment safe names; `formatSkillsPrompt()` sanitizes injected `dirName`/`requires`/`skillsDir`/`guidePath` control characters, newlines and backticks and prepends a data-boundary note; and the not-yet-started `envPromptVars()` path memoizes the skills index per `(skillsDir, skillsIndexMax, requireSkillApproval)`.

## [2.6.0] - 2026-12-09

### Added
- **Zero-dependency MCP stdio server (`cortico-wse mcp`, `src/mcp/`)**: Exposes `cortico-world-self-evolution` over standard JSON-RPC 2.0 stdio (NDJSON and `Content-Length` framing) with 0 third-party dependencies. Supports safe `workspace-write` / `read-only` startup, `--subagent --sandbox-only`, `--max-wait-ms` (default `25000`ms) with structured async polling hints for AstrBot `read_timeout_seconds` compatibility, `notifications/cancelled`, optional `notifications/progress`, and never exposes `lane apply`.
- **Out-of-band `CORTICO_WSE_BWRAP_PATH` override (`src/sandbox/engines.mjs`)**: Allows Linux hosts with AppArmor userns restrictions to point `bwrap` at an approved absolute executable without modifying code; invalid overrides fail closed without silently falling back to `PATH`.

### Changed
- **Public display name aligned to `超级智能体？` / `Super Agent?` (`package.json`, `src/world.mjs`, `src/web-ui.mjs`, `ENV_PROMPT.md`, `describe.json`, `README.md`, `SHOWCASE-DRAFT.md`)**: Updated the human-facing Chinese and English World display names and documentation while keeping the npm package name (`cortico-world-self-evolution`), CLI binary (`cortico-wse`), and World id (`workspace`) 100% backward-compatible with v2.5.0 deployments.

### Security
- **Multi-hardlink rejection (`WORKSPACE_HARDLINK_DENIED`, `src/runtime/files.mjs`, `src/sandbox/lane-runner.mjs`, `src/sandbox/apply-gate.mjs`)**: Rejects regular files with `nlink > 1` on `workspace_read`, `workspace_write`, and `workspace_edit` in `workspace-write` mode, inside sandbox `lane-runner.mjs`, and across both `git-apply` and pure-JS paths in `ApplyGate` (including `rename`/`copy` transfers and existing hardlink targets).
- **Built-in `rlimit` enforcement for `bwrap` / `wsl-bwrap` (`src/sandbox/engines.mjs`, `src/sandbox/lanes.mjs`, `src/sandbox/bundle.mjs`)**: Automatically wraps `bwrap` and `wsl-bwrap` sandbox lanes with `prlimit` (or POSIX `sh -c 'ulimit ...'` fallback) to cap file size (`EFBIG`), processes, and open files, validates `prlimitPath`/`nodePath` mount safety, and records `rlimitApplied`, `rlimitMethod`, and `rlimits` in lane status and `evidence.json`.
- **ApplyGate & bundle diff hardening (`src/sandbox/bundle.mjs`, `src/sandbox/apply-gate.mjs`)**: Emits `--no-renames` in `generateLaneBundle()`, tracks hunk line boundaries in `inspectPatchSafety()` so deleted `-- ` / added `++ ` lines inside hunks are not misread as path headers, handles `rename`/`copy` patches safely in pure-JS `applyUnifiedDiffSafe()`, and checks POSIX literal-backslash segments in `assertNoSymlinkChain()`.

## [2.5.0] - 2026-12-09

### Added
- **Tiered sandbox engine probing & command builder (`src/sandbox/engines.mjs`)**: Zero-dependency `detectSandboxEngines()` and `buildSandboxSpawnSpec()` across Tier A (rootless Podman preferred, then Docker with `--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 --memory 1g --tmpfs /tmp:rw,noexec,nosuid,size=128m`, never mounting `docker.sock`, flagging `dockerGroupEquivalentToRoot`), Tier B-Linux (`bwrap` with real smoke probe and Ubuntu AppArmor `apparmor_restrict_unprivileged_userns` diagnostics + optional `systemd-run --user --scope`), Tier B-Win (`wsl.exe --exec bwrap`, documenting native AppContainer as v2.6), and Tier C (`weak-node-permission` running `node --permission` without `child_process`, honestly labeled `isolation: 'weak'`, `isTrueSandbox: false`, refused by default unless `allowWeakSandbox` / `allowWeakFallback` is opted in).
- **Zero-credential sandbox `lane-runner.mjs` (`src/sandbox/lane-runner.mjs`)**: Standalone ~315-line ESM worker speaking NDJSON over stdio (`ping`, `read`, `list`, `write`, `edit`, `run`, `shutdown`), enforcing `LANE_ROOT` containment (`realpath` + `O_NOFOLLOW` + `.git/` exclusion), scrubbing and self-checking `process.env` against host API key leaks, and running child commands with a minimal whitelist environment.
- **Tracked snapshot & lane lifecycle manager (`src/sandbox/snapshot.mjs`, `src/sandbox/lanes.mjs`)**: Abandons `git worktree` (blocking `.git/hooks` and `core.fsmonitor` host pivoting) in favor of tracked file snapshots (`git ls-files -z` or filtered directory copy excluding `.git`, `node_modules`, `.env*`, and escaping symlinks) with standalone `git init` (`core.hooksPath=/dev/null`). Adds `LaneManager` under `<dataDir>/lanes/<laneId>/` and startup `cleanupOrphanLanes()` for TTL expiry, dead-PID orphans, container cleanup, and audit logging.
- **Bundle integrity, evidence trust separation & human-only Apply Gate (`src/sandbox/bundle.mjs`, `src/sandbox/apply-gate.mjs`, `bin/cortico-wse.mjs`)**: Generates `patch.diff`, `artifacts/`, `evidence.json` (`hostVerified.trusted = true` vs `sandboxReported.trusted = false`), and deterministic SHA-256 `bundleHash` in `manifest.json`. `verifyAndApplyBundle()` prevents TOCTOU via full hash recomputation, scans diff headers to reject traversal, `.git`/`.gitmodules`, symlinks (`120000`), and mode changes (`100755` unless `allowModeChange`), enforces `guardedPaths` and `protectedPaths` confirmation, and applies safely to both Git and plain directories. Adds human CLI `cortico-wse` (`lane list/inspect/apply/discard`, `sandbox probe`).

### Changed
- **LLM surface kept at 0 new tools (`src/tool-specs.mjs`, `src/runtime/subagents.mjs`, `src/runtime/index.mjs`)**: Extended `workspace_subagent` (`sandbox`, `sandboxNetwork: 'none'`, `tests`) and `workspace_job` (`laneId`, `status` / `discard`) while keeping strictly 5/6 tool names, `cortico.api = 6`, and never exposing `apply` to LLM tools.
- **Config, WebUI & package metadata (`src/config.mjs`, `src/web-ui.mjs`, `package.json`)**: Added `sandboxEngine`, `allowWeakSandbox`, and `laneTtlMs` to `defaults()` and the bilingual `world:workspace:sandbox` WebUI group; registered `"bin": { "cortico-wse": "./bin/cortico-wse.mjs" }`.

### Security
- **Red-team hardening for sandbox lanes (`src/sandbox/`)**: Isolated `generateLaneBundle()` onto a host-owned read-only `baseline.git` and temporary clean `GIT_DIR` (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `diff.external=false`, `--no-ext-diff --no-textconv`) to eliminate sandbox `.git/config` `filter.clean` host RCE; tightened `engines.mjs` mount/image/tmpfs/memory/pids/Node-flag validation; expanded `lane-runner.mjs` credential rejection (`github_pat_`, `xox[baprs]-`, `ASIA`, `AWS_*`) and segment-wise `lstat` symlink blocking; hardened `apply-gate.mjs` diff header parsing (quoted paths with tab-separated timestamps, multi-space `diff --git` splitting, `120000` symlink index detection), parent-directory symlink checks in `snapshot.mjs`/`bundle.mjs`, and concurrent `creatingLanes` orphan-cleanup protection.
- **Skills, policy, redaction & path hardening**: `requireSkillApproval` now SHA-256 pins both `SKILL.md` and declared `entry` scripts; `unbound` startup self-check covers `danger-full-access`; `redact.mjs` / `command-jobs.mjs` / `job-store.mjs` strip unquoted inline `#` comments in `.env` and redact persisted `result.output` / `outputTail`; `paths.mjs` rejects Win32 extended device prefixes (`\\?\`, `//./`, `//?/`) and space-before-extension reserved names (`CON .txt`); narrowed `packageDir` read exemption strictly to built-in `skills/workspace/SKILL.md`; expanded `SECURITY.md` with untrusted social-text threat model and `Validation before promotion` guidance.

## [2.4.0] - 2026-12-08

### Security
- **Unified policy kernel & compile-time dual-profile ceiling (`src/policy/profile.mjs`, `src/policy/index.mjs`)**: Centralized `read` / `write` / `edit` / `list` / `execute` / `subagent` / `skill_promote` checks and reserved the `lane` extension point for v2.5.0 sandboxes. Enforces `effectiveProfile = min(MAX_PROFILE, requestedProfile)` from out-of-band host signals only (`CORTICO_WSE_PROFILE` or external `CORTICO_WSE_PROFILE_FILE` / `~/.config/cortico-wse/profile.json` outside any writable `root`). Public builds ship with `MAX_PROFILE = 'public'` (forcing `execute` off when `root` covers `botDir`), while `unbound` builds enforce a startup self-check (`WORKSPACE_UNBOUND_UNSAFE_ROOT`) if `config.json` or `packageDir` falls inside a writable `root` without guardrails.
- **Dual-package staging & verification (`scripts/build-profiles.mjs`)**: Added isolated build and `--verify` testing for both `public` (`cortico-world-self-evolution`) and private `unbound` (`cortico-world-self-evolution-unbound`, `private: true`) packages.
- **Default root convergence to `<dataDir>/workspace` (Breaking)**: `settings()` now defaults empty `root` to `<dataDir>/workspace` (`botDir` fallback only when `dataDir` is absent) and returns `rootIsDefault`; `openWorkspace` creates the implicit default root on startup while continuing to reject missing explicit roots. Deployments needing the legacy root must configure `root` explicitly.
- **Deployment/Memory guard (`allowDeploymentAccess`, default `false`)**: Blocks both reads and writes under `<botDir>/memory`, `<botDir>/workspace`, `<botDir>/.env`, `<botDir>/config.json`, `<botDir>/providers`, `dataDir`, and `packageDir` (`WORKSPACE_DEPLOYMENT_PATH`) while keeping `root`, `packageDir` (write-protected when separate), and `<jobsDir>/worktrees` reachable inside containing guarded roots. `TINA_ALLOW_PROTECTED_WRITES` cannot lift this guard. Hardened `src/runtime/files.mjs` and `src/runtime/paths.mjs` with `O_NOFOLLOW`, post-open `lstat`/`realpath`/`dev:ino` re-verification, and dangling symlink containment checks.
- **Live execute gate re-check**: `workspace_run` / `workspace_job` / `workspace_subagent` re-evaluate `settings(ctx)` and `policy` on every call so tightening `mode`, `unconfinedExecute`, or `root` takes effect immediately and invalid configs fail closed.
- **Secret redaction & job store validation (`src/runtime/redact.mjs`)**: Redacts Bearer/`sk-`/GitHub/AWS/Google (`AIza`)/Slack/JWT/PEM/`key=value` patterns plus host `.env` secret values (length >= 8) in previews and `workspace.job`/`workspace.subagent` events; `JobStore` strictly validates restored state, timestamps, and `noticeAttempts`, sanitizes `preview`/`command`, and skips malformed records via `onError`.
- **`allowSkills` prompt-injection hardening (`requireSkillApproval`)**: Added opt-in `requireSkillApproval` (default `false` for backward compatibility; recommended for public deployments in WebUI) backed by `approved-skills.json` SHA-256 verification. Unapproved (`pending_review`) and modified (`tampered`) skills are excluded from `workspace.skills`.
- **Limits, path validation, process termination, and packaging**: Enforced `LIMITS.editFileBytesMax` (8 MiB, `WORKSPACE_FILE_TOO_LARGE`) before reading files in `workspace_edit`; capped concurrent running jobs at `LIMITS.maxRunningJobs` (8, `WORKSPACE_JOB_LIMIT`); added pure `windowsPathProblem()` rejection of NTFS ADS, drive-relative segments, device namespaces, trailing dots/spaces, and reserved device names on `win32`; fixed POSIX `ESRCH` / Windows `taskkill` termination confirmation races; reported honest `enforcement: 'none'` + diagnostic on `systemd` scope fallback; exposed `limit` in `workspace_read` schema, rejected `version` on directory reads (`TypeError`), and advertised `skillPath` when readable; added `scripts/describe.mjs --check` (`prepack`) and `SECURITY.md`.

## [2.3.0] - 2026-12-08

### Added
- **Opt-in local skills lifecycle (`allowSkills`) with zero new tools**: Added independent `allowSkills` (default `false`), `skillsDir` (default `<root>/skills`, validated via nearest-ancestor `realpath` containment inside `root` in `workspace-write` mode), and `skillsIndexMax` (`1..32`, default `12`) configuration behind a `read + write` gate (pure prompt skills work without `allowExecute`). Keeps `describe.tools` unchanged at 6 tools and performs zero disk writes or prompt injection when disabled.
- **Non-overwriting workspace seeding & Git versioning (`src/runtime/skills.mjs`, `src/runtime/skill-templates.mjs`)**: On first `start()` when enabled, creates `_draft/`, `_template/{SKILL.md,run.mjs,fixtures/sample.json}`, `SKILLS-GUIDE.md`, and `.gitignore` using exclusive `wx` writes (never overwriting user files) and runs best-effort `git init` for one-command `git revert` rollback; seeding failures log a warning without blocking World startup.
- **Mtime-cached, platform-filtered 1 KB skill index & usage tracking**: Parses skill YAML frontmatter with zero third-party dependencies, filters by `process.platform`, annotates executable skills with `[需执行权限]` when `execute` is off, ignores `_draft`/`_template`, tracks real `workspace_run` invocations (handling `command+args`, `script`, and tight-pipe commands with bounded token scanning and deleted-skill key pruning) in `skill-usage.json`, ranks by frequency/recency, evicts executable skills unused for >30 days when execute is enabled (pure prompt skills never expire), and caps the injected index list at `skillsIndexMax` items and `1024` UTF-8 bytes.
- **WebUI skills group, badge, and practical README showcase**: Added the bilingual `world:workspace:skills` configuration group, `沉淀技能 / Skills` status badge, `workspace.skills` prompt variable, full `test/skills.test.mjs` regression suite, and an end-to-end README methodology & sanitized example walkthrough.

## [2.2.0] - 2026-12-06

### Added
- **Default hard timeout for `workspace_run` (`defaultTimeoutMs`)**: Added `LIMITS.timeoutMs.defaultCommand` (`1_800_000` ms / 30 min) and config option `defaultTimeoutMs` (allows `0` to disable, otherwise `100..2147483647`). Calls to `workspace_run` that omit `timeoutMs` now inherit this default deadline and terminate the process tree with a `timed-out` event instead of hanging indefinitely.
- **Non-intrusive silent-output stall watchdog (`idleAlertMs`)**: Added `LIMITS.idleAlertMs` (default `600_000` ms / 10 min; `0` disables) for background `workspace_run` jobs and `workspace_subagent` tasks. When a backgrounded task emits no new output for `idleAlertMs`, it sends a single neutral still-running check-in event (`state: 'running'`, `stalled: true`, `idleMs`) via an isolated `senderKey` (`:stalled:<n>`) without killing the process or colliding with completion delivery, re-arming only if new output arrives later; `read` receipts also expose `idleMs` and `stalled` while running.

### Breaking
- **Safe-by-default workspace startup (`workspace-write`, execute/subagent off)**: `defaults()` now starts with `mode: 'workspace-write'`, `allowRead: true`, `allowWrite: true`, `allowExecute: false`, `unconfinedExecute: false`, and `allowSubagent: false` while retaining `permissions: ['read', 'write', 'execute']` as the capability ceiling. Out-of-the-box deployments pass `preflight()` and `start()` immediately with file tools (`workspace_read`, `workspace_write`, `workspace_edit`) strictly confined inside `root` (`botDir`).
- **Manual opt-in for full host workspace, shell execution, and coding agents**: To unlock host-wide paths and shell commands, operators manually switch `mode` to `danger-full-access` and enable `allowExecute: true` in the WebUI/config (or enable `allowExecute: true` alongside explicit `unconfinedExecute: true` in `workspace-write`), and optionally enable `allowSubagent: true` to expose `workspace_subagent` with Git worktree isolation and completion handoffs.

### Changed
- **Default tool catalog & fallback parity**: Updated `getWorkspaceSpecs()` default `unrestricted` to `false` (and `describe.tools` explicitly) so `describe.json` matches default `workspace-write` descriptions for file tools while still declaring all 6 reachable tools; updated `currentState()` error fallback to default to `workspace-write` unless `ctx.cfg.mode === 'danger-full-access'`.
- **WebUI guidance, docs, and manifest**: Updated bilingual WebUI descriptions (`mode`, `allowExecute`, `allowSubagent`), `README.md`, `ENV_PROMPT.md`, and `package.json` metadata to reflect safe self-workspace startup and manual opt-in controls. Pure local zero-dependency World extension with zero external authentication dependencies.

## [2.1.0] - 2026-12-05

### Added
- **Opt-in asynchronous coding agents (`workspace_subagent` & `workspace.subagent`)**: Added `workspace_subagent` (`detect / spawn / list / read / cancel / cleanup`) behind dual `allowSubagent` and `execute` gates. Operators can enable adapters (`codex`, `claude`, `opencode`, `gemini`, `custom`), set concurrency (`1–16`) and timeouts, or configure a custom command JSON array in the bilingual WebUI.
- **Git worktree isolation & completion handoffs**: Git repositories with a `HEAD` commit default to isolated worktrees under `<jobsDir>/worktrees/<id>` on `workspace/subagent-<id>`, capturing changed/untracked files, `diffShortstat`, branch/commit pointers, and bounded output tails for review before safe cleanup.
- **Cross-platform process-tree supervision**: Windows agent tasks run under a per-task Job Object (`WindowsAgent.cs` compiled via `csc.exe`) to reap descendants on exit or cancellation; Linux reaps agent process groups and coordinates optional `systemd` user scopes.

### Changed
- **OpenCode runner detection & single-source subagent tails**: Added short-timeout probing to select OpenCode `--standalone` vs 1.x `run`, and eliminated duplicate 16 KiB output buffers/persistence on agent receipts while preserving exact `outputBytes`, `outputTail`, and `result.truncated`.
- **Unified configuration limits & decoupled job persistence**: Consolidated parameter and schema bounds into a single `LIMITS` table (including `workspace_run.timeoutMs` maximum) and generalized job retention/pinning with immutable receipt updates.
- **Streamlined `ENV_PROMPT.md` and `SKILL.md`**: Folded coding agent status into the header line of `ENV_PROMPT.md` and updated `skills/workspace/SKILL.md` with subagent workflows and error codes within 80 lines.

### Fixed
- **Windows path, environment, and supervisor hardening**: Unified `SystemRoot` fallbacks, deduplicated Windows environment keys case-insensitively, normalized Git/worktree paths with `realpath`/`canonical` for 8.3 short-path compatibility, guarded `WindowsAgent.cs` command-line prefix slicing and handle cleanup, fixed cached supervisor `exe` recovery, and eliminated false agent `WORKSPACE_TERMINATION_UNVERIFIED` races on exit.
- **Worktree lifecycle recovery & probe resilience**: Rolled back incomplete `prepare` worktrees and allowed safe cleanup of unregistered partial directories without leaking `WORKTREE_OWNERSHIP` deadlocks; added clear `WORKSPACE_CWD_NOT_FOUND` and `WORKSPACE_SUBAGENT_CWD_NOT_IN_HEAD` diagnostics; prevented `findExecutable` crashes on `ELOOP`/`ENAMETOOLONG`/`EINVAL`; and ensured non-worktree agent notices remain bounded by `JobStore.prune`.
- **Linux scope signal & file paging edge cases**: Prevented `exit` cleanup from clobbering active `killTree` termination or racing `systemctl reset-failed`, suppressed `/proc/self/oom_score_adj` permission errors in containers, rejected malformed trailing UTF-8 sequences cleanly, preserved embedded BOM characters, and prevented immediate delivery delays for newly completed jobs behind retrying notices.

## [2.0.2] - 2026-12-04

### Added
- **Cortina-aligned declarative WebUI (`webUi().config` & `webUi().lamps`)**: Added two JSON Schema configuration groups (`world:workspace` and `world:workspace:runtime`) with native directory pickers (`x-path`), warning indicators (`x-warning`), scaled wait seconds (`x-scale: 1000`), and toggle switches (`allowRead`, `allowWrite`, `allowExecute`, `unconfinedExecute`, `loginShell`) so operators can configure `mode`, permissions, `root`, and `jobsDir` directly in WebUI without hand-editing `config.json` or adding a frontend bundle.
- **Live status lamps & extension icon**: Added 4-state `webUi().lamps` (`online` / `loading` / `error` / `offline`), `promptDocs[].vars` metadata for the WebUI template editor, bilingual `summary` descriptions on all 5 tools in `describe.json`, `assets/icon.svg`, `author` metadata, and `CHANGELOG.md` in published `files`.

### Fixed
- **Self-description parity (`check:extension` & Market index)**: Updated `scripts/describe.mjs` to export `prompts` (`ENV_PROMPT.md`) into `describe.json`, and aligned default `tools()` descriptions with `describe.tools` (0 `checkDescribe` warnings / failures).
- **Dynamic pre-activation config & resilient `create()`**: `create(ctx)` now reads `ctx.cfg` dynamically before activation and keeps the WebUI configuration page accessible instead of dropping the World into `missing` when an incomplete draft (such as `workspace-write` before setting `unconfinedExecute` or disabling `allowExecute`) is saved; `preflight()` and `start()` continue enforcing all safety checks strictly.
- **Accurate `ENV_PROMPT.md` tool & `SKILL.md` projection**: `envPromptVars()` now lists only currently enabled tools, omits the section (`null`) when no tools are enabled, and suppresses external `SKILL.md` path hints in `workspace-write` mode when `SKILL.md` lies outside `root`.

## [2.0.1] - 2026-12-04

### Fixed
- Added `ENV_PROMPT.md`, `envPromptVars()`, and `webUi().promptDocs` (`role: "envPrompt"`) so mounted bots immediately see the `workspace_*` toolset in their `ENVIRONMENT` system prefix upon activation.

## [2.0.0] - 2026-12-04

### Breaking
- **Pure zero-dependency runtime**: Removed all `@deepseek-ai/*`, `koffi`, and `zod` dependencies and `npm-shrinkwrap.json`; runtime now relies exclusively on Node.js `>= 24` built-in modules.
- **Tool surface converged from 7 to 5**:
  - Renamed and upgraded `workspace_create` to `workspace_write` (creates file and parent directories when `version` is omitted; atomically replaces file when `version` is provided).
  - Removed `workspace_search` and `workspace_download` (legacy `search`, `download`, and `permissions: ["network"]` config keys remain accepted with a startup warning).
  - Simplified `workspace_edit` schema to accept `edits[]` without top-level `oneOf`/`not`/`anyOf` combinators for cross-provider strict function-calling compatibility (handler retains backward compatibility with top-level `oldString`/`newString`).
  - Removed `sinceOutputBytes` from `workspace_job` schema (`read` on a running job now returns live `outputTail` and `outputBytes`).
- **Honest security boundaries**:
  - `workspace-write` mode now requires explicit `unconfinedExecute: true` when `"execute"` is included in `permissions`, preventing silent sandbox regression on `workspace_run`.
  - `permissions` filtering now applies in both `danger-full-access` and `workspace-write` modes.

### Fixed
- **Head + tail ring output capture**: Replaced the 64 KiB head-only buffer and double-truncation pipeline with a single stream-time head (4 KB) + tail (12 KB) ring buffer reporting exact omitted byte counts, preserving build/test failure tails.
- **Atomic replace preserves file permissions & fsyncs**: `atomicReplace` now preserves POSIX mode bits (such as `+x` and `0600`) and flushes to disk before rename.
- **Windows transient lock retry**: Added exponential-backoff retry for `EPERM` / `EACCES` / `EBUSY` on `rename` in both async file writes and sync job persistence.
- **CRLF-tolerant edits**: `workspace_edit` falls back to CRLF matching and normalizes replacement newlines when an LF `oldString` targets a CRLF file.
- **Exclusive file creation & parent directories**: `workspace_write` (without `version`) automatically creates parent directories and cleans up partial files on abort/error.
- **Long PowerShell scripts on Windows**: Scripts exceeding `-EncodedCommand` command-line limits automatically spill to a UTF-8-BOM `.ps1` temp file with `-ExecutionPolicy Bypass -File` and clean up on exit.
- **Canonical `protectedPaths` & pre-spawn diagnostics**: Added `protectedPaths` World config resolved via `realpath` (preventing symlink bypass), pre-spawn `WORKSPACE_CWD_NOT_FOUND` validation, and `WORKSPACE_COMMAND_NOT_FOUND` diagnostics.
- **Job store hygiene**: `CommandJobs.restore()` removes orphan `*.json.tmp` files, skips `noticeAttempts` when `notify` is absent, and enforces hard count (`maxRetained`) and age (`maxAgeMs`) caps in `prune()` even when notifications persistently fail.
