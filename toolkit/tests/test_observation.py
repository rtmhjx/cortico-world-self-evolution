"""Exercise the public CLI with fresh streams, no provider or real device."""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "evo"))
import evo


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.ledger = self.base / "ledger.jsonl"
        self.now = dt.datetime.now(dt.timezone.utc)
        self.env = {**os.environ, "EVO_DATA_DIR": str(self.base),
                    "KIT_HOME": str(self.base), "KIT_RECEIPTS": str(self.base / "uses.jsonl"),
                    "KIT_REGISTRY": str(self.base / "registry.json"), "KIT_SCRIPTS_DIR": str(self.base / "scripts"),
                    "EVO_BIN": str(self.base / "no-bin"), "EVO_LEDGER": str(self.ledger),
                    "EVO_EPISODES": str(self.base / "episodes.jsonl")}
        self.dirs = {name: self.base / "runs" / name for name in ("worker", "main")}

    def cli(self, *args, tool="bin/evo", rc=0):
        x = subprocess.run([sys.executable, str(ROOT / tool), *map(str, args)], env=self.env, cwd=self.base,
                           text=True, capture_output=True, timeout=15)
        self.assertEqual(x.returncode, rc, (args, x.stderr, x.stdout[:100]))
        return json.loads(x.stdout) if x.stdout.strip() and x.returncode == 0 else x.stderr

    def propose(self, name="test-plan", age=25, **opts):
        data = {"event": "propose", "id": name, "ts": self.ago(age), "stream": "worker",
                "windowHours": 24, "minCalls": 2, "policy": "both", "maxFailureRate": 0.25, **opts}
        with self.ledger.open("a") as output:
            output.write(json.dumps(data) + "\n")

    def ago(self, hours):
        return (self.now - dt.timedelta(hours=hours)).isoformat()

    def call(self, hours=0.5, tool="workspace_run", receipt="RUN exit=0", **fields):
        return {"ts": self.ago(hours), "tool": tool, "receipt": receipt, **fields}

    def log(self, stream, records):
        path = self.dirs[stream] / "r1" / "toolcalls.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(r) + "\n" for r in records))
        return path

    def signals(self, stream="all"):
        opts = dict(stream_filter=stream, now_dt=self.now, stream_dirs=self.dirs, ledger_file=self.ledger,
                    episodes_file=self.base / "episodes.jsonl", kit_registry_file=self.base / "registry.json",
                    max_signals=30, cache_file=self.base / "cache.json")
        fresh = evo.compute_signals(**opts, use_cache=False)
        self.assertEqual(fresh, evo.compute_signals(**opts))
        self.assertEqual(fresh, evo.compute_signals(**opts))
        return {s["id"]: s["metrics"] for s in fresh["signals"]}

    def test_step4_entrypoints_report_their_version_without_opening_the_ledger(self):
        for tool in ("evo", "kit", "dispatch"):
            result = subprocess.run([sys.executable, str(ROOT / "bin" / tool), "--version"],
                                    cwd=self.base, env=self.env, capture_output=True, text=True, check=True)
            self.assertEqual(result.stdout.strip(), f"{tool} 4.0.0")
        self.assertFalse(self.ledger.exists())

    def test_module_entrypoint_and_script_share_the_verdict_rules(self):
        self.propose()
        self.log("worker", [self.call(), self.call(receipt="RUN exit=1")])
        args = ["ledger", "evaluate", "--id", "test-plan", "--data-dir", str(self.base)]
        module = subprocess.run([sys.executable, "-B", "-m", ROOT.name + ".evo.evo", *args],
                                env=self.env, cwd=ROOT.parent, capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(module.stdout)["measuredResult"], "fail")
        self.assertEqual(self.cli(*args)["measuredResult"], "fail")

    def test_recording_preserves_a_valid_last_line_without_newline(self):
        self.propose()
        original = self.ledger.read_bytes().rstrip(b"\r\n")
        self.ledger.write_bytes(original)
        self.log("worker", [self.call(), self.call()])
        self.cli("ledger", "evaluate", "--id", "test-plan", "--data-dir", self.base, "--record")
        self.assertTrue(self.ledger.read_bytes().startswith(original + b"\n"))
        events = evo.load_ledger_events(self.ledger)
        self.assertEqual([r["event"] for r in events], ["propose", "verdict"])
        self.assertEqual(events[-1]["basis"], "measured")

    def test_shared_root_cannot_be_used_to_credit_another_stream(self):
        self.propose()
        self.log("main", [self.call()] * 3)
        self.env["EVO_STREAMS_JSON"] = json.dumps({
            "worker": [str(self.dirs["worker"]), str(self.dirs["main"])],
            "main": str(self.dirs["main"]),
        })
        for args in (("signals", "--stream", "worker", "--json"),
                     ("ledger", "evaluate", "--id", "test-plan", "--record")):
            self.assertIn("multiple streams", self.cli(*args, rc=2))
        self.assertEqual(len(self.ledger.read_text().splitlines()), 1)

    def test_multi_root_measured_sample_matches_cached_reminder(self):
        self.propose()
        self.log("main", [self.call()] * 100)
        self.log("worker", [self.call(receipt="RUN exit=1")])
        archive = self.base / "archive"
        run = archive / "archived"
        run.mkdir(parents=True)
        records = [self.call(tool="cua_act", receipt={"dryRun": True}),
                   self.call(tool="end_turn"), self.call(hours=-1, receipt="RUN exit=2")]
        (run / "toolcalls.jsonl").write_text("".join(json.dumps(row) + "\n" for row in records))
        self.env["EVO_STREAMS_JSON"] = json.dumps({
            "worker": [str(self.dirs["worker"]), str(archive), str(archive)],
            "main": str(self.dirs["main"]),
        })
        args = ("signals", "--stream", "all", "--json")
        cold = self.cli(*args)
        warm = self.cli(*args)
        measured = self.cli("ledger", "evaluate", "--id", "test-plan")
        for signals in (cold, warm):
            due = next(signal for signal in signals["signals"] if signal["id"] == "pending_verdict_due:test-plan")
            for field in ("stream", "actualCalls", "failedCalls", "failureRate", "dueState"):
                self.assertEqual(due["metrics"][field], measured["metrics"][field])
        self.assertEqual(measured["metrics"]["actualCalls"], 2)
        self.assertEqual(measured["metrics"]["failureRate"], 0.5)
        self.assertEqual(measured["measuredResult"], "fail")

    def test_cached_red_phase_respects_the_selected_role(self):
        self.log("worker", [self.call(args={"script": "node --test example.mjs"},
                                      receipt="RUN exit=1\nnot ok 1 - synthetic check")])
        for role, count in (("main", 0), ("worker", 1), ("worker", 1), ("main", 0)):
            opts = dict(now_dt=self.now, stream_dirs={role: self.dirs["worker"]},
                        episodes_file=self.base / "episodes.jsonl", cache_file=self.base / "cache.json")
            stats = evo.compute_stats(**opts)
            self.assertEqual(stats["summary"]["tddRedPhase"], count)
            self.assertEqual(stats, evo.compute_stats(**opts, use_cache=False))

    def test_damaged_ledger_keeps_diagnostics_but_blocks_attribution(self):
        self.propose()
        self.log("worker", [self.call()] * 3)
        with self.ledger.open("a") as f:
            f.write("{broken")
        original = self.ledger.read_bytes()
        signals = self.signals()
        self.assertIn("ledger_unreadable", signals)
        self.assertNotIn("pending_verdict_due:test-plan", signals)
        self.cli("ledger", "evaluate", "--id", "test-plan", "--data-dir", self.base, "--record", rc=2)
        self.assertEqual(self.ledger.read_bytes(), original)

    def test_empty_worker_never_borrows_calls(self):
        self.propose(minCalls=1000)
        self.log("worker", [])
        self.log("main", [self.call()] * 1000)
        for selected in ("worker", "all"):
            m = self.signals(selected)["pending_verdict_due:test-plan"]
            self.assertEqual((m["actualCalls"], m["dueState"]), (0, "awaiting_evidence"))
        self.assertNotIn("pending_verdict_due:test-plan", self.signals("main"))
        self.cli("ledger", "evaluate", "--id", "test-plan", "--data-dir", self.base, "--record", rc=2)
        self.assertEqual(len(self.ledger.read_text().splitlines()), 1)

    def test_wall_clock_is_not_rounded_or_reconstructed(self):
        self.propose(age=23.96)
        self.log("worker", [self.call(hours=t) for t in (23.98, 23.96, 1.5, -0.1)]
                 + [self.call(tool="end_turn"), self.call(receipt=None)])
        m = self.signals("worker")["pending_verdict_due:test-plan"]
        self.assertEqual((m["actualCalls"], m["timeMet"], m["dueState"]), (2, False, "approaching"))

    def test_either_policy_and_zero_events(self):
        self.propose(age=1, name="fast", policy="either")
        self.propose(name="late", policy="either", minCalls=1000)
        self.propose(name="both", policy="both", minCalls=1000)
        self.log("worker", [self.call(), self.call()])
        m = self.signals()
        self.assertEqual([m["pending_verdict_due:" + key]["dueState"] for key in ("fast", "late", "both")],
                         ["ready", "ready", "awaiting_evidence"])
        self.log("worker", [])
        self.assertEqual(self.signals()["pending_verdict_due:late"]["dueState"], "awaiting_evidence")

    def test_manual_decisions_are_labelled_and_never_automatically_attributed(self):
        args = ["ledger", "add", "--id", "manual", "--title", "new", "--artifact", "demo",
                "--prediction", "less rework", "--evidence", "fixture", "--source", "human"]
        self.cli(*args, "--stream", "all", rc=2)
        self.cli(*args, "--max-failure-rate", "nan", rc=2)
        proposed = self.cli(*args)["event"]
        self.assertEqual((proposed["stream"], proposed["policy"], proposed["minCalls"]), ("main", "either", 1000))
        self.cli("ledger", "verdict", "--id", "manual", "--result", "pass", "--metrics-json", "{}")
        self.assertEqual(self.cli("ledger", "list", "--json")["items"][0]["basis"], "manual")

    def test_reproducible_rate_ignores_preview_counts_in_other_stream(self):
        self.propose()
        self.log("worker", [self.call(), self.call(receipt="RUN exit=1")])
        self.log("main", [self.call() for _ in range(30)])
        args = ["ledger", "evaluate", "--id", "test-plan", "--data-dir", self.base]
        self.assertEqual(self.cli(*args)["measuredResult"], "fail")
        self.assertEqual(len(self.ledger.read_text().splitlines()), 1)
        self.assertEqual(self.cli(*args, "--record")["metrics"]["failureRate"], .5)
        row = self.cli("ledger", "list", "--json")["items"][0]
        self.assertEqual((row["basis"], row["verdict"]), ("measured", "fail"))
        self.cli(*args, "--record", rc=2)

    def test_overlaps_missing_and_malformed_records_are_distinct(self):
        self.propose()
        p = self.log("worker", [self.call(), self.call(), self.call(receipt=None)])
        args = ["ledger", "evaluate", "--id", "test-plan", "--data-dir", self.base]
        with p.open("a") as f:
            f.write('{"unfinished":')
        first = self.cli(*args)
        self.assertEqual(first["metrics"]["incomplete"], 2)
        self.assertIsNone(first["measuredResult"])
        self.log("worker", [self.call(), self.call()])
        self.propose(name="other", stream="main")
        self.assertEqual(self.cli(*args)["measuredResult"], "pass")
        self.propose(name="confounded", stream="worker")
        self.assertEqual(self.cli(*args)["metrics"]["overlaps"], ["confounded"])
        self.cli(*args, "--record", rc=2)

    def test_device_outcomes_are_distinct_from_transport_failures(self):
        self.log("worker", [
            self.call(tool="cua_act", receipt={"ok": True, "dryRun": True, "reason": "done"}),
            self.call(tool="cua_act", receipt={"phase": "accepted", "outcome": "pending"}),
            self.call(tool="coodock_use", receipt={"state": "queued_for_phone"}),
            self.call(tool="coodock_use", receipt={"state": "rejected"}),
            self.call(tool="coodock_use", receipt={"phase": "completed", "outcome": "succeeded"}),
            self.call(tool="coodock_use", receipt='note "state":"succeeded"'),
        ] + [self.call(tool="cua_act", receipt={"ok": False})] * 3)
        stats = self.cli("stats", "--data-dir", self.base, "--json")
        self.assertEqual(stats["summary"]["failedCalls"], 0)
        self.assertEqual(stats["deviceOutcomes"], {"desktop.planned": 1, "desktop.pending": 1,
            "mobile.pending": 1, "mobile.rejected": 1, "mobile.succeeded": 1, "mobile.unknown": 1, "desktop.failed": 3})
        self.assertEqual(self.signals()["device_effect:desktop.failed"]["failed"], 3)

    def test_report_cannot_supply_its_own_evidence(self):
        path = self.base / "report.md"
        file = self.base / "deliverable"
        row = {"event": "dispatch", "taskId": "example", "target": "worker", "ts": self.ago(1),
               "expectedSha256": hashlib.sha256(b"goal").hexdigest()}
        self.base.joinpath("episodes.jsonl").write_text(json.dumps(row) + "\n")
        def finish():
            return self.cli("finish", "--task", "example", "--report", path, "--outcome", "done", "--json",
                            "--artifact", file, tool="kit/scripts/dispatch")["event"]
        path.write_text("")
        self.assertEqual((finish()["reportStatus"], finish()["artifactCheck"]), ("empty", "missing"))
        path.write_text("test_build.py exists but kit build was never executed.")
        file.write_bytes(b"")
        self.assertEqual(finish()["artifactCheck"], "empty")
        file.write_bytes(b"wrong")
        result = finish()
        self.assertEqual((result["artifactCheck"], result["basis"], result["kitUsed"]), ("mismatch", "reported", []))
        file.write_bytes(b"goal")
        self.assertEqual(finish()["artifactCheck"], "matched")
        self.assertEqual(self.cli("stats", "--data-dir", self.base, "--json")["episodes"]["matchedArtifacts"], 1)

    @unittest.skipIf(os.name == "nt", "shell fixture")
    def test_kit_receipts_exclude_arguments_and_preserve_exit_status(self):
        skill = self.base / "scripts" / "demo"
        skill.parent.mkdir()
        skill.write_text("#!/bin/sh\nexit \"$1\"\n")
        skill.chmod(0o700)
        self.base.joinpath("registry.json").write_text('{"skills":[{"name":"demo"}]}')
        self.cli("demo", "0", "do-not-store", tool="kit/kit.py")
        self.cli("demo", "4", "do-not-store", tool="kit/kit.py", rc=4)
        data = self.cli("ls", "--json", tool="kit/kit.py")["skills"][0]
        self.assertEqual(data["executions30d"], {"returned": 2, "exitZero": 1})
        self.assertNotIn("do-not-store", Path(self.env["KIT_RECEIPTS"]).read_text())


    def test_ties_and_a_future_failure_leave_the_cached_window_consistent(self):
        self.propose()
        self.log("worker", [self.call(hours=24), self.call(hours=0), self.call(hours=-2, receipt="RUN exit=3")])
        opts = dict(stream_dirs=self.dirs, hours=24, cache_file=self.base / "cache.json",
                    episodes_file=self.base / "episodes.jsonl")
        first = evo.compute_stats(**opts, now_dt=self.now)
        later = self.now + dt.timedelta(hours=2)
        second = evo.compute_stats(**opts, now_dt=later)
        self.assertEqual((first["summary"]["totalCalls"], second["summary"]["totalCalls"]), (2, 2))
        self.assertEqual((first["summary"]["failedCalls"], second["summary"]["failedCalls"]), (0, 1))
        self.assertEqual(second, evo.compute_stats(**opts, now_dt=later, use_cache=False))

    def test_unscoped_proposal_does_not_pool_its_legacy_sample(self):
        self.propose(stream=None)
        for stream in self.dirs:
            self.log(stream, [self.call()])
            self.assertEqual(self.signals(stream)["pending_verdict_due:test-plan"]["actualCalls"], 1)
        m = self.signals()["pending_verdict_due:test-plan"]
        self.assertEqual((m["registeredStream"], m["actualCalls"], m["dueState"]), (False, 0, "awaiting_evidence"))

    def test_truncated_logs_unknowns_and_invalid_metrics_do_not_count(self):
        self.propose()
        self.log("worker", [self.call(receipt=x) for x in (" ", None, {}, False)]
                 + [self.call(receipt=None, failed=True), self.call(failed="false"), self.call()])
        result = self.cli("ledger", "evaluate", "--id", "test-plan", "--data-dir", self.base)
        metrics = result["metrics"]
        self.assertEqual((metrics["actualCalls"], metrics["failedCalls"], metrics["incomplete"]), (2, 1, 5))
        self.assertIsNone(result["measuredResult"])
        self.cli("ledger", "verdict", "--id", "test-plan", "--result", "pass", "--metrics-json", '{"n":NaN}', rc=2)

    def test_two_writers_cannot_commit_the_same_verdict(self):
        self.propose()
        self.log("worker", [self.call(), self.call()])
        args = [sys.executable, str(ROOT / "bin/evo"), "ledger", "evaluate", "--id", "test-plan",
                "--data-dir", str(self.base), "--record"]
        children = [subprocess.Popen(args, cwd=self.base, env=self.env, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL) for _ in range(4)]
        self.assertEqual(sorted(child.wait(timeout=20) for child in children), [0, 2, 2, 2])
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        self.assertEqual([r["event"] for r in rows], ["propose", "verdict"])

    def test_only_first_line_of_the_receipt_can_assert_a_result(self):
        obs = '{"kind":"observation","phase":"completed","outcome":"succeeded"}'
        self.assertEqual(evo.device_outcome("pet_cua_read", obs + "\n截图位置", False), "desktop.observed")
        self.assertEqual(evo.device_outcome("pet_cua_read", "quoted\n" + obs, False), "desktop.unknown")
        self.assertEqual(evo.device_outcome("other", obs, False), None)
        self.assertEqual(evo.device_outcome("cua_act", '{"dryRun":true,"ok":false}', True), "desktop.failed")

    def test_structured_minimized_preview_is_never_a_live_input(self):
        packet = json.dumps(dict(phase="planned", outcome="pending", ok=False, reason="window_minimized_dry_run"))
        self.assertEqual(evo.device_outcome("cua_act", packet, True), "desktop.planned")
        self.assertEqual(evo.device_outcome("cua_act", '{"phase":"failed","dryRun":true}', True), "desktop.failed")

    def test_a_retry_is_an_attempt_and_resets_old_evidence(self):
        events = [
            {"event": "dispatch", "target": "a"},
            {"event": "finish", "outcome": "failed", "artifactCheck": "matched", "kitUsed": ["build"]},
            {"event": "dispatch", "target": "b"},
            {"event": "finish", "outcome": "done", "artifactCheck": "missing"},
        ]
        path = self.base / "episodes.jsonl"
        path.write_text("".join(json.dumps({**e, "ts": self.ago(1), "taskId": "one"}) + "\n" for e in events))
        metrics = evo.compute_episode_stats(path, self.now - dt.timedelta(days=1))
        self.assertEqual([metrics[k] for k in ("total", "totalAttempts", "retryTasks", "failedAttempts",
                                               "matchedArtifacts", "withKitDeclared")], [1, 2, 1, 1, 0, 0])

    def test_device_dispatch_unknown_and_proxy_envelopes(self):
        for tool in ("cua_act", "coodock_use"):
            result = {"ok": False, "phase": "unknown", "outcome": "unknown"}
            self.assertTrue(evo.device_outcome(tool, json.dumps(result), True).endswith(".unknown"))
        envelope = {"tool": "coodock_use", "phase": "queued", "outcome": "pending",
                    "output": '{"phase":"completed","outcome":"succeeded"}'}
        for proxy in ("world_operator", "world_hot_change"):
            self.assertEqual(evo.device_outcome(proxy, json.dumps(envelope), False), "mobile.pending")
            self.assertIsNone(evo.device_outcome(proxy, json.dumps({"output": envelope}), False))
            self.assertIsNone(evo.device_outcome(proxy, json.dumps({**envelope, "tool": "other"}), False))
        self.assertEqual(evo.device_outcome("cua_act", envelope["output"], False), "desktop.unknown")
