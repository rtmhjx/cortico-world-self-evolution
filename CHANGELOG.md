# Changelog

All notable changes to `cortico-world-self-evolution` are documented in this file.

## [2.1.0] - 2026-12-05

- Added opt-in `workspace_subagent` for bounded, asynchronous coding tasks. The five default tools are unchanged. Operators can select adapters, configure a custom executable, and set concurrency and timeouts in the bilingual WebUI.
- Agent jobs use the durable completion queue and emit `workspace.subagent`. Git tasks can run in separate worktrees with saved handoffs and cleanup that preserves uncommitted files and branches with new commits.
- File pages reject malformed UTF-8 at EOF and preserve embedded BOM characters. Byte offsets, version checks and atomic batch edits keep the existing tool contract.
- Job notification acknowledgements respect receipt retention during delivery. Shutdown also records commands interrupted before spawn.
- Permission changes take effect for cached handlers, pending launches and completion hints. OpenCode 1.x uses its in-process runner and 2.x uses a private server.
- Isolated tasks validate the checked-out working directory. Cleanup checks Git's worktree registration, excludes active users and preserves a branch whose tip changes during cleanup.
- Windows agent tasks share a per-task Job Object with their descendants. Linux reaps the agent process group when its leader exits. Scope startup and durable output tails retain bounded buffers with exact byte counts.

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
