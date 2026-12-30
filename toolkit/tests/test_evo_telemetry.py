"""Offline end-to-end checks for failure grouping, cache reuse and compact briefs."""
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
from unittest import mock

EVO_DIR = Path(__file__).resolve().parents[1] / "evo"
if str(EVO_DIR) not in sys.path:
    sys.path.insert(0, str(EVO_DIR))
import evo


class TelemetryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.now = dt.datetime.now(dt.timezone.utc)
        self.cache = self.root / "cache.json"
        self.dirs = {name: self.root / name for name in ("main", "secondary")}
        self.log = self.dirs["main"] / "one" / "toolcalls.jsonl"
        self.other = self.dirs["secondary"] / "two" / "toolcalls.jsonl"
        self.episodes = self.root / "episodes.jsonl"
        self.ledger = self.root / "ledger.jsonl"
        self.registry = self.root / "registry.json"
        self.fixture = ["--data-dir", str(self.root)]
        self.diagnostics = self.fixture + [
            "--episodes-file", str(self.episodes), "--ledger", str(self.ledger),
            "--kit-registry", str(self.registry),
        ]
        self.write(self.log, [
            self.row(1, "RUN exit=2 usage: example [-h]"),
            self.row(30, "RUN exit=3 (1ms)"),
            self.row(2, "RUN exit=0\nusage: example [-h]"),
            self.row(3, "RUN session=a exit=SIGTERM"),
            self.row(4, "RUN blocked (precheck, code=E_CHECK)"),
            self.row(5, "RUN steps 1/2 ok, 1 failed"),
            self.row(6, "RUN exit=0 (1ms, inner=E_REMOTE_FAILED)"),
        ])
        self.write(self.other, [
            self.row(2, '{"error":"E_CHECK"}', tool="validate", failed=True),
            self.row(7, "RUN exit=1 error: unexpected argument '--unknown' found"),
            self.row(8, "[tool failed] opaque message", tool="validate"),
        ])

    def row(self, age, receipt, **extra):
        return {
            "ts": (self.now - dt.timedelta(hours=age)).isoformat(),
            "tool": "workspace_run", "receipt": receipt, "round": age,
            "args": {"script": f"echo synthetic-payload-{age}"}, **extra,
        }

    def write(self, path, rows, sep=b"\n"):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(sep.join(json.dumps(r, ensure_ascii=False).encode() for r in rows) + sep)

    def stats(self, **opts):
        return evo._compute_stats_core(
            stream_dirs=self.dirs, now_dt=self.now, episodes_file=self.episodes,
            cache_file=self.cache, **opts,
        )

    def failures(self, **opts):
        return evo.compute_failures(
            stream_dirs=self.dirs, now_dt=self.now, cache_path=self.cache, **opts,
        )

    def cli(self, *args, rc=0):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            self.assertEqual(evo.main(list(args)), rc, stderr.getvalue())
        return stdout.getvalue()

    def test_grouping_precedence_order_shares_and_filters(self):
        res = self.failures(group_by="code", limit=2)
        self.assertEqual(res["total_matched"], 8)
        self.assertEqual(res["total_groups"], 6)
        self.assertEqual(res["counts_by_kind"], {"precheck": 1, "real": 7})
        self.assertTrue(res["truncated"])
        first, second = res["groups"]
        self.assertEqual([first["key"], second["key"]], ["E_CLI_USAGE", "E_CHECK"])
        self.assertEqual(second["share"], 0.25)
        self.assertEqual(second["tools"], ["validate", "workspace_run"])
        self.assertEqual(second["by_kind"], {"real": 1, "precheck": 1})
        self.assertEqual(self.failures(kind_filter="precheck")["items"][0]["code"], "E_CHECK")
        self.assertEqual(self.failures(tool_filter="validate", stream_filter="secondary")["total_matched"], 2)
        self.assertEqual(self.failures(hours=0.5, group_by="code")["groups"], [])
        self.assertFalse(self.cache.exists())
        data = self.cli("failures", *self.fixture, "--group-by", "code", "--json")
        self.assertEqual(json.loads(data)["groups"][:2], res["groups"])
        self.assertIn("key=E_CLI_USAGE", self.cli("failures", *self.fixture, "--group-by", "code"))
        self.assertNotIn("opaque message", self.cli("failures", *self.fixture))
        for arg, value in (("--stream", "missing"), ("--hours", "nan"), ("--limit", "0")):
            self.cli("failures", *self.fixture, arg, value, rc=2)

    def test_warm_cache_skips_clean_logs_and_decodes_only_candidates(self):
        self.write(self.dirs["main"] / "clean" / self.log.name, [self.row(4, "RUN exit=0")])
        self.write(self.dirs["main"] / "past" / self.log.name, [self.row(50, "RUN exit=1")])
        baseline = self.stats(use_cache=False)[0]
        cold, diag = self.stats()
        self.assertEqual(cold, baseline)
        self.assertEqual(diag["cache"]["misses"], 4)
        before = self.cache.read_bytes(), self.cache.stat().st_mtime_ns
        for text in ("opaque message", "synthetic-payload", str(self.root), "E_CHECK", "RUN exit"):
            self.assertNotIn(text, before[0].decode())
        with mock.patch.object(evo, "iter_toolcalls_single_file", side_effect=AssertionError), \
                mock.patch.object(evo, "_parse_row", wraps=evo._parse_row) as parse:
            warm, diag = self.stats()
            self.assertEqual(warm, baseline)
            self.assertEqual(diag["cache"]["hits"], 4)
            self.assertEqual(self.failures(group_by="code")["total_matched"], 8)
            self.assertEqual(parse.call_count, 8)
        self.assertEqual(before, (self.cache.read_bytes(), self.cache.stat().st_mtime_ns))

    def test_window_matrix_no_cache_is_read_write_free(self):
        self.stats()
        for hours in (1, 6, 24, 48):
            for group_by in evo.VALID_FAILURE_GROUP_BY:
                for kind in evo.VALID_FAILURE_KINDS:
                    options = dict(hours=hours, group_by=group_by, kind_filter=kind)
                    with self.subTest(**options):
                        self.assertEqual(self.failures(**options), self.failures(use_cache=False, **options))
            self.assertEqual(self.stats(hours=hours)[0], self.stats(hours=hours, use_cache=False)[0])
        with mock.patch.object(evo, "_load_toolcalls_cache", side_effect=AssertionError), \
                mock.patch.object(evo, "_save_toolcalls_cache", side_effect=AssertionError):
            for cmd in ("stats", "brief", "signals", "failures"):
                opts = self.diagnostics if cmd in ("brief", "signals") else self.fixture
                self.cli(cmd, *opts, "--cache-file", str(self.cache), "--no-cache", "--json")
                self.cli(cmd, *opts, "--json")

    def test_stale_index_rescans_only_changed_file_and_never_writes_in_failures(self):
        self.stats()
        original = self.cache.read_bytes()
        with self.log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(self.row(1, "RUN exit=7")) + "\n")
        with mock.patch.object(evo, "iter_toolcalls_single_file", wraps=evo.iter_toolcalls_single_file) as scan:
            self.assertEqual(self.failures()["total_matched"], 9)
            scan.assert_called_once_with(self.log)
        self.assertEqual(original, self.cache.read_bytes())
        self.assertEqual(self.stats()[1]["cache"]["misses"], 1)
        stamp = self.log.stat()
        self.log.write_bytes(self.log.read_bytes().replace(b"exit=7", b"exit=0"))
        os.utime(self.log, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        self.assertEqual(self.failures(), self.failures(use_cache=False))
        self.write(self.other, [])
        self.assertEqual(self.stats()[0], self.stats(use_cache=False)[0])

    def test_partial_or_damaged_cache_falls_back_without_double_counting(self):
        stats = self.stats()[0]
        raw = self.cache.read_text()
        expected = self.failures(use_cache=False)
        for key in ("failureOffsets", "full", "times"):
            data = json.loads(raw)
            del data["files"][evo._cache_file_key(str(self.log))][key]
            self.cache.write_text(json.dumps(data))
            self.assertEqual(self.failures(), expected)
            self.assertEqual(self.stats()[0], stats)
        data = json.loads(raw)
        key = evo._cache_file_key(str(self.log))
        entry = data["files"][key]
        entry["failureOffsets"][-1][1] += 1
        entry["digest"] = evo._cache_digest(key, entry)
        self.cache.write_text(json.dumps(data))
        self.assertEqual(self.failures(), expected)
        for bad in ('{"bad"', '{"schemaVersion":0}', "[]"):
            self.cache.write_text(bad)
            self.assertEqual(self.failures(), expected)
            self.assertEqual(self.cache.read_text(), bad)
            self.assertEqual(self.stats()[0], stats)

    def test_unsorted_multibyte_lines_crlf_cr_and_partial_tail(self):
        for sep in (b"\n", b"\r", b"\r\n"):
            with self.subTest(sep=sep):
                self.write(self.log, [
                    self.row(3, "RUN exit=0\n界"), {}, self.row(26, "RUN exit=1"),
                    self.row(1, "RUN exit=9"), self.row(2, "RUN exit=1\nNo space left on device"),
                ], sep)
                with self.log.open("ab") as fh:
                    fh.write(b'{"broken":')
                self.stats()
                fast = self.failures(stream_filter="main")
                self.assertEqual(fast, self.failures(stream_filter="main", use_cache=False))
                self.assertEqual([r["code"] for r in fast["items"]], ["RUN exit=9", "E_FS_ENOSPC"])

    def test_brief_single_pass_with_multiple_pending_windows(self):
        self.write(self.ledger, [
            {"event": "propose", "id": f"item-{age}", "ts": self.row(age, "")["ts"],
             "windowHours": 2, "minCalls": 1, "verdict": "pending"}
            for age in (5, 36)
        ])
        opts = ["brief", *self.diagnostics, "--stream", "main", "--cache-file", str(self.cache)]
        with mock.patch.object(evo, "_compute_stats_core", wraps=evo._compute_stats_core) as core, \
                mock.patch.object(evo, "iter_toolcalls_single_file", wraps=evo.iter_toolcalls_single_file) as scan:
            cold = self.cli(*opts, "--json")
            self.assertEqual(core.call_count, 1)
            # A filtered reminder does not scan an unrelated stream.
            self.assertEqual(scan.call_count, 1)
        self.assertEqual(json.loads(cold)["calls"], 6)
        self.assertEqual(json.loads(cold)["evidence"]["failure"], 4)
        self.assertEqual(cold, self.cli(*opts, "--json", "--no-cache"))
        self.assertEqual(cold, self.cli(*opts, "--json"))
        self.assertEqual(self.cli(*opts), self.cli(*opts, "--no-cache"))
        sig_opts = dict(stream_filter="main", stream_dirs=self.dirs, ledger_file=self.ledger,
                        now_dt=self.now, kit_registry_file=self.registry, episodes_file=self.episodes)
        sig = evo.compute_signals(**sig_opts, cache_file=self.cache)
        self.assertEqual(sig, evo.compute_signals(**sig_opts, use_cache=False))
        windows = {s["metrics"]["ledgerId"]: s["metrics"]["actualCalls"]
                   for s in sig["signals"] if s["category"] == "pending_verdict_due"}
        self.assertEqual(windows, {"item-5": 5, "item-36": 7})

    def test_brief_repeated_codes_reset_and_snapshot_input(self):
        self.write(self.log, [self.row(i, "RUN exit=3") for i in (7, 6, 5, 4)]
                   + [self.row(3, "RUN exit=0"), self.row(2, "RUN exit=3")])
        stats = self.stats(stream_filter="main")[0]
        self.assertEqual(stats["repairLoop"]["callsInLoops"], 4)
        self.assertEqual(self.cli("brief", *self.diagnostics, "--hours", "0.1", "--json"), "null\n")
        stats["summary"]["realFailedCalls"] = 4
        with mock.patch("sys.stdin", io.StringIO(json.dumps(stats))), \
                mock.patch.object(evo, "_compute_stats_core", side_effect=AssertionError):
            result = json.loads(self.cli("brief", "--stats-json", "-", "--json"))
        self.assertEqual(result["topic"], "repair")
        for invalid in (False, -1, float("nan"), "bad"):
            stats["summary"]["totalCalls"] = invalid
            with self.assertRaises(ValueError):
                evo.build_brief_from_stats(stats)

    def test_fixture_isolation_and_input_collision(self):
        empty = self.root / "empty"
        empty.mkdir()
        self.write(self.ledger, [{"event": "propose", "id": "sample", "ts": self.row(48, "")["ts"]}])
        self.write(self.episodes, [{"event": "finish", "taskId": "test", "ts": self.row(1, "")["ts"]}])
        self.cache.write_text("unchanged")
        with mock.patch.multiple(evo, DEFAULT_LEDGER=self.ledger, DEFAULT_EPISODES=self.episodes,
                                DEFAULT_CACHE_FILE=self.cache, DEFAULT_KIT_REGISTRY=self.registry), \
                mock.patch.object(evo, "_load_toolcalls_cache", side_effect=AssertionError):
            self.assertEqual(json.loads(self.cli("stats", "--data-dir", str(empty), "--json"))["episodes"]["total"], 0)
            self.assertEqual(json.loads(self.cli("signals", "--data-dir", str(empty), "--json"))["signalCount"], 0)
            self.cli("brief", *self.fixture, "--cache-file", str(self.cache))
            self.cli("failures", *self.fixture, "--cache-file", str(self.cache))
        self.assertEqual(self.cache.read_text(), "unchanged")
        for source in (self.log, self.episodes, self.ledger):
            original = source.read_bytes()
            self.cli("brief", *self.fixture, "--cache-file", str(source), rc=2)
            self.assertEqual(source.read_bytes(), original)

    def test_prechecks_and_structured_errors_share_stats_and_failure_counts(self):
        self.write(self.log, [
            self.row(4, "RUN blocked (0ms, precheck, E_BAD_ARG)"),
            self.row(3, "RUN blocked (0ms, precheck...\nhint: check code=E_BAD_ARG"),
            self.row(2, "[tool failed] WORKSPACE_INVALID_URL_TOKEN: filtered", tool="workspace_edit"),
            self.row(1, {"errorCode": "BAD_FORMAT"}, failed=True, tool="validate"),
        ])
        stats = self.stats(stream_filter="main")[0]["summary"]
        self.assertEqual(stats["precheckBlocked"], 3)
        self.assertEqual(stats["realFailedCalls"], 1)
        failures = self.failures(stream_filter="main", group_by="code")
        self.assertEqual(stats["failedCalls"], failures["total_matched"])
        self.assertEqual({g["key"]: g["count"] for g in failures["groups"]}, {
            "E_BAD_ARG": 2, "WORKSPACE_INVALID_URL_TOKEN": 1, "BAD_FORMAT": 1,
        })
