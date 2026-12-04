# Changelog

All notable changes to `cortico-world-self-evolution` are documented in this file.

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
