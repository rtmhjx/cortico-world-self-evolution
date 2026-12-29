# Self-Evolution Toolkit (`evo` + `kit` + `dispatch`)

A lightweight, dependency-free Python 3 toolkit implementing the closed-loop telemetry, append-only experiment ledger, deterministic skill registry, and multi-worker delegation contract.

## Components

| Tool | Purpose | Key Commands |
|---|---|---|
| `evo` (`evo/evo.py`) | Read-only log telemetry judge + append-only evolution ledger | `evo stats`, `evo failures`, `evo signals`, `evo brief`, `evo ledger list\|add\|verdict` |
| `kit` (`kit/kit.py`) | Deterministic skill script registry with 30-day usage & staleness tracking | `kit ls`, `kit help <skill>`, `kit test [<skill>]`, `kit <skill> ...` |
| `dispatch` (`kit/scripts/dispatch`) | Unified delegation CLI (`peer` / `subagent` / `codex`) with preflight checks & episode telemetry | `dispatch status`, `dispatch send`, `dispatch steer`, `dispatch cancel`, `dispatch finish`, `dispatch history` |

## Configuration via Environment Variables

All paths default under `~/.local/share/cortico-self-evo` (or `./kit/`), with zero hardcoded machine paths:

- `EVO_DATA_DIR`: base directory for `ledger.jsonl`, `episodes.jsonl`, `.toolcalls-cache.json`, and `runs/`
- `EVO_STREAMS_JSON`: JSON object (or path to JSON file) mapping stream names to `runs/` directories (e.g. `{"main": "/var/lib/cortico/main/data/runs", "worker-a": "/var/lib/cortico/worker-a/data/runs"}`)
- `KIT_HOME` / `KIT_REGISTRY` / `KIT_SCRIPTS_DIR`: override skill registry location
- `DISPATCH_TARGETS_FILE`: path to your active `dispatch-targets.json` (copy from `kit/dispatch-targets.example.json`)
- `PEER_CLI_BIN`: path to `peer-cli.mjs` from `cortico-world-peer-stream`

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

## Running Tests

```bash
cd bundle/toolkit
python3 -m unittest discover -s tests -v
```
