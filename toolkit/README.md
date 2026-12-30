# Self-Evolution Toolkit · Step 4 · 4.1.0

Use this optional Python 3.10+ toolkit to review local tool receipts, track
experiments, delegate work and audit disk usage. It uses only the standard
library. Run commands from `toolkit/`. Check the installed bundle with
`./bin/evo --version`, `./bin/kit --version` or `./bin/dispatch --version`.
On Windows use `python bin/evo --version` and the corresponding launcher.
Installation starts no jobs. A measured result never applies a change,
publishes a package or grants a tool permission.

这套可选工具链可在本机复核回执、登记实验和检查交付。独立的 Step 4
建议工具提供只读建议。这里的 `evo ledger evaluate` 从本地日志重算，
显式传入 `--record` 才会尝试写入测量结果。工具链不会自动部署变更。

## Components

| Tool | Purpose | Key Commands |
|---|---|---|
| `evo` (`evo/evo.py`) | Read-only log telemetry judge + append-only evolution ledger | `evo stats`, `evo failures`, `evo signals`, `evo brief`, `evo ledger list\|add\|evaluate\|verdict` |
| `kit` (`kit/kit.py`) | Deterministic skill script registry with 30-day usage & staleness tracking | `kit ls`, `kit help <skill>`, `kit test [<skill>]`, `kit <skill> ...` |
| `dispatch` (`kit/scripts/dispatch`) | Unified delegation CLI (`peer` / `subagent` / `codex`) with preflight checks & episode telemetry | `dispatch status`, `dispatch send`, `dispatch steer`, `dispatch cancel`, `dispatch finish`, `dispatch history`, `dispatch reconcile` |
| `disk-audit` (`kit/scripts/disk-audit`) | Read-only single-filesystem disk usage auditor & conservative cleanup planner | `kit disk-audit`, `kit disk-audit --json`, `kit disk-audit --plan`, `kit disk-audit --strict-exit` |

## Configuration via Environment Variables

All paths default under `~/.local/share/cortico-self-evo` (or `./kit/`), with zero hardcoded machine paths:

- `EVO_DATA_DIR` / `EVO_LEDGER` / `EVO_EPISODES` / `EVO_CACHE_FILE`: base directory and file overrides for `ledger.jsonl`, `episodes.jsonl`, `.toolcalls-cache.json`, and `runs/`
- `EVO_STREAMS_JSON`: JSON object (or path to JSON file) mapping stream names to one or more `runs/` directories — each value may be a path string, a `os.pathsep`-delimited string, or a JSON array of path strings, with real-path deduplication across roots and cache keys (e.g. `{"main": ["/var/lib/cortico/main/data/runs", "/var/lib/cortico/archive/runs"]}`)
- `KIT_HOME` / `KIT_REGISTRY` / `KIT_SCRIPTS_DIR` / `EVO_BIN`: override skill registry location and `evo` binary path
- `DISPATCH_TARGETS_FILE` / `DISPATCH_RUNS_ROOT`: path to your active `dispatch-targets.json` (copy from `kit/dispatch-targets.example.json`) and default runs root
- `DISPATCH_CODEX_NO_SYSTEMD`: set to `1`/`true`/`yes`/`on` to bypass `systemd-run --user` detachment for `codex` launches (falls back to `Popen` outside `wse-*.service`; fails closed without starting a child inside `wse-*.service`)
- `PEER_CLI_BIN` / `CODEX_BIN`: path overrides for `peer-cli.mjs` (from `cortico-world-peer-stream`) and the `codex` CLI binary
- `DISK_AUDIT_MOUNT` / `DISK_AUDIT_ROOTS` / `DISK_AUDIT_ROOT` / `DISK_AUDIT_PATH` / `DISK_AUDIT_PROTECTED_DIRS` / `DISK_AUDIT_ARCHIVE_DIRS`: optional overrides for `disk-audit` mountpoint, scan roots (defaults to existing `$HOME`, `/tmp`, `/var/log`, `/var/cache`), and `os.pathsep`-delimited protected/archive classification paths

## Offline diagnostics

Run these commands from `toolkit/` with a local directory containing
`runs/<stream>/<run>/toolcalls.jsonl`. Each JSON line needs an ISO timestamp
(`ts`), a `tool` and a `receipt`. Set `failed` for failures without a standard marker.

```bash
./bin/evo stats --data-dir ./sample --cache-file ./cache.json
./bin/evo failures --data-dir ./sample --cache-file ./cache.json --group-by code --json
./bin/evo brief --data-dir ./sample --no-cache
./bin/evo stats --data-dir ./sample --json | ./bin/evo brief --stats-json - --json
```

- `failures` lists normalized codes without excerpts. Group by `code`, `tool`, `kind`
  or `stream`. Shares use all matches before `--limit`. Explicit codes take priority
  over inferred Python, Node, command-line and filesystem diagnoses.
  `--kind real` excludes prechecks. `--kind precheck` selects only blocked calls.
