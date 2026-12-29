#!/usr/bin/env python3
"""Offline unit tests for multi-root stream discovery and realpath cache deduplication in evo.py."""
from __future__ import annotations

import contextlib
import datetime as dt
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import MappingProxyType
from unittest import mock

EVO_DIR = Path(__file__).resolve().parents[1] / "evo"
if str(EVO_DIR) not in sys.path:
    sys.path.insert(0, str(EVO_DIR))
import evo  # noqa: E402


def _write_toolcalls(run_dir: Path, records: list[dict], mtime: float | None = None) -> Path:
    run_dir.mkdir(parents=True, exist_ok=True)
    fp = run_dir / "toolcalls.jsonl"
    fp.write_text(
        "\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n",
        encoding="utf-8",
    )
    if mtime is not None:
        os.utime(fp, (mtime, mtime))
    return fp


def _make_record(
    *,
    seq: int,
    ts: str,
    run_id: str,
    round_id: int,
    tool: str,
    receipt: str,
    args: dict | None = None,
    dur_ms: int = 100,
    failed: bool | None = None,
) -> dict:
    rec: dict = {
        "seq": seq,
        "ts": ts,
        "run": run_id,
        "round": round_id,
        "resp": f"resp_{run_id}_{round_id}",
        "tool": tool,
        "args": {} if args is None else args,
        "durMs": dur_ms,
        "chars": len(receipt),
        "receipt": receipt,
    }
    if failed is not None:
        rec["failed"] = failed
    return rec


class EvoMultiRootsTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory(prefix="evo-multi-roots-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now_dt = dt.datetime(2026, 12, 29, 12, 0, 0, tzinfo=dt.timezone.utc)
        self.now_ep = self.now_dt.timestamp()
        self.episodes = self.root / "episodes.jsonl"
        self.ledger = self.root / "ledger.jsonl"
        self.registry = self.root / "registry.json"
        self.episodes.write_text("", encoding="utf-8")
        self.ledger.write_text("", encoding="utf-8")
        self.registry.write_text(json.dumps({"schemaVersion": 1, "skills": []}), encoding="utf-8")

    def _iso(self, minutes_ago: float) -> str:
        return (self.now_dt - dt.timedelta(minutes=minutes_ago)).isoformat(timespec="milliseconds")

    def _run_cli(self, *args: str, env_patch: dict[str, str] | None = None, rc: int = 0) -> str:
        stdout, stderr = io.StringIO(), io.StringIO()
        patch_env = env_patch or {}
        with mock.patch.dict(os.environ, patch_env, clear=False), \
                contextlib.redirect_stdout(stdout), \
                contextlib.redirect_stderr(stderr):
            self.assertEqual(evo.main(list(args)), rc, stderr.getvalue())
        return stdout.getvalue()

    def test_default_stream_run_dirs_single_and_multi_root_env(self) -> None:
        with mock.patch.dict(os.environ, {"EVO_STREAMS_JSON": ""}, clear=False):
            defaults = evo.default_stream_run_dirs()
        self.assertEqual(set(defaults.keys()), {"main", "worker-a", "worker-b"})
        for val in defaults.values():
            self.assertIsInstance(val, Path)

        root_a = self.root / "root-a"
        root_b = self.root / "root-b"
        root_a.mkdir()
        root_b.mkdir()
        sym_a = self.root / "sym-a"
        os.symlink(root_a, sym_a)

        # Single path stays a Path; pathsep-delimited string yields deduplicated tuple;
        # JSON array preserves distinct roots, strips blanks, ignores non-strings, and collapses single real target.
        cfg = {
            "main": str(root_a),
            "worker-a": f" {root_a} {os.pathsep} {os.pathsep} {root_b} ",
            "worker-b": [str(sym_a), "", 42, None, str(root_a)],
            "extra": [str(root_a), str(root_b)],
            "empty-str": f" {os.pathsep} ",
            "empty-list": ["", None],
            "bad-val": {"nested": True},
            "   ": str(root_a),
        }
        with mock.patch.dict(os.environ, {"EVO_STREAMS_JSON": json.dumps(cfg)}, clear=False):
            parsed = evo.default_stream_run_dirs()

        self.assertEqual(parsed["main"], root_a)
        self.assertIsInstance(parsed["main"], Path)
        self.assertEqual(parsed["worker-a"], (root_a, root_b))
        self.assertEqual(parsed["worker-b"], root_a)
        self.assertIsInstance(parsed["worker-b"], Path)
        self.assertEqual(parsed["extra"], (root_a, root_b))
        self.assertNotIn("empty-str", parsed)
        self.assertNotIn("empty-list", parsed)
        self.assertNotIn("bad-val", parsed)
        self.assertNotIn("   ", parsed)

        # Path to JSON file on disk
        cfg_file = self.root / "streams.json"
        cfg_file.write_text(json.dumps({"worker-a": [str(root_a), str(root_b)]}), encoding="utf-8")
        with mock.patch.dict(os.environ, {"EVO_STREAMS_JSON": str(cfg_file)}, clear=False):
            from_file = evo.default_stream_run_dirs()
        self.assertEqual(from_file, {"worker-a": (root_a, root_b)})

        # Malformed or non-dict JSON falls back cleanly to defaults
        for bad in ("{not-json", json.dumps([str(root_a)])):
            with mock.patch.dict(os.environ, {"EVO_STREAMS_JSON": bad}, clear=False):
                self.assertEqual(set(evo.default_stream_run_dirs().keys()), {"main", "worker-a", "worker-b"})

    def test_normalize_and_iter_dedup_prefers_canonical_paths(self) -> None:
        root_a = self.root / "root-a"
        root_b = self.root / "root-b"
        missing = self.root / "missing-root"
        sym_root = self.root / "aaa-sym-root"
        os.makedirs(root_a, exist_ok=True)
        os.makedirs(root_b, exist_ok=True)
        os.symlink(root_a, sym_root)

        f_a = _write_toolcalls(
            root_a / "run-z-real",
            [_make_record(seq=1, ts=self._iso(10), run_id="run-z-real", round_id=1, tool="end_turn", receipt="ok")],
        )
        f_b = _write_toolcalls(
            root_b / "run-b-real",
            [_make_record(seq=1, ts=self._iso(9), run_id="run-b-real", round_id=1, tool="end_turn", receipt="ok")],
        )
        # Symlinked run dir and file symlink sorting ahead of canonical names
        os.symlink(root_a / "run-z-real", root_a / "run-a-dir-link")
        link_run = root_b / "run-a-file-link"
        link_run.mkdir()
        os.symlink(f_a, link_run / "toolcalls.jsonl")

        # Root normalization prefers canonical non-symlink root regardless of order and skips blank strings
        self.assertEqual(evo._normalize_stream_run_dirs((" ", sym_root, root_a, "", missing)), (root_a, missing))
        self.assertEqual(evo._normalize_stream_run_dirs((root_a, str(sym_root))), (root_a,))
        self.assertEqual(evo._normalize_stream_run_dirs(str(root_a)), (root_a,))
        self.assertEqual(evo._normalize_stream_run_dirs(()), ())

        discovered = evo._iter_stream_toolcall_files((sym_root, missing, root_b, root_a))
        # First-seen root slot is preserved while upgrading the symlinked root to its canonical path.
        self.assertEqual(discovered, [str(f_a), str(f_b)])

        # OSError from os.path.realpath falls back to os.path.abspath
        with mock.patch("os.path.realpath", side_effect=OSError("realpath unavailable")):
            self.assertEqual(evo._canonical_path(str(f_a)), os.path.abspath(str(f_a)))
            self.assertEqual(
                evo._cache_file_key(str(f_a)),
                evo._cache_file_key(os.path.abspath(str(f_a))),
            )
            self.assertEqual(evo._normalize_stream_run_dirs((root_a, str(root_a))), (root_a,))

    def test_multi_root_merge_stats_failures_signals_and_missing_ignored(self) -> None:
        root_primary = self.root / "runs-primary"
        root_legacy = self.root / "runs-legacy"
        missing = self.root / "does-not-exist"
        sym_root = self.root / "sym-primary"

        err_rcpt = "[tool failed] WORKSPACE_INVALID_URL_TOKEN: invalid placeholder"
        f_legacy = _write_toolcalls(
            root_legacy / "run-legacy",
            [
                _make_record(seq=1, ts=self._iso(120), run_id="run-legacy", round_id=1, tool="workspace_read", receipt="READ ok"),
                _make_record(seq=2, ts=self._iso(119), run_id="run-legacy", round_id=1, tool="workspace_write", receipt=err_rcpt, failed=True),
                _make_record(seq=3, ts=self._iso(118), run_id="run-legacy", round_id=1, tool="workspace_write", receipt=err_rcpt, failed=True),
                _make_record(seq=4, ts=self._iso(117), run_id="run-legacy", round_id=1, tool="workspace_write", receipt=err_rcpt, failed=True),
            ],
            mtime=self.now_ep - 300,
        )
        f_primary = _write_toolcalls(
            root_primary / "run-primary",
            [
                _make_record(seq=1, ts=self._iso(40), run_id="run-primary", round_id=1, tool="workspace_run", receipt="RUN exit=0 (10ms)"),
                _make_record(seq=2, ts=self._iso(39), run_id="run-primary", round_id=2, tool="workspace_write", receipt=err_rcpt, failed=True),
                _make_record(seq=3, ts=self._iso(38), run_id="run-primary", round_id=2, tool="workspace_write", receipt=err_rcpt, failed=True),
                _make_record(seq=4, ts=self._iso(37), run_id="run-primary", round_id=2, tool="workspace_write", receipt=err_rcpt, failed=True),
            ],
            mtime=self.now_ep - 60,
        )

        # Duplicate aliases: symlinked root, symlinked run dir across roots, symlinked file, and dangling symlink
        os.symlink(root_primary, sym_root)
        os.symlink(root_primary / "run-primary", root_legacy / "run-primary-alias")
        dup_file_dir = root_primary / "run-legacy-file-link"
        dup_file_dir.mkdir()
        os.symlink(f_legacy, dup_file_dir / "toolcalls.jsonl")
        dangling_dir = root_primary / "run-dangling"
        dangling_dir.mkdir()
        os.symlink(self.root / "nonexistent-target.jsonl", dangling_dir / "toolcalls.jsonl")

        stream_dirs = {"worker-a": (root_primary, root_legacy, missing, sym_root, str(root_primary))}

        stats = evo.compute_stats(
            stream_filter="worker-a",
            hours=24,
            stream_dirs=stream_dirs,
            now_dt=self.now_dt,
            episodes_file=self.episodes,
            use_cache=False,
        )
        self.assertEqual(stats["summary"]["totalCalls"], 8)
        self.assertEqual(stats["summary"]["totalRounds"], 3)
        self.assertEqual(stats["summary"]["failedCalls"], 6)
        self.assertEqual(stats["summary"]["precheckBlocked"], 6)
        self.assertEqual(stats["summary"]["realFailedCalls"], 0)
        self.assertEqual(stats["summary"]["byStream"], {"worker-a": 8})
        self.assertEqual(stats["repairLoop"]["callsInLoops"], 6)

        failures = evo.compute_failures(
            stream_filter="worker-a",
            hours=24,
            stream_dirs=stream_dirs,
            now_dt=self.now_dt,
            use_cache=False,
        )
        self.assertEqual(failures["total_matched"], 6)
        self.assertEqual(failures["counts_by_kind"], {"real": 0, "precheck": 6})
        self.assertTrue(all(item["code"] == "WORKSPACE_INVALID_URL_TOKEN" for item in failures["items"]))

        signals = evo.compute_signals(
            stream_filter="worker-a",
            hours=24,
            stream_dirs=stream_dirs,
            now_dt=self.now_dt,
            ledger_file=self.ledger,
            episodes_file=self.episodes,
            kit_registry_file=self.registry,
            use_cache=False,
        )
        self.assertEqual(signals["stream"], "worker-a")
        self.assertIsInstance(signals["signals"], list)

        # Missing-only roots and empty sequences yield 0 calls without error
        for empty_val in ((missing,), ()):
            with self.subTest(empty_val=empty_val):
                empty_stats = evo.compute_stats(
                    stream_filter="worker-a",
                    hours=24,
                    stream_dirs={"worker-a": empty_val},
                    now_dt=self.now_dt,
                    episodes_file=self.episodes,
                    use_cache=False,
                )
                self.assertEqual(empty_stats["summary"]["totalCalls"], 0)

        # Ensure fixture target files were discovered once each by realpath
        discovered_real = {os.path.realpath(p) for p in evo._iter_stream_toolcall_files(stream_dirs["worker-a"]) if os.path.exists(p)}
        self.assertEqual(discovered_real, {os.path.realpath(f_primary), os.path.realpath(f_legacy)})

    def test_single_path_str_mapping_and_resolve_backward_compat(self) -> None:
        stream_dir = self.root / "single-stream"
        _write_toolcalls(
            stream_dir / "run-1",
            [_make_record(seq=1, ts=self._iso(15), run_id="run-1", round_id=1, tool="end_turn", receipt="ok")],
            mtime=self.now_ep - 30,
        )
        for mapping in (
            {"worker-a": stream_dir},
            {"worker-a": str(stream_dir)},
            MappingProxyType({"worker-a": stream_dir}),
        ):
            with self.subTest(mapping_type=type(mapping).__name__, value_type=type(mapping["worker-a"]).__name__):
                stats = evo.compute_stats(
                    stream_filter="worker-a",
                    hours=24,
                    stream_dirs=mapping,
                    now_dt=self.now_dt,
                    episodes_file=self.episodes,
                    use_cache=False,
                )
                self.assertEqual(stats["summary"]["totalCalls"], 1)
                failures = evo.compute_failures(
                    stream_filter="worker-a",
                    hours=24,
                    stream_dirs=mapping,
                    now_dt=self.now_dt,
                    use_cache=False,
                )
                self.assertEqual(failures["total_matched"], 0)

        self.assertIsNone(evo._resolve_stream_dirs(None))
        for bad in ("", "   ", str(self.root / "no-such-dir")):
            with self.assertRaises(ValueError):
                evo._resolve_stream_dirs(bad)

        # Flat multi-stream layout
        flat = self.root / "flat"
        for name in ("main", "worker-a"):
            (flat / name).mkdir(parents=True)
        self.assertEqual(evo._resolve_stream_dirs(str(flat)), {"main": flat / "main", "worker-a": flat / "worker-a"})
        self.assertEqual(evo._resolve_stream_dirs(flat), {"main": flat / "main", "worker-a": flat / "worker-a"})

        # Nested runs/<stream> layout
        nested = self.root / "nested"
        (nested / "runs" / "worker-a").mkdir(parents=True)
        self.assertEqual(evo._resolve_stream_dirs(nested), {"worker-a": nested / "runs" / "worker-a"})

        # Direct single stream root containing */toolcalls.jsonl
        self.assertEqual(evo._resolve_stream_dirs(stream_dir), {"main": stream_dir})

    def test_cross_root_cache_collision_freedom_and_symlink_key_reuse(self) -> None:
        cache_file = self.root / ".toolcalls-cache.json"
        root_a = self.root / "root-a"
        root_b = self.root / "root-b"
        shared_run_id = "run-same-id"

        f_a = _write_toolcalls(
            root_a / shared_run_id,
            [_make_record(seq=1, ts=self._iso(60), run_id=shared_run_id, round_id=1, tool="workspace_read", receipt="READ secret-a")],
            mtime=self.now_ep - 300,
        )
        f_b = _write_toolcalls(
            root_b / shared_run_id,
            [
                _make_record(
                    seq=1,
                    ts=self._iso(30),
                    run_id=shared_run_id,
                    round_id=1,
                    tool="workspace_write",
                    receipt="[tool failed] WORKSPACE_INVALID_URL_TOKEN: secret-b",
                    failed=True,
                ),
                _make_record(seq=2, ts=self._iso(29), run_id=shared_run_id, round_id=1, tool="end_turn", receipt="done"),
            ],
            mtime=self.now_ep - 120,
        )
        k_a = evo._cache_file_key(str(f_a))
        k_b = evo._cache_file_key(str(f_b))
        self.assertNotEqual(k_a, k_b)

        stream_dirs = {"worker-a": (root_b, root_a)}

        # Pass 1: cold cache -> 2 misses, 0 hits
        stats1, diag1 = evo._compute_stats_core(
            stream_filter="worker-a",
            hours=24,
            stream_dirs=stream_dirs,
            now_dt=self.now_dt,
            episodes_file=self.episodes,
            use_cache=True,
            cache_file=cache_file,
        )
        self.assertEqual(stats1["summary"]["totalCalls"], 3)
        self.assertEqual(stats1["summary"]["failedCalls"], 1)
        self.assertEqual(stats1["summary"]["precheckBlocked"], 1)
        self.assertEqual(diag1["cache"]["misses"], 2)
        self.assertEqual(diag1["cache"]["hits"], 0)
        raw_text = cache_file.read_text(encoding="utf-8")
        for forbidden in (str(self.root), "secret-a", "secret-b"):
            self.assertNotIn(forbidden, raw_text)
        raw_cache = json.loads(raw_text)
        self.assertEqual(raw_cache["schemaVersion"], evo.CACHE_SCHEMA_VERSION)
        self.assertEqual(set(raw_cache["files"].keys()), {k_a, k_b})

        # Pass 2: warm cache -> 2 hits, 0 misses, cached failures match uncached
        stats2, diag2 = evo._compute_stats_core(
            stream_filter="worker-a",
            hours=24,
            stream_dirs=stream_dirs,
            now_dt=self.now_dt,
            episodes_file=self.episodes,
            use_cache=True,
            cache_file=cache_file,
        )
        self.assertEqual(stats2["summary"], stats1["summary"])
        self.assertEqual(diag2["cache"]["hits"], 2)
        self.assertEqual(diag2["cache"]["misses"], 0)

        failures_cached = evo.compute_failures(
            stream_filter="worker-a",
            hours=24,
            stream_dirs=stream_dirs,
            now_dt=self.now_dt,
            cache_path=cache_file,
            use_cache=True,
        )
        self.assertEqual(failures_cached["total_matched"], 1)
        self.assertEqual(failures_cached["items"][0]["code"], "WORKSPACE_INVALID_URL_TOKEN")
        self.assertEqual(failures_cached["items"][0]["kind"], "precheck")

        # Pass 3: mutate only root_b -> 1 hit (root_a), 1 miss (root_b)
        _write_toolcalls(
            root_b / shared_run_id,
            [
                _make_record(
                    seq=1,
                    ts=self._iso(30),
                    run_id=shared_run_id,
                    round_id=1,
                    tool="workspace_write",
                    receipt="[tool failed] WORKSPACE_INVALID_URL_TOKEN: secret-b",
                    failed=True,
                ),
                _make_record(seq=2, ts=self._iso(29), run_id=shared_run_id, round_id=1, tool="workspace_read", receipt="READ 2"),
                _make_record(seq=3, ts=self._iso(28), run_id=shared_run_id, round_id=2, tool="end_turn", receipt="done"),
            ],
            mtime=self.now_ep - 60,
        )
        stats3, diag3 = evo._compute_stats_core(
            stream_filter="worker-a",
            hours=24,
            stream_dirs=stream_dirs,
            now_dt=self.now_dt,
            episodes_file=self.episodes,
            use_cache=True,
            cache_file=cache_file,
        )
        self.assertEqual(stats3["summary"]["totalCalls"], 4)
        self.assertEqual(diag3["cache"]["hits"], 1)
        self.assertEqual(diag3["cache"]["misses"], 1)

        # Pass 4: symlinked root in reversed order shares the canonical cache key
        sym_b = self.root / "sym-root-b"
        os.symlink(root_b, sym_b)
        self.assertEqual(evo._cache_file_key(str(sym_b / shared_run_id / "toolcalls.jsonl")), k_b)
        stats4, diag4 = evo._compute_stats_core(
            stream_filter="worker-a",
            hours=24,
            stream_dirs={"worker-a": (root_a, sym_b)},
            now_dt=self.now_dt,
            episodes_file=self.episodes,
            use_cache=True,
            cache_file=cache_file,
        )
        self.assertEqual(stats4["summary"]["totalCalls"], 4)
        self.assertEqual(diag4["cache"]["hits"], 2)
        self.assertEqual(diag4["cache"]["misses"], 0)
        self.assertEqual(set(json.loads(cache_file.read_text(encoding="utf-8"))["files"].keys()), {k_a, k_b})

        # Pass 5: both real root and symlink root listed together do not double-count
        stats5, diag5 = evo._compute_stats_core(
            stream_filter="worker-a",
            hours=24,
            stream_dirs={"worker-a": (sym_b, root_b, root_a)},
            now_dt=self.now_dt,
            episodes_file=self.episodes,
            use_cache=True,
            cache_file=cache_file,
        )
        self.assertEqual(stats5["summary"]["totalCalls"], 4)
        self.assertEqual(diag5["cache"]["hits"], 2)
        self.assertEqual(diag5["cache"]["misses"], 0)
        self.assertEqual(set(json.loads(cache_file.read_text(encoding="utf-8"))["files"].keys()), {k_a, k_b})

    def test_cli_multi_root_env_and_single_root_data_dir_compat(self) -> None:
        now = dt.datetime.now().astimezone()
        root_a = self.root / "cli-root-a"
        root_b = self.root / "cli-root-b"
        _write_toolcalls(
            root_a / "run-a",
            [_make_record(seq=1, ts=(now - dt.timedelta(minutes=20)).isoformat(), run_id="run-a", round_id=1, tool="workspace_read", receipt="READ ok")],
        )
        _write_toolcalls(
            root_b / "run-b",
            [_make_record(seq=1, ts=(now - dt.timedelta(minutes=10)).isoformat(), run_id="run-b", round_id=1, tool="workspace_run", receipt="RUN exit=1", failed=True)],
        )
        cache_file = self.root / "cli-cache.json"
        env_variants = (
            json.dumps({"worker-a": [str(root_a), str(root_b)]}),
            json.dumps({"worker-a": f"{root_a}{os.pathsep}{root_b}"}),
        )
        for env_val in env_variants:
            with self.subTest(env_val=env_val):
                stats_out = json.loads(
                    self._run_cli(
                        "stats", "--stream", "worker-a", "--hours", "24",
                        "--episodes-file", str(self.episodes),
                        "--cache-file", str(cache_file), "--json",
                        env_patch={"EVO_STREAMS_JSON": env_val},
                    )
                )
                self.assertEqual(stats_out["summary"]["totalCalls"], 2)
                self.assertEqual(stats_out["summary"]["failedCalls"], 1)

                fail_out = json.loads(
                    self._run_cli(
                        "failures", "--stream", "worker-a", "--hours", "24",
                        "--cache-file", str(cache_file), "--json",
                        env_patch={"EVO_STREAMS_JSON": env_val},
                    )
                )
                self.assertEqual(fail_out["total_matched"], 1)

                sig_out = json.loads(
                    self._run_cli(
                        "signals", "--stream", "worker-a", "--hours", "24",
                        "--episodes-file", str(self.episodes),
                        "--ledger", str(self.ledger),
                        "--kit-registry", str(self.registry),
                        "--no-cache", "--json",
                        env_patch={"EVO_STREAMS_JSON": env_val},
                    )
                )
                self.assertEqual(sig_out["stream"], "worker-a")

                brief_out = json.loads(
                    self._run_cli(
                        "brief", "--stream", "worker-a", "--hours", "24",
                        "--episodes-file", str(self.episodes),
                        "--ledger", str(self.ledger),
                        "--kit-registry", str(self.registry),
                        "--no-cache", "--json",
                        env_patch={"EVO_STREAMS_JSON": env_val},
                    )
                )
                self.assertEqual(brief_out["topic"], "failure")

        # Explicit single-root --data-dir still wins over EVO_STREAMS_JSON
        single_root = self.root / "single-data"
        _write_toolcalls(
            single_root / "runs" / "main" / "run-single",
            [_make_record(seq=1, ts=(now - dt.timedelta(minutes=5)).isoformat(), run_id="run-single", round_id=1, tool="end_turn", receipt="ok")],
        )
        single_stats = json.loads(
            self._run_cli(
                "stats", "--data-dir", str(single_root), "--stream", "main",
                "--hours", "24", "--episodes-file", str(self.episodes),
                "--no-cache", "--json",
                env_patch={"EVO_STREAMS_JSON": json.dumps({"worker-a": [str(root_a), str(root_b)]})},
            )
        )
        self.assertEqual(single_stats["summary"]["totalCalls"], 1)
        self.assertEqual(single_stats["summary"]["byStream"], {"main": 1})


if __name__ == "__main__":
    unittest.main()