- `brief` reuses the statistics pass for pending ledger windows. It reports the
  largest count among repeated errors, duplicate calls, empty tails and real failures.
  Repeated errors are runs of at least three adjacent calls with the same tool and
  error code within a log. JSON is `null` when all counts are zero.
- `stats`, `signals` and `brief` refresh changed file summaries. The cache stores
  counts, tool and installed skill names, timestamps, durations, digests and byte
  offsets. It omits raw arguments, paths and receipts. `failures` only reads the
  cache and falls back to scanning on a miss. `--no-cache` disables all cache I/O.
- `--data-dir` also accepts the stream root directly. It uses local `episodes.jsonl`,
  `ledger.jsonl` and `registry.json` unless explicitly overridden. It disables the
  default cache. Supply a separate `--cache-file` to opt in.
- Multi-root stream discovery via `EVO_STREAMS_JSON` accepts a single path string, an
  `os.pathsep`-delimited string, or a JSON array of paths per stream. Real-path
  deduplication prevents double-counting when a symlink and its canonical target are
  both listed for a single stream. Assign each runs directory to exactly one
  stream. Sharing a directory between named streams makes attribution
  ambiguous and stops the review. Cache format 4 uses canonical paths as keys
  and invalidates worker-only TDD summaries if a stream changes role.
- Failing `RUN exit=<N>` (including `RUN exit=1`) receipts use line-scoped fallback
  classification: embedded JSON response objects are parsed only at line boundaries
  (ignoring quoted examples), alongside adjacent hint/code lines, git conflict markers,
  auth token errors, and patch failures. Signature hygiene strips wrapper, banner,
  progress, and status noise and redacts secret/token shapes before computing summaries
  and diagnostic signatures.
- The `failure_rate_outlier` signal escalates to `high` severity only when the overall
  failure rate is `>= 0.08` OR the top failing tool has both `failed >= 25` AND a
  per-tool failure rate `>= 0.06`, avoiding persistent `high` alerts on high-volume,
  low-failure-rate tools.

## Read-Only Disk Audit (`disk-audit`)

`kit disk-audit` is a pure standard-library, strictly read-only single-filesystem disk
usage auditor and conservative cleanup planner. It never follows symlinks, never crosses
mount boundaries (`st_dev` check), deduplicates hardlinks, handles permission errors
without aborting, and never creates, modifies, moves, truncates, or deletes files.

```bash
./bin/kit disk-audit --plan
./bin/kit disk-audit --root /path/to/dir --top 10 --min-mb 10 --json
./bin/kit disk-audit --path /var/log --path /var/cache --warn-pct 75 --crit-pct 85 --strict-exit
./bin/kit disk-audit --root / --exclude /usr --exclude /var/lib/docker --json
```

- Default scan roots are existing directories among `$HOME`, `/tmp`, `/var/log`, and
  `/var/cache` (overridable via repeatable `--root` / `--path` or `DISK_AUDIT_ROOTS` /
  `DISK_AUDIT_ROOT` / `DISK_AUDIT_PATH`). Nested roots are deduplicated to avoid double-counting.
  Mountpoint, usage ratio mode, and listing depth can be tuned via `--mount`,
  `--pct-mode {df,total}` (default `df`), and `--max-depth` (default `3`).
- Traversal caches directory-level classifications once per directory, detects `.git`
  in memory from `os.scandir` entries (no extra `os.path.lexists` calls), and supports
  repeatable `--exclude PATH` (relative paths apply per scan root; recorded under
  `limits.exclude` and `scan.excluded_skipped`).
- When scanning `/`, a dual-priority BFS queue defers `/usr`, `/tmp`, `/etc`, and
  `/snap` behind higher-priority paths. When scanning multiple roots with a
  `--timeout-sec` budget, `--fair-roots` (enabled by default; disable via
  `--no-fair-roots`) divides the remaining time budget fairly across remaining
  roots so an early large tree cannot starve later roots. If a deadline triggers
  early, `scan.incomplete_top_dirs` lists top-level directories (or skipped roots)
  with unfinished traversal in both JSON and text output.
- Bucket safety tags prioritize `PROTECTED` (database files, credential files and auth
  dirs such as `.ssh`/`.gnupg`/`.aws`/`.kube`/`.config/gh`, `deployment/data`, git
  worktrees, and `DISK_AUDIT_PROTECTED_DIRS`), followed by `SAFE_ARCHIVE`
  (`DISK_AUDIT_ARCHIVE_DIRS`), `SAFE_CACHE` (`.cache/*`, `.npm`), and `REVIEW_ONLY`
  (`node_modules`, `/tmp`, `/var/tmp`, `/var/log`, `/var/cache`, `/var/backups`,
  container storage).
- `--plan` emits copy-pasteable read-only/dry-run inspection commands only (and zero
  commands for `PROTECTED` buckets). `--strict-exit` maps `OK`/`WARN`/`CRIT` to exit
  codes `0`/`1`/`2`.

## Detached `codex` Dispatch Hardening

`dispatch` detaches `codex` launches via `systemd-run --user` with sanitized unit names
when a user systemd session is reachable, and probes the started unit PID via
`systemctl`.

- Set `DISPATCH_CODEX_NO_SYSTEMD=1` (or `true`/`yes`/`on`) to skip `systemd-run --user`.
- A `wse-*.service` cgroup guard checks `/proc/self/cgroup` for `/wse-*.service`:
  inside a `wse-*.service` cgroup, `dispatch` refuses to fall back to
  `subprocess.Popen` if `systemd-run --user` is disabled, unavailable, or fails (raising
  an error with no child started); outside it, `dispatch` warns and falls back to
  `subprocess.Popen`.
- Non-interactive `codex exec` launches default to `--config 'approval_policy="never"'`
  (overridable via target `approvalPolicy` / `approval_policy` or explicit CLI flags) so
  detached runs do not hang waiting for interactive approval.
- `dispatch status`, `dispatch finish`, and `dispatch reconcile` detect Ubuntu AppArmor
  `unprivileged_userns` `bwrap` loopback failures (`RTM_NEWADDR: Operation not permitted`)
  from reasons, `codex-last-message.txt`, or the tail of `codex-run.log` and surface a
  structured `codex_bwrap_apparmor_userns` diagnostic hint (automatically cleared after a
  subsequent `done` episode).

## Experiments and receipts

```bash
export EVO_DATA_DIR="$PWD/sample"
./bin/evo ledger add --id first-edit --source human --stream main \
  --title 'Test the edit helper' --artifact local-rev-1 \
  --evidence 'Three failed edits' --prediction 'Tool error rate at most 2%' \
  --max-failure-rate .02
./bin/evo signals --stream main --json
./bin/evo ledger evaluate --id first-edit
```

A new proposal observes one stream, default `main`. The default reminder
uses 24 hours or 1,000 returned calls and always needs a sample. Set
`--policy both` to require both thresholds. `--window-hours` and `--min-calls`
override them. Commands ending the turn, rows without a return or explicit
failure, and future timestamps do not count. Old proposals keep their two
thresholds and have no automatic attribution. Select one named stream to
inspect them. Viewing all streams does not pool their samples.

`evaluate` reads logs afresh. `--record` appends a measured verdict only
for a pre-registered error ceiling with a ready sample and no ambiguous
rows or overlapping proposals in the same stream. It measures tool errors.
`stats --json` lists `deviceOutcomes` separately. For example, a dry run
is planned, a queued request is pending and a completed read is an observation.
Actual task quality needs other evidence. `ledger verdict` records a separate
manual decision. Concurrent writers use a sibling `.lock` file. An unreadable
ledger produces `ledger_unreadable` during diagnostics. No partial proposal
list is used and measured decisions still require a readable ledger.

For a review of copied logs, use the same `--data-dir` for `signals` and
`ledger evaluate`. Store the ledger in that directory or provide `--ledger`
to both commands. The `actualCalls` and `failedCalls` fields in the experiment
are scoped to that proposal. The broader `stats` view includes turn boundaries
and reports `precheckBlocked` and worker `tddRedPhase` separately.
A preview, a queued message and a denied capture may all have a successful
transport receipt. Check the separate device counters before claiming an effect.

`dispatch send --expect-sha256 <hex>` can register one expected file digest.
`dispatch finish --artifact <file>` checks the file on the reporting host.
The latest dispatch owns this expectation. A match covers the nonempty
bytes only. `reportStatus` describes a report file and `outcome` records the
worker's claim. Attempts stay separate under one task ID.
`kitUsed` is declared and `kitUsage` counts possible mentions in commands.
Set `KIT_RECEIPTS` to a local JSONL path for execution time, registered
skill name and exit code. `kit ls --json` shows those counts separately.
An absent log leaves execution unknown. No arguments or return text enter it.

### 中文速查

新提案绑定单条流，默认 `main`，观察满 24 小时或有 1000 次有效调用可复核。
`--policy both` 可以改为两个条件均满足。零样本、缺失回执、时间在未来和
`end_turn` 不能凑数。旧提案仍保留原口径，查看时可以指定单条流。
`evaluate` 重新读取日志，`--record` 仅按事先登记的工具错误率上限写实测结论。
缺少样本、同流改动重叠或记录残缺时保留待定。人工判断另记 `manual`。
同一路允许配置多个日志根目录，同一目录不能同时归给两路。
损坏的账本会触发 `ledger_unreadable`。普通工具统计仍可用，实测裁决会停止。
工具报错率和设备效果分开，预演、排队、观察、拒绝、失败和完成均可区分。

同一任务重派会增加尝试次数。`dispatch finish` 分别记录自报、报告文件状态和
预先约定的交付件摘要校验结果。命令里出现技能名只算线索。主动设置 `KIT_RECEIPTS`
才会在本机记录技能名、时间与退出码，`kit ls` 按返回次数和正常退出次数展示。

## Running Tests

Run these from the toolkit directory.

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -B -m unittest discover -s tests -v
PYTHONDONTWRITEBYTECODE=1 ./bin/kit test
```
