#!/usr/bin/env python3
"""Isolated unittest suite for `kit` and `dispatch` delegation contract CLI."""
from __future__ import annotations

import contextlib
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

TOOLKIT_ROOT = Path(__file__).resolve().parent.parent
KIT_BIN = str(TOOLKIT_ROOT / "bin" / "kit")
DISPATCH_BIN = str(TOOLKIT_ROOT / "bin" / "dispatch")
DISPATCH_SCRIPT = str(TOOLKIT_ROOT / "kit" / "scripts" / "dispatch")


def load_dispatch_module():
    loader = importlib.machinery.SourceFileLoader("dispatch_under_test", DISPATCH_SCRIPT)
    spec = importlib.util.spec_from_loader("dispatch_under_test", loader)
    assert spec is not None
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def run_disp_with_workspace_service(
    in_wse: bool,
    *args: str,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run dispatch CLI in a subprocess with _workspace_service() stubbed hermetically."""
    wrapper = (
        "import importlib.machinery, importlib.util, sys\n"
        "from unittest import mock\n"
        "script_path, wse_flag, *argv = sys.argv[1:]\n"
        "loader = importlib.machinery.SourceFileLoader('dispatch_cli_under_test', script_path)\n"
        "spec = importlib.util.spec_from_loader('dispatch_cli_under_test', loader)\n"
        "mod = importlib.util.module_from_spec(spec)\n"
        "loader.exec_module(mod)\n"
        "with mock.patch.object(mod, '_workspace_service', return_value=(wse_flag == '1')):\n"
        "    sys.exit(mod.main(argv))\n"
    )
    return subprocess.run(
        [sys.executable, "-B", "-c", wrapper, DISPATCH_SCRIPT, "1" if in_wse else "0", *args],
        capture_output=True,
        text=True,
        timeout=30,
        env=env,
    )


def run_cli(bin_path: str, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    merged = dict(os.environ)
    if env:
        merged.update(env)
    return subprocess.run([bin_path, *args], capture_output=True, text=True, timeout=30, env=merged)


def wait_for_file_text(path: Path, needle: str, timeout: float = 5.0) -> str:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file():
            txt = path.read_text(encoding="utf-8", errors="replace")
            if needle in txt:
                return txt
        time.sleep(0.05)
    return path.read_text(encoding="utf-8", errors="replace") if path.is_file() else ""


class KitAndDispatchTest(unittest.TestCase):
    def test_kit_help_ls_and_mock_skill_test(self) -> None:
        r_help = run_cli(KIT_BIN, "--help")
        self.assertEqual(r_help.returncode, 0, r_help.stderr)
        self.assertIn("kit ls", r_help.stdout)
        self.assertIn("kit test", r_help.stdout)

        r_ls = run_cli(KIT_BIN, "ls", "--json", env={"EVO_DATA_DIR": "/nonexistent-evo-dir-for-test"})
        self.assertEqual(r_ls.returncode, 0, r_ls.stderr)
        ls_data = json.loads(r_ls.stdout)
        self.assertGreaterEqual(ls_data["count"], 1)
        self.assertTrue(any(s["name"] == "dispatch" and s["executable"] for s in ls_data["skills"]))

        r_dh = run_cli(KIT_BIN, "help", "dispatch")
        self.assertEqual(r_dh.returncode, 0, r_dh.stderr)
        self.assertIn("status", r_dh.stdout)

        with tempfile.TemporaryDirectory(prefix="kit-iso-") as td:
            tmp = Path(td)
            kit_home = tmp / "kit"
            scripts_dir = kit_home / "scripts"
            tests_dir = kit_home / "tests"
            scripts_dir.mkdir(parents=True)
            tests_dir.mkdir(parents=True)

            demo_skill = scripts_dir / "echo-check"
            demo_skill.write_text("#!/bin/sh\necho ECHO_SKILL_OK\n", encoding="utf-8")
            demo_skill.chmod(0o755)
            demo_test = tests_dir / "test_echo.py"
            demo_test.write_text("import sys\nprint('smoke ok')\nsys.exit(0)\n", encoding="utf-8")
            reg = kit_home / "registry.json"
            reg.write_text(
                json.dumps({
                    "schemaVersion": 1,
                    "skills": [{
                        "name": "echo-check",
                        "summary": "Demo isolated skill",
                        "sourceRun": "unit-test",
                        "createdAt": "2026-12-12T10:00:00+08:00",
                        "smokeTest": "tests/test_echo.py",
                    }],
                }),
                encoding="utf-8",
            )
            env = {"KIT_HOME": str(kit_home), "KIT_REGISTRY": str(reg), "KIT_SCRIPTS_DIR": str(scripts_dir), "EVO_BIN": "/nonexistent"}
            r_exec = run_cli(KIT_BIN, "echo-check", env=env)
            self.assertEqual(r_exec.returncode, 0, r_exec.stderr)
            self.assertIn("ECHO_SKILL_OK", r_exec.stdout)

            r_test = run_cli(KIT_BIN, "test", env=env)
            self.assertEqual(r_test.returncode, 0, r_test.stderr)
            self.assertIn("1 passed, 0 failed", r_test.stdout)

    def test_dispatch_dry_run_codex_subagent_history_and_preflight(self) -> None:
        r_help = run_cli(DISPATCH_BIN, "--help")
        self.assertEqual(r_help.returncode, 0, r_help.stderr)
        for token in ("status", "send", "steer", "cancel", "finish", "history"):
            self.assertIn(token, r_help.stdout)

        with tempfile.TemporaryDirectory(prefix="dispatch-unit-") as td:
            tmp = Path(td)
            ep_file = tmp / "episodes.jsonl"
            brief_file = tmp / "BRIEF.md"
            brief_file.write_text("# Synthetic Brief\nRun offline mock task.\n", encoding="utf-8")

            # Fake codex executable & fake subagent runner
            fake_codex = tmp / "fake-codex"
            fake_codex.write_text(
                "#!/usr/bin/env python3\n"
                "import json, os, sys\n"
                "if len(sys.argv) >= 2 and sys.argv[1] == '--version':\n"
                "    print('codex-cli 0.177.3-mock')\n"
                "    sys.exit(0)\n"
                "out_path = None\n"
                "for i, a in enumerate(sys.argv):\n"
                "    if a in ('-o', '--output-last-message') and i + 1 < len(sys.argv):\n"
                "        out_path = sys.argv[i + 1]\n"
                "stdin_txt = sys.stdin.read() if (sys.argv and sys.argv[-1] == '-') else ''\n"
                "payload = {\n"
                "    'argv': sys.argv[1:],\n"
                "    'cwd': os.getcwd(),\n"
                "    'stdin': stdin_txt,\n"
                "    'http_proxy': os.environ.get('HTTP_PROXY'),\n"
                "    'https_proxy': os.environ.get('HTTPS_PROXY'),\n"
                "}\n"
                "print(json.dumps(payload, ensure_ascii=False))\n"
                "if out_path:\n"
                "    with open(out_path, 'w', encoding='utf-8') as f:\n"
                "        f.write('FAKE_CODEX_DONE\\n')\n",
                encoding="utf-8",
            )
            fake_codex.chmod(fake_codex.stat().st_mode | stat.S_IXUSR)

            fake_subagent = tmp / "fake-subagent.py"
            fake_subagent.write_text(
                "import sys\nprint('SUBAGENT_OK', ' '.join(sys.argv[1:]))\n",
                encoding="utf-8",
            )

            fake_auth = tmp / "auth.json"
            fake_auth.write_text('{"secret_token": "NEVER_PRINT_THIS_VALUE"}', encoding="utf-8")

            # Mock control-plane HTTP server + mock peer-cli
            mock_state: dict[str, object] = {
                "peer_line": "status=idle task=idle epoch=10 hop=- round=- phase=idle phaseAge=5s unreadSteers=0",
                "status_code": 200,
                "status_body": {
                    "modelConnection": {"name": "llm-gateway", "model": "model-alpha-mock", "ready": True},
                    "loop": {"running": True, "paused": False, "phase": {"state": "idle"}},
                    "lastError": None,
                    "uptimeSec": 123,
                },
                "test_code": 200,
                "test_body": {"ok": True, "status": 200, "elapsedMs": 88, "model": "model-alpha-mock"},
                "probe_calls": 0,
            }

            class MockControlHandler(http.server.BaseHTTPRequestHandler):
                def log_message(self, fmt: str, *args: object) -> None:
                    return

                def do_GET(self) -> None:
                    if self.path == "/api/status":
                        code = int(mock_state["status_code"])  # type: ignore[arg-type]
                        body = json.dumps(mock_state["status_body"]).encode("utf-8")
                        self.send_response(code)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(body)
                    else:
                        self.send_response(404)
                        self.end_headers()

                def do_POST(self) -> None:
                    clen = int(self.headers.get("Content-Length", "0"))
                    if clen:
                        self.rfile.read(clen)
                    if self.path == "/api/providers/llm-gateway/test":
                        mock_state["probe_calls"] = int(mock_state["probe_calls"]) + 1  # type: ignore[arg-type]
                        code = int(mock_state["test_code"])  # type: ignore[arg-type]
                        body = json.dumps(mock_state["test_body"]).encode("utf-8")
                        self.send_response(code)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(body)
                    else:
                        self.send_response(404)
                        self.end_headers()

            srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockControlHandler)
            ctrl_port = srv.server_address[1]
            srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
            srv_thread.start()

            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s_dead:
                s_dead.bind(("127.0.0.1", 0))
                dead_port = s_dead.getsockname()[1]

            peer_state_file = tmp / "mock_peer_status.txt"
            peer_dispatch_log = tmp / "mock_peer_dispatch.log"
            fake_peer_cli = tmp / "fake-peer-cli"
            fake_peer_cli.write_text(
                "#!/usr/bin/env python3\n"
                "import sys\n"
                f"STATE = {str(peer_state_file)!r}\n"
                f"LOG = {str(peer_dispatch_log)!r}\n"
                "cmd = sys.argv[1] if len(sys.argv) > 1 else ''\n"
                "if cmd == 'status':\n"
                "    print(open(STATE, encoding='utf-8').read().strip())\n"
                "    sys.exit(0)\n"
                "if cmd in ('dispatch', 'steer', 'cancel'):\n"
                "    with open(LOG, 'a', encoding='utf-8') as f:\n"
                "        f.write(' '.join(sys.argv[1:]) + '\\n')\n"
                "    print(f'MOCK_{cmd.upper()}_OK')\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n",
                encoding="utf-8",
            )
            fake_peer_cli.chmod(fake_peer_cli.stat().st_mode | stat.S_IXUSR)
            peer_state_file.write_text(str(mock_state["peer_line"]), encoding="utf-8")

            targets_file = tmp / "targets.json"
            targets_file.write_text(
                json.dumps({
                    "schemaVersion": 1,
                    "peerCli": str(fake_peer_cli),
                    "runsRoot": str(tmp / "runs"),
                    "targets": {
                        "worker-a": {
                            "type": "peer",
                            "url": "http://127.0.0.1:17811",
                            "controlUrl": f"http://127.0.0.1:{ctrl_port}",
                            "tokenFile": str(tmp / "tok"),
                            "service": "mock-worker-a.service",
                        },
                        "worker-b": {
                            "type": "peer",
                            "url": "http://127.0.0.1:17812",
                            "controlUrl": f"http://127.0.0.1:{dead_port}",
                            "tokenFile": str(tmp / "tok"),
                            "service": "mock-worker-b.service",
                        },
                        "subagent": {
                            "type": "subagent",
                            "runner": sys.executable,
                            "script": str(fake_subagent),
                            "defaultModel": "pro",
                        },
                        "codex": {
                            "type": "codex",
                            "bin": str(fake_codex),
                            "authFile": str(fake_auth),
                            "sandbox": "workspace-write",
                            "defaultModel": "",
                            "proxyEnv": {
                                "HTTP_PROXY": "http://127.0.0.1:17890",
                                "HTTPS_PROXY": "http://127.0.0.1:17890",
                            },
                        },
                    },
                }),
                encoding="utf-8",
            )

            try:
                # 1. dry-run send for worker-a, worker-b, subagent, codex
                for target in ("worker-a", "worker-b", "subagent", "codex"):
                    extra = ["--model", "o3-mini"] if target == "codex" else []
                    r_dry = run_cli(
                        DISPATCH_BIN,
                        "send",
                        "--to", target,
                        "--task", f"fixture-test-{target}",
                        "--goal", "synthetic dry run",
                        "--brief", str(brief_file),
                        "--workdir", str(tmp / f"work-{target}"),
                        *extra,
                        "--dry-run",
                        "--targets-file", str(targets_file),
                        "--episodes-file", str(ep_file),
                        "--json",
                    )
                    self.assertEqual(r_dry.returncode, 0, f"{target} dry-run failed: {r_dry.stderr}")
                    d = json.loads(r_dry.stdout)
                    self.assertTrue(d["ok"] and d["dryRun"])
                    if target == "subagent":
                        self.assertIn("--no-wait", d["command"])
                        self.assertIn("--prompt-file", d["command"])
                    if target == "codex":
                        self.assertEqual(d["command"][1], "exec")
                        self.assertIn("-C", d["command"])
                        self.assertIn("-s", d["command"])
                        self.assertEqual(d["command"][-1], "-")
                        self.assertTrue(d["logPath"].endswith("codex-run.log"))
                self.assertFalse(ep_file.exists(), "dry-run must not write episodes.jsonl")

                # 2. status all + codex status (zero auth leak)
                r_pst = run_cli(DISPATCH_BIN, "status", "all", "--targets-file", str(targets_file))
                self.assertEqual(r_pst.returncode, 0, r_pst.stderr)
                self.assertIn("ctrl=ready | model=model-alpha-mock", r_pst.stdout)
                self.assertIn("ctrl=ERR(", r_pst.stdout)

                r_mst = run_cli(DISPATCH_BIN, "status", "codex", "--targets-file", str(targets_file), "--json")
                self.assertEqual(r_mst.returncode, 0, r_mst.stderr)
                self.assertNotIn("NEVER_PRINT_THIS_VALUE", r_mst.stdout)
                mst = json.loads(r_mst.stdout)["targets"]["codex"]
                self.assertTrue(mst["ok"] and mst["loggedIn"])
                self.assertEqual(mst["version"], "codex-cli 0.177.3-mock")

                # 3. End-to-end mock codex send + proxy passthrough (hermetic Popen fallback)
                codex_work = tmp / "codex-work"
                codex_ep = tmp / "codex-episodes.jsonl"
                codex_env = dict(os.environ)
                codex_env.update({
                    "HTTP_PROXY": "http://127.0.0.1:17890",
                    "HTTPS_PROXY": "http://127.0.0.1:17890",
                    "DISPATCH_CODEX_NO_SYSTEMD": "1",
                })
                r_csend = run_disp_with_workspace_service(
                    False,
                    "send",
                    "--to", "codex",
                    "--task", "fixture-mock-codex",
                    "--workdir", str(codex_work),
                    "--goal", "mock codex end-to-end",
                    "--brief", str(brief_file),
                    "--model", "gpt-5-codex",
                    "--targets-file", str(targets_file),
                    "--episodes-file", str(codex_ep),
                    "--json",
                    env=codex_env,
                )
                self.assertEqual(r_csend.returncode, 0, r_csend.stderr)
                csend = json.loads(r_csend.stdout)
                self.assertTrue(csend["ok"] and csend["pid"] > 0)
                self.assertNotIn("systemdUnit", csend)
                self.assertNotIn("systemdUnit", csend["event"])
                log_txt = wait_for_file_text(Path(csend["logPath"]), '"http_proxy"', timeout=5.0)
                json_lines = [ln for ln in log_txt.splitlines() if ln.startswith("{")]
                self.assertTrue(json_lines)
                mock_payload = json.loads(json_lines[-1])
                self.assertEqual(mock_payload["http_proxy"], "http://127.0.0.1:17890")
                self.assertIn("Run offline mock task.", mock_payload["stdin"])
                self.assertEqual(wait_for_file_text(Path(csend["lastMessagePath"]), "FAKE_CODEX_DONE", timeout=5.0).strip(), "FAKE_CODEX_DONE")

                # 4. End-to-end mock subagent send
                r_sub = run_cli(
                    DISPATCH_BIN,
                    "send",
                    "--to", "subagent",
                    "--task", "fixture-sub",
                    "--goal", "subagent run",
                    "--brief", str(brief_file),
                    "--targets-file", str(targets_file),
                    "--episodes-file", str(ep_file),
                    "--json",
                )
                self.assertEqual(r_sub.returncode, 0, r_sub.stderr)
                self.assertIn("SUBAGENT_OK", json.loads(r_sub.stdout)["stdout"])

                # 5. Peer preflight: PASS, BUSY (rc=3), dead control (rc=3), model_not_ready (rc=3), --probe-llm PASS & 504 fail (rc=3), --no-preflight
                pf_ep = tmp / "pf_episodes.jsonl"
                r_ok = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-ok", "--goal", "pf ok",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_ok.returncode, 0, r_ok.stderr or r_ok.stdout)
                d_ok = json.loads(r_ok.stdout)
                self.assertTrue(d_ok["ok"] and d_ok["preflight"]["ok"])
                self.assertEqual(d_ok["preflight"]["controlStatus"]["model"], "model-alpha-mock")

                peer_state_file.write_text(
                    "status=running task=fixture-other epoch=11 hop=1/10 round=2 phase=tools phaseAge=3s unreadSteers=0",
                    encoding="utf-8",
                )
                ep_before = pf_ep.read_text(encoding="utf-8")
                r_busy = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-busy", "--goal", "pf busy",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_busy.returncode, 3)
                d_busy = json.loads(r_busy.stdout)
                self.assertEqual(d_busy["preflight"]["reason"], "peer_busy")
                self.assertIn("worker-b", d_busy["preflight"]["fallbackTargets"])
                self.assertEqual(pf_ep.read_text(encoding="utf-8"), ep_before)

                peer_state_file.write_text(str(mock_state["peer_line"]), encoding="utf-8")
                r_dead = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-b", "--task", "fixture-pf-dead", "--goal", "pf dead",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_dead.returncode, 3)
                self.assertEqual(json.loads(r_dead.stdout)["preflight"]["reason"], "control_unreachable")

                mock_state["status_body"] = {
                    "modelConnection": {"name": "llm-gateway", "model": "model-alpha-mock", "ready": False},
                    "loop": {"running": True, "paused": False, "phase": {"state": "idle"}},
                }
                r_nr = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-notready", "--goal", "pf nr",
                    "--text", "hello", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_nr.returncode, 3)
                self.assertEqual(json.loads(r_nr.stdout)["preflight"]["reason"], "model_not_ready")

                mock_state["status_body"] = {
                    "modelConnection": {"name": "llm-gateway", "model": "model-alpha-mock", "ready": True},
                    "loop": {"running": True, "paused": False, "phase": {"state": "idle"}},
                }
                r_pl_ok = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-probe-ok", "--goal", "probe ok",
                    "--text", "hello", "--probe-llm", "--probe-timeout", "5",
                    "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_pl_ok.returncode, 0, r_pl_ok.stderr or r_pl_ok.stdout)
                self.assertTrue(json.loads(r_pl_ok.stdout)["preflight"]["llmProbe"]["ok"])

                mock_state["test_body"] = {"ok": False, "status": 504, "error": "Gateway 504 timeout"}
                r_pl_fail = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-a", "--task", "fixture-pf-probe-fail", "--goal", "probe fail",
                    "--text", "hello", "--probe-llm", "--probe-timeout", "5",
                    "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_pl_fail.returncode, 3)
                self.assertEqual(json.loads(r_pl_fail.stdout)["preflight"]["reason"], "llm_probe_failed")

                peer_state_file.write_text(
                    "status=running task=fixture-other epoch=11 hop=1/10 round=2 phase=tools phaseAge=3s unreadSteers=0",
                    encoding="utf-8",
                )
                r_bypass = run_cli(
                    DISPATCH_BIN,
                    "send", "--to", "worker-b", "--task", "fixture-pf-bypass", "--goal", "bypass",
                    "--text", "hello", "--no-preflight",
                    "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_bypass.returncode, 0, r_bypass.stderr or r_bypass.stdout)

                # 6. steer & cancel (dry-run and mock live)
                r_steer = run_cli(
                    DISPATCH_BIN, "steer", "--to", "worker-a", "--task", "fixture-pf-ok",
                    "--text", "check edge case", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_steer.returncode, 0, r_steer.stderr)
                r_can = run_cli(
                    DISPATCH_BIN, "cancel", "--to", "worker-b", "--task", "fixture-pf-bypass",
                    "--reason", "upstream 502", "--targets-file", str(targets_file), "--episodes-file", str(pf_ep), "--json",
                )
                self.assertEqual(r_can.returncode, 0, r_can.stderr)

                # 7. finish + multi-attempt history aggregation
                rep_file = tmp / "report.md"
                rep_file.write_text("# Report\n", encoding="utf-8")
                fin_ep = tmp / "fin_episodes.jsonl"
                r_fin = run_cli(
                    DISPATCH_BIN, "finish", "--task", "fixture-fin-1", "--outcome", "done",
                    "--target", "worker-a", "--report", str(rep_file), "--wall-sec", "123.4",
                    "--kit-used", "dispatch", "--episodes-file", str(fin_ep), "--json",
                )
                self.assertEqual(r_fin.returncode, 0, r_fin.stderr)
                self.assertTrue(json.loads(r_fin.stdout)["event"]["reportExists"])

                ep_retry = tmp / "episodes-retry.jsonl"
                retry_events = [
                    {"event": "dispatch", "ts": "2026-12-12T18:24:29+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                    {"event": "steer", "ts": "2026-12-12T19:16:18+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                    {"event": "cancel", "ts": "2026-12-12T19:43:29+08:00", "taskId": "task-sim-1", "target": "worker-b"},
                    {"event": "finish", "ts": "2026-12-12T19:43:29+08:00", "taskId": "task-sim-1", "target": "worker-b", "outcome": "cancelled", "wallSec": 4740.3},
                    {"event": "dispatch", "ts": "2026-12-12T20:13:24+08:00", "taskId": "task-sim-1", "target": "worker-a"},
                    {"event": "finish", "ts": "2026-12-12T20:39:29+08:00", "taskId": "task-sim-1", "target": "worker-a", "outcome": "done", "wallSec": 1565.8},
                    {"event": "dispatch", "ts": "2026-12-12T20:44:48+08:00", "taskId": "task-sim-2", "target": "worker-b"},
                    {"event": "cancel", "ts": "2026-12-12T20:50:43+08:00", "taskId": "task-sim-2", "target": "worker-b", "reason": "502"},
                    {"event": "dispatch", "ts": "2026-12-12T20:50:44+08:00", "taskId": "task-sim-2", "target": "worker-a"},
                    {"event": "finish", "ts": "2026-12-12T21:19:22+08:00", "taskId": "task-sim-2", "target": "worker-a", "outcome": "done", "wallSec": 1718.9},
                ]
                ep_retry.write_text("\n".join(json.dumps(e) for e in retry_events) + "\n", encoding="utf-8")
                r_both = run_cli(DISPATCH_BIN, "history", "--episodes-file", str(ep_retry), "--json")
                self.assertEqual(r_both.returncode, 0, r_both.stderr)
                by_id = {it["taskId"]: it for it in json.loads(r_both.stdout)["items"]}
                self.assertEqual(by_id["task-sim-1"]["wallSec"], 1565.8)
                self.assertEqual(by_id["task-sim-1"]["totalWallSec"], 6306.1)
                self.assertEqual(by_id["task-sim-1"]["attemptCount"], 2)
                self.assertEqual(by_id["task-sim-2"]["attempts"][0]["wallSec"], 355.0)
                self.assertEqual(by_id["task-sim-2"]["attempts"][0]["wallSecSource"], "inferred_cancel")
                self.assertEqual(by_id["task-sim-2"]["totalWallSec"], 2073.9)
            finally:
                srv.shutdown()
                srv.server_close()


class CodexSystemdDetachTest(unittest.TestCase):
    @staticmethod
    def _write_fake_codex(path: Path) -> None:
        path.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys\n"
            "if len(sys.argv) >= 2 and sys.argv[1] == '--version':\n"
            "    print('codex-cli 0.177.3-mock')\n"
            "    sys.exit(0)\n"
            "out_path = None\n"
            "for i, a in enumerate(sys.argv):\n"
            "    if a in ('-o', '--output-last-message') and i + 1 < len(sys.argv):\n"
            "        out_path = sys.argv[i + 1]\n"
            "stdin_txt = sys.stdin.read() if (sys.argv and sys.argv[-1] == '-') else ''\n"
            "payload = {\n"
            "    'argv': sys.argv[1:],\n"
            "    'cwd': os.getcwd(),\n"
            "    'stdin': stdin_txt,\n"
            "    'http_proxy': os.environ.get('HTTP_PROXY'),\n"
            "    'https_proxy': os.environ.get('HTTPS_PROXY'),\n"
            "    'no_proxy': os.environ.get('NO_PROXY'),\n"
            "    'codex_home': os.environ.get('CODEX_HOME'),\n"
            "}\n"
            "print(json.dumps(payload, ensure_ascii=False))\n"
            "print('FAKE_STDERR_LINE', file=sys.stderr)\n"
            "if out_path:\n"
            "    with open(out_path, 'w', encoding='utf-8') as f:\n"
            "        f.write('MOCK_CODEX_DONE\\n')\n",
            encoding="utf-8",
        )
        path.chmod(0o755)

    @staticmethod
    def _write_codex_targets(path: Path, fake_codex: Path, tmp: Path) -> None:
        fake_auth = tmp / "auth.json"
        if not fake_auth.exists():
            fake_auth.write_text('{"secret_token": "NEVER_PRINT_THIS_VALUE"}', encoding="utf-8")
        path.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "runsRoot": str(tmp / "runs"),
                    "targets": {
                        "codex": {
                            "type": "codex",
                            "bin": str(fake_codex),
                            "authFile": str(fake_auth),
                            "sandbox": "workspace-write",
                            "defaultModel": "",
                            "proxyEnv": {
                                "HTTP_PROXY": "http://127.0.0.1:17890",
                                "HTTPS_PROXY": "http://127.0.0.1:17890",
                                "NO_PROXY": "127.0.0.1,localhost",
                            },
                        }
                    },
                }
            ),
            encoding="utf-8",
        )

    @staticmethod
    def _write_fake_systemctl(
        path: Path,
        *,
        probe_rc: int = 0,
        probe_err: str = "",
        show_out: str = "42424\n0\n",
        show_rc: int = 0,
        log_path: Path | None = None,
    ) -> None:
        path.write_text(
            f"#!{sys.executable}\n"
            "import json, sys\n"
            f"LOG = {str(log_path)!r} if {log_path is not None!r} else None\n"
            "if LOG:\n"
            "    with open(LOG, 'a', encoding='utf-8') as f:\n"
            "        f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            "args = sys.argv[1:]\n"
            "if '--property=Version' in args:\n"
            f"    if {probe_rc!r} != 0:\n"
            f"        sys.stderr.write({probe_err!r} + '\\n')\n"
            f"    sys.exit({probe_rc!r})\n"
            "if 'show' in args:\n"
            f"    sys.stdout.write({show_out!r})\n"
            f"    sys.exit({show_rc!r})\n"
            "sys.exit(0)\n",
            encoding="utf-8",
        )
        path.chmod(0o755)

    @staticmethod
    def _write_fake_systemd_run(
        path: Path,
        *,
        record_path: Path,
        rc: int = 0,
        stderr: str = "",
        exec_cmd: bool = True,
    ) -> None:
        path.write_text(
            f"#!{sys.executable}\n"
            "import json, os, subprocess, sys\n"
            f"REC = {str(record_path)!r}\n"
            "args = sys.argv[1:]\n"
            "with open(REC, 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'argv': args}, ensure_ascii=False) + '\\n')\n"
            f"if {rc!r} != 0:\n"
            f"    sys.stderr.write({stderr!r} + '\\n')\n"
            f"    sys.exit({rc!r})\n"
            f"if not {exec_cmd!r}:\n"
            "    sys.exit(0)\n"
            "sep = args.index('--')\n"
            "opts = args[:sep]\n"
            "cmd = args[sep + 1:]\n"
            "cwd = None\n"
            "stdin_path = None\n"
            "stdout_path = None\n"
            "stderr_path = None\n"
            "unit_env = {'PATH': os.environ.get('PATH', '')}\n"
            "i = 0\n"
            "while i < len(opts):\n"
            "    tok = opts[i]\n"
            "    if tok.startswith('--working-directory='):\n"
            "        cwd = tok.split('=', 1)[1]\n"
            "    elif tok.startswith('--setenv='):\n"
            "        k, _, v = tok.split('=', 1)[1].partition('=')\n"
            "        unit_env[k] = v or os.environ[k]\n"
            "    elif tok == '-p' and i + 1 < len(opts):\n"
            "        i += 1\n"
            "        prop = opts[i]\n"
            "        if prop.startswith('StandardInput=file:'):\n"
            "            stdin_path = prop.split('file:', 1)[1]\n"
            "        elif prop == 'StandardInput=null':\n"
            "            stdin_path = None\n"
            "        elif prop.startswith('StandardOutput=append:'):\n"
            "            stdout_path = prop.split('append:', 1)[1]\n"
            "        elif prop.startswith('StandardError=append:'):\n"
            "            stderr_path = prop.split('append:', 1)[1]\n"
            "    i += 1\n"
            "in_fh = open(stdin_path, 'rb') if stdin_path else subprocess.DEVNULL\n"
            "out_fh = open(stdout_path, 'ab') if stdout_path else subprocess.DEVNULL\n"
            "err_fh = out_fh if stderr_path == stdout_path else (open(stderr_path, 'ab') if stderr_path else subprocess.DEVNULL)\n"
            "try:\n"
            "    subprocess.run(cmd, cwd=cwd, stdin=in_fh, stdout=out_fh, stderr=err_fh, env=unit_env, check=False)\n"
            "finally:\n"
            "    if stdin_path:\n"
            "        in_fh.close()\n"
            "    if stdout_path:\n"
            "        out_fh.close()\n"
            "    if stderr_path and stderr_path != stdout_path:\n"
            "        err_fh.close()\n"
            "sys.exit(0)\n",
            encoding="utf-8",
        )
        path.chmod(0o755)

    def test_sanitize_codex_systemd_unit(self) -> None:
        mod = load_dispatch_module()
        unit = mod.sanitize_codex_systemd_unit("DEMO_task-01", suffix="20261230000000-abc123")
        self.assertEqual(unit, "cortico-codex-demo-task-01-20261230000000-abc123.service")

        messy = mod.sanitize_codex_systemd_unit("  //Foo@Bar:Baz..测试///  ", suffix="s1.service")
        self.assertEqual(messy, "cortico-codex-foo-bar-baz-s1.service")

        empty = mod.sanitize_codex_systemd_unit("///   测试", suffix="s2")
        self.assertEqual(empty, "cortico-codex-task-s2.service")

        no_suffix = mod.sanitize_codex_systemd_unit("fixture-plain", suffix="")
        self.assertEqual(no_suffix, "cortico-codex-fixture-plain.service")

        custom_prefix = mod.sanitize_codex_systemd_unit("demo", suffix="s3", prefix="My_Custom@Prefix")
        self.assertEqual(custom_prefix, "my-custom-prefix-demo-s3.service")

        empty_prefix = mod.sanitize_codex_systemd_unit("demo", suffix="s4", prefix="!!!")
        self.assertEqual(empty_prefix, "cortico-codex-demo-s4.service")

        long_unit = mod.sanitize_codex_systemd_unit("a" * 400, suffix="20261230000000-abcdef")
        self.assertLessEqual(len(long_unit), 200)
        self.assertTrue(long_unit.endswith("-20261230000000-abcdef.service"), long_unit)

        u1 = mod.sanitize_codex_systemd_unit("fixture-uniq")
        u2 = mod.sanitize_codex_systemd_unit("fixture-uniq")
        self.assertNotEqual(u1, u2)
        for u in (unit, messy, empty, no_suffix, custom_prefix, empty_prefix, long_unit, u1, u2):
            self.assertRegex(u, r"^[a-z0-9][a-z0-9-]*\.service$")

    def test_build_codex_systemd_cmd_and_env_toggle(self) -> None:
        mod = load_dispatch_module()
        with tempfile.TemporaryDirectory(prefix="sd-cmd-") as td:
            wd = Path(td) / "sub" / "work"
            log_p = wd / "codex-run.log"
            stdin_p = wd / "codex-prompt.txt"
            env = {
                "HTTP_PROXY": "http://fixture.invalid:7890",
                "HTTPS_PROXY": "http://127.0.0.1:17890",
                "NO_PROXY": "",
                "CODEX_HOME": str(Path(td) / "codex-home"),
                "PATH": "/custom/bin:/usr/bin",
                "UNRELATED_SECRET": "MUST_NOT_FORWARD",
            }
            sd_cmd = mod.build_codex_systemd_cmd(
                systemd_run_bin="/usr/bin/systemd-run",
                unit_name="cortico-codex-test-s1.service",
                task_id="-weird-task",
                workdir=os.path.relpath(wd),
                cmd=["/bin/codex", "exec", "-"],
                log_path=log_p,
                prompt_stdin_path=stdin_p,
                codex_env=env,
            )
            sep = sd_cmd.index("--")
            opts = sd_cmd[:sep]
            self.assertEqual(sd_cmd[sep + 1 :], ["/bin/codex", "exec", "-"])
            self.assertIn("--user", opts)
            self.assertIn("--unit=cortico-codex-test-s1.service", opts)
            self.assertIn("--collect", opts)
            self.assertIn("--service-type=exec", opts)
            self.assertIn("--expand-environment=no", opts)
            self.assertIn("--quiet", opts)
            self.assertIn("--description=kit dispatch codex", opts)
            self.assertIn("--property=UMask=0077", opts)
            self.assertIn(f"--working-directory={os.path.abspath(wd)}", opts)
            self.assertIn(f"StandardInput=file:{os.path.abspath(stdin_p)}", opts)
            self.assertIn(f"StandardOutput=append:{os.path.abspath(log_p)}", opts)
            self.assertIn(f"StandardError=append:{os.path.abspath(log_p)}", opts)
            self.assertIn("--setenv=HTTP_PROXY", opts)
            self.assertFalse(any("fixture.invalid" in tok for tok in opts))
            self.assertIn("--setenv=HTTPS_PROXY", opts)
            self.assertIn("--setenv=CODEX_HOME", opts)
            self.assertIn("--setenv=PATH", opts)
            self.assertFalse(any("NO_PROXY" in tok for tok in opts))
            self.assertFalse(any("UNRELATED_SECRET" in tok for tok in opts))

            sd_null = mod.build_codex_systemd_cmd(
                systemd_run_bin="/usr/bin/systemd-run",
                unit_name="cortico-codex-null-s1.service",
                task_id="fixture-null",
                workdir=str(wd),
                cmd=["/bin/codex", "exec", "hi"],
                log_path=log_p,
                prompt_stdin_path=None,
                codex_env={"HTTP_PROXY": "http://127.0.0.1:17890"},
            )
            self.assertIn("StandardInput=null", sd_null)
            self.assertFalse(any("CODEX_HOME" in tok for tok in sd_null))

        for truthy in ("1", "true", "TRUE", "yes", "on"):
            with self.subTest(val=truthy), mock.patch.dict(os.environ, {"DISPATCH_CODEX_NO_SYSTEMD": truthy}):
                self.assertTrue(mod._is_codex_systemd_disabled())
        for falsy in ("", "0", "false", "no", "off"):
            with self.subTest(val=falsy), mock.patch.dict(os.environ, {"DISPATCH_CODEX_NO_SYSTEMD": falsy}):
                self.assertFalse(mod._is_codex_systemd_disabled())

    def test_check_codex_systemd_available(self) -> None:
        mod = load_dispatch_module()
        with mock.patch.dict(os.environ, {"DISPATCH_CODEX_NO_SYSTEMD": "1"}):
            self.assertEqual(mod._check_codex_systemd_available(), (None, None, "disabled_by_env"))

        with mock.patch.dict(os.environ, {"DISPATCH_CODEX_NO_SYSTEMD": "0"}):
            with mock.patch.object(mod.shutil, "which", return_value=None):
                self.assertEqual(mod._check_codex_systemd_available(), (None, None, "systemd_run_not_found"))

            def _only_systemd_run(name: str) -> str | None:
                return "/usr/bin/systemd-run" if name == "systemd-run" else None

            with mock.patch.object(mod.shutil, "which", side_effect=_only_systemd_run):
                self.assertEqual(mod._check_codex_systemd_available(), (None, None, "systemctl_not_found"))

            def _both(name: str) -> str | None:
                return f"/usr/bin/{name}"

            with mock.patch.object(mod.shutil, "which", side_effect=_both), mock.patch.object(
                mod.subprocess, "run", side_effect=OSError("probe failed")
            ):
                self.assertEqual(
                    mod._check_codex_systemd_available(),
                    (None, None, "user_systemd_probe_error:OSError"),
                )

            with mock.patch.object(mod.shutil, "which", side_effect=_both), mock.patch.object(
                mod.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "no bus")
            ):
                self.assertEqual(
                    mod._check_codex_systemd_available(),
                    (None, None, "user_systemd_unreachable:exit=1"),
                )

            with mock.patch.object(mod.shutil, "which", side_effect=_both), mock.patch.object(
                mod.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "255\n", "")
            ):
                self.assertEqual(
                    mod._check_codex_systemd_available(),
                    ("/usr/bin/systemd-run", "/usr/bin/systemctl", None),
                )

    def test_query_systemd_unit_pid(self) -> None:
        mod = load_dispatch_module()
        cases = [
            (subprocess.CompletedProcess([], 0, "4242\n0\n", ""), 4242),
            (subprocess.CompletedProcess([], 0, "0\n5555\n", ""), 5555),
            (subprocess.CompletedProcess([], 0, "0\n0\n", ""), None),
            (subprocess.CompletedProcess([], 1, "", "not found"), None),
        ]
        for proc_res, expected in cases:
            with self.subTest(out=proc_res.stdout, rc=proc_res.returncode), mock.patch.object(
                mod.subprocess, "run", return_value=proc_res
            ):
                self.assertEqual(mod._query_systemd_unit_pid("/usr/bin/systemctl", "u.service"), expected)
        with mock.patch.object(mod.subprocess, "run", side_effect=OSError("boom")):
            self.assertIsNone(mod._query_systemd_unit_pid("/usr/bin/systemctl", "u.service"))

    def test_codex_send_systemd_run_launch_json_text_and_fast_exit(self) -> None:
        with tempfile.TemporaryDirectory(prefix="sd-launch-") as td:
            tmp = Path(td)
            fake_bin = tmp / "fake-bin"
            fake_bin.mkdir()
            sd_record = tmp / "sd-record.jsonl"
            sc_log = tmp / "sc-calls.jsonl"
            fake_codex = tmp / "fake-codex"
            self._write_fake_codex(fake_codex)
            self._write_fake_systemd_run(fake_bin / "systemd-run", record_path=sd_record, exec_cmd=True)
            self._write_fake_systemctl(fake_bin / "systemctl", show_out="42424\n0\n", log_path=sc_log)
            targets = tmp / "targets.json"
            self._write_codex_targets(targets, fake_codex, tmp)
            brief = tmp / "brief.md"
            brief.write_text("# Fixture Brief\nExecute offline codex task.\n", encoding="utf-8")
            ep = tmp / "episodes.jsonl"
            codex_home = tmp / "custom-codex-home"

            env = dict(os.environ)
            env.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env.pop("NO_PROXY", None)
            env.pop("no_proxy", None)
            env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
            env["CODEX_HOME"] = str(codex_home)
            env["HTTP_PROXY"] = "http://127.0.0.1:17891"
            env["HTTPS_PROXY"] = "http://127.0.0.1:17891"

            # 1. --brief + --text combined stdin, JSON output
            wd_brief = tmp / "work-brief"
            r_j = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "FIXTURE_SD/Brief",
                "--goal", "systemd json test", "--text", "PREAMBLE_TEXT",
                "--brief", str(brief), "--workdir", str(wd_brief),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env,
            )
            self.assertEqual(r_j.returncode, 0, r_j.stderr or r_j.stdout)
            d = json.loads(r_j.stdout)
            self.assertTrue(d["ok"])
            self.assertEqual(d["pid"], 42424)
            unit = d["systemdUnit"]
            self.assertRegex(unit, r"^cortico-codex-fixture-sd-brief-[0-9]{14}-[0-9a-f]{6}\.service$")
            self.assertEqual(d["event"]["systemdUnit"], unit)
            self.assertEqual(d["event"]["pid"], 42424)

            sd_calls = [json.loads(ln) for ln in sd_record.read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(len(sd_calls), 1)
            sd_argv = sd_calls[0]["argv"]
            self.assertIn("--user", sd_argv)
            self.assertIn(f"--unit={unit}", sd_argv)
            self.assertIn("--service-type=exec", sd_argv)
            self.assertIn("--expand-environment=no", sd_argv)
            self.assertIn("--quiet", sd_argv)
            self.assertIn("--property=UMask=0077", sd_argv)
            self.assertIn(f"--working-directory={wd_brief}", sd_argv)
            self.assertIn("--setenv=CODEX_HOME", sd_argv)
            self.assertIn("--setenv=HTTP_PROXY", sd_argv)
            self.assertIn("--setenv=NO_PROXY", sd_argv)
            self.assertIn(f"StandardInput=file:{wd_brief / 'codex-prompt.txt'}", sd_argv)
            self.assertIn(f"StandardOutput=append:{wd_brief / 'codex-run.log'}", sd_argv)
            self.assertIn(f"StandardError=append:{wd_brief / 'codex-run.log'}", sd_argv)

            log_txt = (wd_brief / "codex-run.log").read_text(encoding="utf-8")
            self.assertEqual(log_txt.count("=== dispatch codex task=FIXTURE_SD/Brief"), 1)
            self.assertIn("FAKE_STDERR_LINE", log_txt)
            payload = json.loads([ln for ln in log_txt.splitlines() if ln.startswith("{")][-1])
            self.assertEqual(payload["cwd"], str(wd_brief))
            self.assertEqual(payload["http_proxy"], "http://127.0.0.1:17891")
            self.assertEqual(payload["https_proxy"], "http://127.0.0.1:17891")
            self.assertEqual(payload["no_proxy"], "127.0.0.1,localhost")
            self.assertEqual(payload["codex_home"], str(codex_home))
            self.assertIn("PREAMBLE_TEXT", payload["stdin"])
            self.assertIn("Execute offline codex task.", payload["stdin"])
            self.assertEqual((wd_brief / "codex-last-message.txt").read_text(encoding="utf-8").strip(), "MOCK_CODEX_DONE")

            ep_events = [json.loads(ln) for ln in ep.read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(len(ep_events), 1)
            self.assertEqual(ep_events[0]["systemdUnit"], unit)
            self.assertEqual(ep_events[0]["pid"], 42424)

            # 2. Goal-only (no stdin file), text output with pid + unit
            wd_goal = tmp / "work-goal"
            r_t = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-sd-goal",
                "--goal", "goal only systemd", "--workdir", str(wd_goal),
                "--targets-file", str(targets), "--episodes-file", str(ep),
                env=env,
            )
            self.assertEqual(r_t.returncode, 0, r_t.stderr or r_t.stdout)
            self.assertIn("DISPATCHED fixture-sd-goal -> codex (pid=42424, unit=cortico-codex-fixture-sd-goal-", r_t.stdout)
            self.assertIn(f"log={wd_goal / 'codex-run.log'})", r_t.stdout)

            # 3. Fast exit where systemctl show reports 0 -> pid=None, unit recorded, clean text output
            self._write_fake_systemctl(fake_bin / "systemctl", show_out="0\n0\n")
            wd_fast = tmp / "work-fast"
            r_fast = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-sd-fast",
                "--goal", "fast exit", "--workdir", str(wd_fast),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env,
            )
            self.assertEqual(r_fast.returncode, 0, r_fast.stderr or r_fast.stdout)
            d_fast = json.loads(r_fast.stdout)
            self.assertIsNone(d_fast["pid"])
            self.assertIsNone(d_fast["event"]["pid"])
            self.assertIn("cortico-codex-fixture-sd-fast-", d_fast["systemdUnit"])

            r_fast_t = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-sd-fast-txt",
                "--goal", "fast exit text", "--workdir", str(tmp / "work-fast-txt"),
                "--targets-file", str(targets), "--episodes-file", str(ep),
                env=env,
            )
            self.assertEqual(r_fast_t.returncode, 0, r_fast_t.stderr or r_fast_t.stdout)
            self.assertIn("DISPATCHED fixture-sd-fast-txt -> codex (unit=cortico-codex-fixture-sd-fast-txt-", r_fast_t.stdout)
            self.assertNotIn("pid=None", r_fast_t.stdout)

    def test_codex_send_fallback_to_popen_cases(self) -> None:
        mod = load_dispatch_module()
        with tempfile.TemporaryDirectory(prefix="sd-fb-") as td:
            tmp = Path(td)
            fake_codex = tmp / "fake-codex"
            self._write_fake_codex(fake_codex)
            targets = tmp / "targets.json"
            self._write_codex_targets(targets, fake_codex, tmp)
            brief = tmp / "brief.md"
            brief.write_text("# Fallback Brief\n", encoding="utf-8")
            ep = tmp / "episodes.jsonl"

            def assert_popen_ok(proc: subprocess.CompletedProcess[str], wd: Path, task: str, *, expect_warn: bool) -> None:
                self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
                if expect_warn:
                    self.assertIn("falling back to subprocess.Popen", proc.stderr)
                else:
                    self.assertNotIn("falling back to subprocess.Popen", proc.stderr)
                data = json.loads(proc.stdout)
                self.assertTrue(data["ok"])
                self.assertIsInstance(data["pid"], int)
                self.assertGreater(data["pid"], 0)
                self.assertNotIn("systemdUnit", data)
                self.assertNotIn("systemdUnit", data["event"])
                log_txt = wait_for_file_text(wd / "codex-run.log", "FAKE_STDERR_LINE", timeout=5.0)
                self.assertEqual(log_txt.count(f"=== dispatch codex task={task}"), 1)
                self.assertIn("MOCK_CODEX_DONE", wait_for_file_text(wd / "codex-last-message.txt", "MOCK_CODEX_DONE", timeout=5.0))

            # A. Disabled via DISPATCH_CODEX_NO_SYSTEMD=1 (silent Popen, text & JSON backward compat)
            bin_a = tmp / "bin-a"
            bin_a.mkdir()
            rec_a = tmp / "rec-a.jsonl"
            self._write_fake_systemd_run(bin_a / "systemd-run", record_path=rec_a)
            self._write_fake_systemctl(bin_a / "systemctl")
            env_a = dict(os.environ)
            env_a["PATH"] = f"{bin_a}:{env_a.get('PATH', '')}"
            env_a["DISPATCH_CODEX_NO_SYSTEMD"] = "1"
            wd_a = tmp / "wd-a"
            r_a = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-fb-env",
                "--goal", "disabled", "--brief", str(brief), "--workdir", str(wd_a),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_a,
            )
            assert_popen_ok(r_a, wd_a, "fixture-fb-env", expect_warn=False)
            self.assertFalse(rec_a.exists())

            r_a_txt = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-fb-env-txt",
                "--goal", "disabled text", "--workdir", str(tmp / "wd-a-txt"),
                "--targets-file", str(targets), "--episodes-file", str(ep),
                env=env_a,
            )
            self.assertEqual(r_a_txt.returncode, 0, r_a_txt.stderr or r_a_txt.stdout)
            self.assertRegex(r_a_txt.stdout.strip(), r"^DISPATCHED fixture-fb-env-txt -> codex \(pid=\d+, log=.+codex-run\.log\)$")

            # B. systemd-run missing from PATH
            bin_empty = tmp / "bin-empty"
            bin_empty.mkdir()
            env_b = dict(os.environ)
            env_b.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env_b["PATH"] = str(bin_empty)
            wd_b = tmp / "wd-b"
            r_b = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-fb-missing",
                "--goal", "missing", "--brief", str(brief), "--workdir", str(wd_b),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_b,
            )
            assert_popen_ok(r_b, wd_b, "fixture-fb-missing", expect_warn=True)
            self.assertIn("systemd_run_not_found", r_b.stderr)

            # C. user systemd unreachable
            bin_c = tmp / "bin-c"
            bin_c.mkdir()
            rec_c = tmp / "rec-c.jsonl"
            self._write_fake_systemd_run(bin_c / "systemd-run", record_path=rec_c)
            self._write_fake_systemctl(bin_c / "systemctl", probe_rc=1, probe_err="Failed to connect to bus")
            env_c = dict(os.environ)
            env_c.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env_c["PATH"] = f"{bin_c}:{env_c.get('PATH', '')}"
            wd_c = tmp / "wd-c"
            r_c = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-fb-bus",
                "--goal", "unreachable", "--brief", str(brief), "--workdir", str(wd_c),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_c,
            )
            assert_popen_ok(r_c, wd_c, "fixture-fb-bus", expect_warn=True)
            self.assertIn("user_systemd_unreachable", r_c.stderr)
            self.assertFalse(rec_c.exists())

            # D. systemd-run exits non-zero with deterministic refusal
            bin_d = tmp / "bin-d"
            bin_d.mkdir()
            rec_d = tmp / "rec-d.jsonl"
            self._write_fake_systemd_run(bin_d / "systemd-run", record_path=rec_d, rc=1, stderr="Failed to start transient unit")
            self._write_fake_systemctl(bin_d / "systemctl")
            env_d = dict(os.environ)
            env_d.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env_d["PATH"] = f"{bin_d}:{env_d.get('PATH', '')}"
            wd_d = tmp / "wd-d"
            r_d = run_disp_with_workspace_service(
                False,
                "send", "--to", "codex", "--task", "fixture-fb-rc1",
                "--goal", "run failed", "--brief", str(brief), "--workdir", str(wd_d),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_d,
            )
            assert_popen_ok(r_d, wd_d, "fixture-fb-rc1", expect_warn=True)
            self.assertIn("systemd_run_failed", r_d.stderr)
            self.assertTrue(rec_d.exists())

            # E. OSError spawning systemd-run falls back cleanly to Popen
            wd_e = tmp / "wd-e-oserror"
            wd_e.mkdir()
            log_e = wd_e / "codex-run.log"
            fake_proc = mock.Mock(pid=98765)
            with mock.patch.object(
                mod, "_workspace_service", return_value=False
            ), mock.patch.object(
                mod, "_check_codex_systemd_available", return_value=("/usr/bin/systemd-run", "/usr/bin/systemctl", None)
            ), mock.patch.object(
                mod.subprocess, "run", side_effect=OSError("exec failed")
            ), mock.patch.object(
                mod.subprocess, "Popen", return_value=fake_proc
            ) as m_popen:
                pid, unit = mod._launch_codex_detached(
                    task_id="fixture-exc",
                    cmd=[str(fake_codex), "exec", "hi"],
                    workdir=str(wd_e),
                    log_path=log_e,
                    prompt_stdin_path=None,
                    codex_env={"HTTP_PROXY": "http://127.0.0.1:17890"},
                    ts_now="2026-12-30T00:00:00+08:00",
                )
            self.assertEqual(pid, 98765)
            self.assertIsNone(unit)
            m_popen.assert_called_once()
            self.assertEqual(log_e.read_text(encoding="utf-8").count("=== dispatch codex task=fixture-exc"), 1)

            # F. Uncertain launch (timeout / ambiguous failure): adopt live PID or fail closed without Popen
            wd_f = tmp / "wd-f-uncertain"
            wd_f.mkdir()
            log_f = wd_f / "codex-run.log"
            with mock.patch.object(
                mod, "_workspace_service", return_value=False
            ), mock.patch.object(
                mod, "_check_codex_systemd_available", return_value=("/usr/bin/systemd-run", "/usr/bin/systemctl", None)
            ), mock.patch.object(
                mod.subprocess, "run", side_effect=subprocess.TimeoutExpired(["systemd-run"], 10)
            ), mock.patch.object(
                mod, "_query_systemd_unit_pid", return_value=77777
            ), mock.patch.object(
                mod.subprocess, "Popen"
            ) as m_popen_f1:
                pid_f, unit_f = mod._launch_codex_detached(
                    task_id="fixture-uncertain-ok",
                    cmd=[str(fake_codex), "exec", "hi"],
                    workdir=str(wd_f),
                    log_path=log_f,
                    prompt_stdin_path=None,
                    codex_env={"HTTP_PROXY": "http://127.0.0.1:17890"},
                    ts_now="2026-12-30T00:00:00+08:00",
                )
            self.assertEqual(pid_f, 77777)
            self.assertIsNotNone(unit_f)
            m_popen_f1.assert_not_called()

            with mock.patch.object(
                mod, "_workspace_service", return_value=False
            ), mock.patch.object(
                mod, "_check_codex_systemd_available", return_value=("/usr/bin/systemd-run", "/usr/bin/systemctl", None)
            ), mock.patch.object(
                mod.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"", b"connection timed out")
            ), mock.patch.object(
                mod, "_query_systemd_unit_pid", return_value=None
            ), mock.patch.object(
                mod.subprocess, "Popen"
            ) as m_popen_f2, self.assertRaises(RuntimeError) as cm_f2:
                mod._launch_codex_detached(
                    task_id="fixture-uncertain-fail",
                    cmd=[str(fake_codex), "exec", "hi"],
                    workdir=str(wd_f),
                    log_path=log_f,
                    prompt_stdin_path=None,
                    codex_env={"HTTP_PROXY": "http://127.0.0.1:17890"},
                    ts_now="2026-12-30T00:00:00+08:00",
                )
            self.assertIn("codex launch unconfirmed for cortico-codex-fixture-uncertain-fail-", str(cm_f2.exception))
            m_popen_f2.assert_not_called()

    def test_workspace_service_cgroup_parsing(self) -> None:
        mod = load_dispatch_module()
        # Avoid literal "@" + domain-like suffix in fixture strings so privacy_audit email rule stays clean.
        user_unit = "user" + "@" + "1000.service"
        cases: list[tuple[str | Exception, bool]] = [
            # Positive matches (cgroup v2, child cgroup, root, v1 multi-line, dots/underscores)
            (f"0::/user.slice/user-1000.slice/{user_unit}/app.slice/wse-abc123.service\n", True),
            (f"0::/user.slice/user-1000.slice/{user_unit}/wse-run-42.service/worker\n", True),
            ("0::/wse-foo.service", True),
            ("12:pids:/user.slice/user-1000.slice\n1:name=systemd:/user.slice/wse-job-9.service\n", True),
            ("0::/system.slice/wse-123_abc.456.service/sub\n", True),
            # Negative matches
            (f"0::/user.slice/user-1000.slice/{user_unit}/app.slice/app-desktop-35067.scope\n", False),
            (f"0::/user.slice/user-1000.slice/{user_unit}/cortico-worker-main.service\n", False),
            ("0::/user.slice/wse-abc123.scope\n", False),
            ("0::/user.slice/my-wse-abc123.service\n", False),
            ("0::/user.slice/wse-abc123.service.bak\n", False),
            ("0::/user.slice/wse-.service\n", False),
            ("", False),
            # Read errors fail closed to False
            (FileNotFoundError("no cgroup"), False),
            (PermissionError("denied"), False),
            (OSError("io error"), False),
        ]
        for payload, expected in cases:
            with self.subTest(payload=payload):
                def _fake_read_text(path_obj: Path, *_args: object, _p: str | Exception = payload, **_kwargs: object) -> str:
                    self.assertEqual(path_obj, Path("/proc/self/cgroup"))
                    if isinstance(_p, Exception):
                        raise _p
                    return _p

                with mock.patch.object(Path, "read_text", new=_fake_read_text):
                    self.assertIs(mod._workspace_service(), expected)

    def test_codex_workspace_run_rejects_popen_fallback(self) -> None:
        mod = load_dispatch_module()
        with tempfile.TemporaryDirectory(prefix="sd-wse-") as td:
            tmp = Path(td)
            fake_codex = tmp / "fake-codex"
            self._write_fake_codex(fake_codex)
            targets = tmp / "targets.json"
            self._write_codex_targets(targets, fake_codex, tmp)
            brief = tmp / "brief.md"
            brief.write_text("# Workspace Guard Brief\n", encoding="utf-8")
            ep = tmp / "episodes.jsonl"

            # 1) Direct _launch_codex_detached checks when _workspace_service() is True
            direct_cases = [
                ("disabled_by_env", (None, None, "disabled_by_env"), None),
                ("systemd_run_not_found", (None, None, "systemd_run_not_found"), None),
                ("user_systemd_unreachable:exit=1", (None, None, "user_systemd_unreachable:exit=1"), None),
                (
                    "systemd_run_failed:exit=1",
                    ("/usr/bin/systemd-run", "/usr/bin/systemctl", None),
                    subprocess.CompletedProcess([], 1, b"", b"Failed to start transient unit"),
                ),
                (
                    "systemd_run_error:OSError",
                    ("/usr/bin/systemd-run", "/usr/bin/systemctl", None),
                    OSError("exec failed"),
                ),
            ]
            for expected_reason, avail_ret, run_effect in direct_cases:
                with self.subTest(reason=expected_reason):
                    wd = tmp / f"direct-{expected_reason.replace(':', '_')}"
                    wd.mkdir()
                    log_p = wd / "codex-run.log"
                    with mock.patch.object(
                        mod, "_workspace_service", return_value=True
                    ), mock.patch.object(
                        mod, "_check_codex_systemd_available", return_value=avail_ret
                    ), mock.patch.object(
                        mod.subprocess, "Popen"
                    ) as m_popen:
                        if isinstance(run_effect, Exception):
                            ctx = mock.patch.object(mod.subprocess, "run", side_effect=run_effect)
                        elif run_effect is not None:
                            ctx = mock.patch.object(mod.subprocess, "run", return_value=run_effect)
                        else:
                            ctx = mock.patch.object(mod.subprocess, "run", side_effect=AssertionError("unexpected subprocess.run"))
                        with ctx, self.assertRaises(RuntimeError) as cm:
                            mod._launch_codex_detached(
                                task_id="fixture-wse-direct",
                                cmd=[str(fake_codex), "exec", "hi"],
                                workdir=str(wd),
                                log_path=log_p,
                                prompt_stdin_path=None,
                                codex_env={"HTTP_PROXY": "http://127.0.0.1:17890"},
                                ts_now="2026-12-30T00:00:00+08:00",
                            )
                    self.assertIn(
                        f"codex detachment unavailable inside workspace_run ({expected_reason})",
                        str(cm.exception),
                    )
                    self.assertIn("No child started.", str(cm.exception))
                    m_popen.assert_not_called()

            # 2) CLI --to codex rejects Popen fallback with exit code 2 across fallback triggers
            def assert_wse_rejected(proc: subprocess.CompletedProcess[str], wd: Path, expected_reason: str) -> None:
                self.assertEqual(proc.returncode, 2, proc.stderr or proc.stdout)
                self.assertIn(
                    f"codex detachment unavailable inside workspace_run ({expected_reason}). No child started.",
                    proc.stderr,
                )
                self.assertNotIn("falling back to subprocess.Popen", proc.stderr)
                self.assertFalse((wd / "codex-last-message.txt").exists())
                self.assertFalse(ep.exists())

            # A. DISPATCH_CODEX_NO_SYSTEMD=1
            bin_a = tmp / "bin-wse-a"
            bin_a.mkdir()
            rec_a = tmp / "rec-wse-a.jsonl"
            self._write_fake_systemd_run(bin_a / "systemd-run", record_path=rec_a)
            self._write_fake_systemctl(bin_a / "systemctl")
            env_a = dict(os.environ)
            env_a["PATH"] = f"{bin_a}:{env_a.get('PATH', '')}"
            env_a["DISPATCH_CODEX_NO_SYSTEMD"] = "1"
            wd_a = tmp / "wd-wse-a"
            r_a = run_disp_with_workspace_service(
                True,
                "send", "--to", "codex", "--task", "fixture-wse-env",
                "--goal", "disabled in wse", "--brief", str(brief), "--workdir", str(wd_a),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_a,
            )
            assert_wse_rejected(r_a, wd_a, "disabled_by_env")
            self.assertFalse(rec_a.exists())

            # B. systemd-run missing from PATH
            bin_b = tmp / "bin-wse-empty"
            bin_b.mkdir()
            env_b = dict(os.environ)
            env_b.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env_b["PATH"] = str(bin_b)
            wd_b = tmp / "wd-wse-b"
            r_b = run_disp_with_workspace_service(
                True,
                "send", "--to", "codex", "--task", "fixture-wse-missing",
                "--goal", "missing in wse", "--brief", str(brief), "--workdir", str(wd_b),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_b,
            )
            assert_wse_rejected(r_b, wd_b, "systemd_run_not_found")

            # C. user systemd unreachable
            bin_c = tmp / "bin-wse-c"
            bin_c.mkdir()
            rec_c = tmp / "rec-wse-c.jsonl"
            self._write_fake_systemd_run(bin_c / "systemd-run", record_path=rec_c)
            self._write_fake_systemctl(bin_c / "systemctl", probe_rc=1, probe_err="Failed to connect to bus")
            env_c = dict(os.environ)
            env_c.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env_c["PATH"] = f"{bin_c}:{env_c.get('PATH', '')}"
            wd_c = tmp / "wd-wse-c"
            r_c = run_disp_with_workspace_service(
                True,
                "send", "--to", "codex", "--task", "fixture-wse-bus",
                "--goal", "bus unreachable in wse", "--brief", str(brief), "--workdir", str(wd_c),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_c,
            )
            assert_wse_rejected(r_c, wd_c, "user_systemd_unreachable:exit=1")
            self.assertFalse(rec_c.exists())

            # D. systemd-run exits non-zero
            bin_d = tmp / "bin-wse-d"
            bin_d.mkdir()
            rec_d = tmp / "rec-wse-d.jsonl"
            self._write_fake_systemd_run(bin_d / "systemd-run", record_path=rec_d, rc=1, stderr="Failed to start transient unit")
            self._write_fake_systemctl(bin_d / "systemctl")
            env_d = dict(os.environ)
            env_d.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env_d["PATH"] = f"{bin_d}:{env_d.get('PATH', '')}"
            wd_d = tmp / "wd-wse-d"
            r_d = run_disp_with_workspace_service(
                True,
                "send", "--to", "codex", "--task", "fixture-wse-rc1",
                "--goal", "run failed in wse", "--brief", str(brief), "--workdir", str(wd_d),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_d,
            )
            assert_wse_rejected(r_d, wd_d, "systemd_run_failed:exit=1")
            self.assertTrue(rec_d.exists())

            # E. systemd-run succeeding still works inside workspace_run
            bin_e = tmp / "bin-wse-ok"
            bin_e.mkdir()
            rec_e = tmp / "rec-wse-ok.jsonl"
            self._write_fake_systemd_run(bin_e / "systemd-run", record_path=rec_e, exec_cmd=True)
            self._write_fake_systemctl(bin_e / "systemctl", show_out="31337\n0\n")
            env_e = dict(os.environ)
            env_e.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env_e["PATH"] = f"{bin_e}:{env_e.get('PATH', '')}"
            wd_e = tmp / "wd-wse-ok"
            r_e = run_disp_with_workspace_service(
                True,
                "send", "--to", "codex", "--task", "fixture-wse-ok",
                "--goal", "systemd ok in wse", "--brief", str(brief), "--workdir", str(wd_e),
                "--targets-file", str(targets), "--episodes-file", str(ep), "--json",
                env=env_e,
            )
            self.assertEqual(r_e.returncode, 0, r_e.stderr or r_e.stdout)
            d_e = json.loads(r_e.stdout)
            self.assertTrue(d_e["ok"])
            self.assertEqual(d_e["pid"], 31337)
            self.assertIn("cortico-codex-fixture-wse-ok-", d_e["systemdUnit"])
            self.assertEqual((wd_e / "codex-last-message.txt").read_text(encoding="utf-8").strip(), "MOCK_CODEX_DONE")

    def test_codex_dry_run_schema_unchanged(self) -> None:
        with tempfile.TemporaryDirectory(prefix="sd-dry-") as td:
            tmp = Path(td)
            fake_bin = tmp / "fake-bin"
            fake_bin.mkdir()
            rec = tmp / "sd-rec.jsonl"
            fake_codex = tmp / "fake-codex"
            self._write_fake_codex(fake_codex)
            self._write_fake_systemd_run(fake_bin / "systemd-run", record_path=rec)
            self._write_fake_systemctl(fake_bin / "systemctl")
            targets = tmp / "targets.json"
            self._write_codex_targets(targets, fake_codex, tmp)
            ep = tmp / "episodes.jsonl"
            wd = tmp / "dry-work"

            env = dict(os.environ)
            env.pop("DISPATCH_CODEX_NO_SYSTEMD", None)
            env.pop("NO_PROXY", None)
            env.pop("no_proxy", None)
            env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"

            r_dry = run_cli(
                DISPATCH_BIN,
                "send", "--to", "codex", "--task", "fixture-dry",
                "--goal", "dry run schema check", "--workdir", str(wd),
                "--dry-run", "--targets-file", str(targets),
                "--episodes-file", str(ep), "--json",
                env=env,
            )
            self.assertEqual(r_dry.returncode, 0, r_dry.stderr or r_dry.stdout)
            d = json.loads(r_dry.stdout)
            self.assertEqual(
                set(d.keys()),
                {
                    "ok", "dryRun", "target", "targetType", "taskId", "goal",
                    "workdir", "briefPath", "command", "logPath",
                    "lastMessagePath", "proxyEnv",
                },
            )
            self.assertNotIn("systemdUnit", d)
            self.assertFalse(rec.exists())
            self.assertFalse(ep.exists())
            self.assertFalse(wd.exists())


class DispatchLoopbackControlPlaneTest(unittest.TestCase):
    """Dedicated loopback HTTP + mock peer-cli integration tests for dispatch control-plane lifecycle."""

    def _start_loopback_env(self, tmp: Path):
        state: dict[str, object] = {
            "peer_line": "status=idle task=idle epoch=4 hop=- round=- phase=idle phaseAge=2s unreadSteers=0",
            "status_code": 200,
            "status_body": {
                "modelConnection": {"name": "gateway-loopback", "model": "model-loopback-v1", "ready": True},
                "loop": {"running": True, "paused": False, "phase": {"state": "idle"}},
                "lastError": None,
                "uptimeSec": 45,
            },
            "test_code": 200,
            "test_body": {"ok": True, "status": 200, "elapsedMs": 12, "model": "model-loopback-v1"},
            "test_delay_sec": 0.0,
            "probe_calls": 0,
            "status_calls": 0,
        }
        stop_evt = threading.Event()

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path == "/api/status":
                    state["status_calls"] = int(state["status_calls"]) + 1  # type: ignore[arg-type]
                    code = int(state["status_code"])  # type: ignore[arg-type]
                    body = json.dumps(state["status_body"]).encode("utf-8")
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self) -> None:
                clen = int(self.headers.get("Content-Length", "0"))
                if clen:
                    self.rfile.read(clen)
                if self.path == "/api/providers/gateway-loopback/test":
                    state["probe_calls"] = int(state["probe_calls"]) + 1  # type: ignore[arg-type]
                    delay = float(state["test_delay_sec"])  # type: ignore[arg-type]
                    if delay > 0:
                        stop_evt.wait(delay)
                    code = int(state["test_code"])  # type: ignore[arg-type]
                    body = json.dumps(state["test_body"]).encode("utf-8")
                    try:
                        self.send_response(code)
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(body)
                    except (BrokenPipeError, ConnectionResetError):
                        return
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctrl_port = srv.server_address[1]
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s_peer:
            s_peer.bind(("127.0.0.1", 0))
            peer_port = s_peer.getsockname()[1]
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s_backup:
            s_backup.bind(("127.0.0.1", 0))
            backup_port = s_backup.getsockname()[1]

        peer_state_file = tmp / "peer_status.txt"
        peer_log_file = tmp / "peer_cli_calls.jsonl"
        peer_state_file.write_text(str(state["peer_line"]), encoding="utf-8")

        fake_peer_cli = tmp / "mock-peer-cli"
        fake_peer_cli.write_text(
            f"#!{sys.executable}\n"
            "import json, sys\n"
            f"STATE = {str(peer_state_file)!r}\n"
            f"LOG = {str(peer_log_file)!r}\n"
            "cmd = sys.argv[1] if len(sys.argv) > 1 else ''\n"
            "if cmd == 'status':\n"
            "    print(open(STATE, encoding='utf-8').read().strip())\n"
            "    sys.exit(0)\n"
            "if cmd in ('dispatch', 'steer', 'cancel'):\n"
            "    with open(LOG, 'a', encoding='utf-8') as fh:\n"
            "        fh.write(json.dumps({'cmd': cmd, 'argv': sys.argv[1:]}) + '\\n')\n"
            "    print(f'LOOPBACK_{cmd.upper()}_OK')\n"
            "    sys.exit(0)\n"
            "sys.exit(1)\n",
            encoding="utf-8",
        )
        fake_peer_cli.chmod(fake_peer_cli.stat().st_mode | stat.S_IXUSR)

        targets_file = tmp / "targets.json"
        targets_file.write_text(
            json.dumps({
                "schemaVersion": 1,
                "peerCli": str(fake_peer_cli),
                "runsRoot": str(tmp / "runs"),
                "targets": {
                    "worker-live": {
                        "type": "peer",
                        "url": f"http://127.0.0.1:{peer_port}",
                        "controlUrl": f"http://127.0.0.1:{ctrl_port}",
                        "tokenFile": str(tmp / "peer.tok"),
                        "service": "mock-worker-live.service",
                    },
                    "worker-backup": {
                        "type": "peer",
                        "url": f"http://127.0.0.1:{backup_port}",
                        "controlUrl": f"http://127.0.0.1:{backup_port}",
                        "tokenFile": str(tmp / "peer.tok"),
                        "service": "mock-worker-backup.service",
                    },
                },
            }),
            encoding="utf-8",
        )
        return srv, stop_evt, state, peer_state_file, peer_log_file, targets_file

    def test_status_probe_llm_non_idle_and_no_preflight(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dispatch-loopback-pf-") as td:
            tmp = Path(td)
            ep_file = tmp / "episodes.jsonl"
            srv, stop_evt, state, peer_state_file, peer_log_file, targets_file = self._start_loopback_env(tmp)
            try:
                # 1. dispatch status reads loopback control-plane & peer status
                r_st = run_cli(DISPATCH_BIN, "status", "worker-live", "--targets-file", str(targets_file), "--json")
                self.assertEqual(r_st.returncode, 0, r_st.stderr)
                st_data = json.loads(r_st.stdout)["targets"]["worker-live"]
                self.assertTrue(st_data["idle"])
                self.assertTrue(st_data["control"]["ready"])
                self.assertEqual(st_data["control"]["model"], "model-loopback-v1")
                self.assertGreaterEqual(int(state["status_calls"]), 1)  # type: ignore[arg-type]

                # 2. --probe-llm success triggers POST /api/providers/<name>/test and dispatches
                r_ok = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-lb-probe-ok",
                    "--goal", "probe pass", "--text", "run check", "--probe-llm", "--probe-timeout", "3",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_ok.returncode, 0, r_ok.stderr or r_ok.stdout)
                d_ok = json.loads(r_ok.stdout)
                self.assertTrue(d_ok["ok"] and d_ok["preflight"]["llmProbe"]["ok"])
                self.assertEqual(state["probe_calls"], 1)
                logged = [json.loads(ln) for ln in peer_log_file.read_text(encoding="utf-8").splitlines()]
                self.assertEqual(len(logged), 1)
                self.assertEqual(logged[0]["cmd"], "dispatch")

                # 3. --probe-llm failure (HTTP 503) rejects with rc=3 without invoking peer-cli or writing episodes
                ep_snapshot = ep_file.read_text(encoding="utf-8")
                state["test_code"] = 503
                state["test_body"] = {"ok": False, "status": 503, "error": "upstream unavailable"}
                r_fail = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-lb-probe-503",
                    "--goal", "probe 503", "--text", "run check", "--probe-llm", "--probe-timeout", "3",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_fail.returncode, 3)
                self.assertEqual(json.loads(r_fail.stdout)["preflight"]["reason"], "llm_probe_failed")
                self.assertEqual(state["probe_calls"], 2)
                self.assertEqual(len(peer_log_file.read_text(encoding="utf-8").splitlines()), 1)
                self.assertEqual(ep_file.read_text(encoding="utf-8"), ep_snapshot)

                # 4. --probe-llm timeout rejects with rc=3
                state["test_code"] = 200
                state["test_body"] = {"ok": True, "status": 200}
                state["test_delay_sec"] = 1.0
                r_to = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-lb-probe-timeout",
                    "--goal", "probe timeout", "--text", "run check", "--probe-llm", "--probe-timeout", "0.2",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_to.returncode, 3)
                self.assertEqual(json.loads(r_to.stdout)["preflight"]["reason"], "llm_probe_failed")
                self.assertEqual(len(peer_log_file.read_text(encoding="utf-8").splitlines()), 1)
                state["test_delay_sec"] = 0.0

                # 5. Peer non-IDLE (status=blocked) and loop paused both reject with rc=3
                peer_state_file.write_text(
                    "status=blocked task=task-other epoch=5 hop=2/10 round=4 phase=waiting phaseAge=9s unreadSteers=0",
                    encoding="utf-8",
                )
                r_busy = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-lb-blocked",
                    "--goal", "reject blocked", "--text", "run check",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_busy.returncode, 3)
                d_busy = json.loads(r_busy.stdout)
                self.assertEqual(d_busy["preflight"]["reason"], "peer_busy")
                self.assertIn("worker-backup", d_busy["preflight"]["fallbackTargets"])
                self.assertEqual(ep_file.read_text(encoding="utf-8"), ep_snapshot)

                peer_state_file.write_text(str(state["peer_line"]), encoding="utf-8")
                state["status_body"] = {
                    "modelConnection": {"name": "gateway-loopback", "model": "model-loopback-v1", "ready": True},
                    "loop": {"running": True, "paused": True, "phase": {"state": "paused"}},
                }
                r_paused = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-lb-paused",
                    "--goal", "reject paused", "--text", "run check",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_paused.returncode, 3)
                self.assertEqual(json.loads(r_paused.stdout)["preflight"]["reason"], "loop_not_ready")

                # 6. --no-preflight bypasses both peer BUSY and --probe-llm without calling probe endpoint
                probe_before_bypass = int(state["probe_calls"])  # type: ignore[arg-type]
                peer_state_file.write_text(
                    "status=running task=task-other epoch=5 hop=1/10 round=1 phase=tools phaseAge=1s unreadSteers=0",
                    encoding="utf-8",
                )
                r_bypass = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-lb-bypass",
                    "--goal", "skip preflight", "--text", "force run", "--probe-llm", "--no-preflight",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_bypass.returncode, 0, r_bypass.stderr or r_bypass.stdout)
                self.assertEqual(int(state["probe_calls"]), probe_before_bypass)  # type: ignore[arg-type]
                logged_after = [json.loads(ln) for ln in peer_log_file.read_text(encoding="utf-8").splitlines()]
                self.assertEqual(len(logged_after), 2)
            finally:
                stop_evt.set()
                srv.shutdown()
                srv.server_close()

    def test_full_lifecycle_steer_cancel_finish_and_episodes_aggregation(self) -> None:
        with tempfile.TemporaryDirectory(prefix="dispatch-loopback-life-") as td:
            tmp = Path(td)
            ep_file = tmp / "episodes.jsonl"
            rep_file = tmp / "out-report.md"
            rep_file.write_text("# Loopback Report\n", encoding="utf-8")
            srv, stop_evt, _state, _peer_state_file, peer_log_file, targets_file = self._start_loopback_env(tmp)
            try:
                # Attempt 1: send -> steer -> cancel --reason -> finish (cancelled)
                r_send1 = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-life-1",
                    "--goal", "attempt one", "--text", "start attempt one",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_send1.returncode, 0, r_send1.stderr or r_send1.stdout)

                r_steer = run_cli(
                    DISPATCH_BIN, "steer", "--to", "worker-live", "--task", "task-life-1",
                    "--text", "narrow scope to unit tests",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_steer.returncode, 0, r_steer.stderr or r_steer.stdout)
                self.assertTrue(json.loads(r_steer.stdout)["ok"])

                r_cancel = run_cli(
                    DISPATCH_BIN, "cancel", "--to", "worker-live", "--task", "task-life-1",
                    "--reason", "upstream timeout",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_cancel.returncode, 0, r_cancel.stderr or r_cancel.stdout)
                self.assertEqual(json.loads(r_cancel.stdout)["event"]["reason"], "upstream timeout")

                r_fin1 = run_cli(
                    DISPATCH_BIN, "finish", "--task", "task-life-1", "--outcome", "cancelled",
                    "--target", "worker-live", "--wall-sec", "42.5",
                    "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_fin1.returncode, 0, r_fin1.stderr or r_fin1.stdout)

                # Attempt 2: send -> finish (done with report)
                r_send2 = run_cli(
                    DISPATCH_BIN, "send", "--to", "worker-live", "--task", "task-life-1",
                    "--goal", "attempt two", "--text", "retry attempt two",
                    "--targets-file", str(targets_file), "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_send2.returncode, 0, r_send2.stderr or r_send2.stdout)

                r_fin2 = run_cli(
                    DISPATCH_BIN, "finish", "--task", "task-life-1", "--outcome", "done",
                    "--target", "worker-live", "--report", str(rep_file), "--wall-sec", "18.0",
                    "--kit-used", "dispatch", "--episodes-file", str(ep_file), "--json",
                )
                self.assertEqual(r_fin2.returncode, 0, r_fin2.stderr or r_fin2.stdout)
                self.assertTrue(json.loads(r_fin2.stdout)["event"]["reportExists"])

                # Verify mock peer-cli received dispatch, steer, cancel, dispatch with expected flags
                cli_calls = [json.loads(ln) for ln in peer_log_file.read_text(encoding="utf-8").splitlines()]
                self.assertEqual([c["cmd"] for c in cli_calls], ["dispatch", "steer", "cancel", "dispatch"])
                self.assertIn("narrow scope to unit tests", cli_calls[1]["argv"])
                self.assertIn("upstream timeout", cli_calls[2]["argv"])

                # Verify episodes.jsonl event sequence and history aggregation
                raw_events = [json.loads(ln) for ln in ep_file.read_text(encoding="utf-8").splitlines()]
                self.assertEqual(
                    [e["event"] for e in raw_events],
                    ["dispatch", "steer", "cancel", "finish", "dispatch", "finish"],
                )

                r_hist = run_cli(DISPATCH_BIN, "history", "--episodes-file", str(ep_file), "--json")
                self.assertEqual(r_hist.returncode, 0, r_hist.stderr)
                items = {it["taskId"]: it for it in json.loads(r_hist.stdout)["items"]}
                agg = items["task-life-1"]
                self.assertEqual(agg["attemptCount"], 2)
                self.assertEqual(agg["outcome"], "done")
                self.assertEqual(agg["wallSec"], 18.0)
                self.assertEqual(agg["totalWallSec"], 60.5)
                self.assertEqual(agg["attempts"][0]["outcome"], "cancelled")
                self.assertEqual(agg["attempts"][1]["outcome"], "done")
            finally:
                stop_evt.set()
                srv.shutdown()
                srv.server_close()


class CodexApprovalAndBwrapDiagTest(unittest.TestCase):
    """Regression tests for codex approval_policy=never and bwrap RTM_NEWADDR diagnostics."""

    def test_codex_approval_policy_default_override_and_dual_launch_paths(self) -> None:
        mod = load_dispatch_module()
        with tempfile.TemporaryDirectory(prefix="dispatch-codex-approval-") as td:
            tmp = Path(td)
            base_cmd = ["/usr/bin/codex", "exec", "-C", str(tmp), "-"]
            ensured = mod._ensure_codex_approval_policy(base_cmd)
            self.assertEqual(ensured[-1], "-")
            self.assertIn("--config", ensured)
            idx = ensured.index("--config")
            self.assertEqual(ensured[idx + 1], 'approval_policy="never"')

            # Explicit overrides are preserved without duplicating --config
            for explicit in (
                ["/usr/bin/codex", "exec", "--config", 'approval_policy="on-request"', "-"],
                ["/usr/bin/codex", "exec", "-c", 'approval_policy="untrusted"', "-"],
                ["/usr/bin/codex", "exec", '--config=approval_policy="never"', "-"],
                ["/usr/bin/codex", "exec", "-a", "never", "-"],
                ["/usr/bin/codex", "exec", "--ask-for-approval", "never", "-"],
                ["/usr/bin/codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "-"],
                ["/usr/bin/codex", "exec", "--full-auto", "-"],
            ):
                with self.subTest(explicit=explicit):
                    self.assertEqual(mod._ensure_codex_approval_policy(explicit), explicit)

            # Non-exec commands remain untouched
            self.assertEqual(mod._ensure_codex_approval_policy(["/bin/true"]), ["/bin/true"])

            # _launch_codex_detached injects default approval_policy on both systemd-run and Popen paths
            launch_args = dict(
                task_id="fixture-approval",
                cmd=list(base_cmd),
                workdir=str(tmp),
                log_path=tmp / "codex-run.log",
                prompt_stdin_path=None,
                codex_env={"PATH": "/bin"},
                ts_now="2026-12-30T10:00:00+08:00",
            )
            with mock.patch.object(mod, "_check_codex_systemd_available", return_value=("sr", "sc", None)), \
                 mock.patch.object(mod, "_query_systemd_unit_pid", return_value=999), \
                 mock.patch.object(mod.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as srun:
                pid, unit = mod._launch_codex_detached(**launch_args)
                self.assertEqual(pid, 999)
                self.assertTrue(unit)
                sd_cmd = srun.call_args.args[0]
                self.assertIn('approval_policy="never"', sd_cmd)
                self.assertEqual(sd_cmd[-1], "-")

            with mock.patch.object(mod, "_check_codex_systemd_available", return_value=(None, None, "disabled_by_env")), \
                 mock.patch.object(mod, "_workspace_service", return_value=False), \
                 mock.patch.object(mod.subprocess, "Popen", return_value=mock.Mock(pid=456)) as popen:
                pid, unit = mod._launch_codex_detached(**launch_args)
                self.assertEqual((pid, unit), (456, None))
                popen_cmd = popen.call_args.args[0]
                self.assertIn('approval_policy="never"', popen_cmd)
                self.assertEqual(popen_cmd[-1], "-")

            # cmd_send --dry-run injects default approval_policy="never" and honors target overrides
            fake_codex = tmp / "fake-codex"
            fake_codex.write_text("#!/bin/sh\necho codex-cli 0.1.0-mock\n", encoding="utf-8")
            fake_codex.chmod(fake_codex.stat().st_mode | stat.S_IXUSR)
            targets_file = tmp / "targets.json"
            targets_file.write_text(
                json.dumps(
                    {
                        "runsRoot": str(tmp / "runs"),
                        "targets": {
                            "codex": {"type": "codex", "bin": str(fake_codex)},
                            "codex-custom": {
                                "type": "codex",
                                "bin": str(fake_codex),
                                "approvalPolicy": "on-request",
                            },
                            "codex-snake": {
                                "type": "codex",
                                "bin": str(fake_codex),
                                "approval_policy": "untrusted",
                            },
                        },
                    }
                ),
                encoding="utf-8",
            )
            for tgt, expected_policy in (
                ("codex", 'approval_policy="never"'),
                ("codex-custom", 'approval_policy="on-request"'),
                ("codex-snake", 'approval_policy="untrusted"'),
            ):
                res = run_cli(
                    DISPATCH_BIN, "send", "--to", tgt, "--task", f"t-{tgt}",
                    "--goal", "check policy", "--text", "hi",
                    "--targets-file", str(targets_file), "--dry-run", "--json",
                )
                self.assertEqual(res.returncode, 0, res.stderr or res.stdout)
                cmd_out = json.loads(res.stdout)["command"]
                self.assertIn("--config", cmd_out)
                cidx = cmd_out.index("--config")
                self.assertEqual(cmd_out[cidx + 1], expected_policy)

    def test_codex_bwrap_rtm_newaddr_diagnostics_across_finish_reconcile_and_status(self) -> None:
        mod = load_dispatch_module()
        marker = mod.CODEX_BWRAP_RTM_NEWADDR_MARKER
        with tempfile.TemporaryDirectory(prefix="dispatch-codex-bwrap-") as td:
            tmp = Path(td)
            runs_root = tmp / "runs"
            runs_root.mkdir()
            run_dir = runs_root / "fixture-bwrap-run"
            run_dir.mkdir()
            self.assertIsNone(mod.detect_codex_bwrap_hint(run_dir=run_dir))

            # 1. Detect in codex-run.log (tail bounded to 64 KiB) & surface via reconcile
            (run_dir / "codex-run.log").write_text(f"stderr: {marker}\n", encoding="utf-8")
            diag_log = mod.detect_codex_bwrap_hint(run_dir=run_dir)
            self.assertIsNotNone(diag_log)
            assert diag_log is not None
            self.assertEqual(diag_log["source"], "codex-run.log")
            self.assertEqual(diag_log["code"], mod.CODEX_BWRAP_ROOT_CAUSE_CODE)
            self.assertIn("/etc/apparmor.d/bwrap", diag_log["hint"])
            self.assertIn("unprivileged_userns", diag_log["hint"])

            now_dt = mod.dt.datetime.now().astimezone()
            ep_file = tmp / "episodes.jsonl"
            dispatch_ev = {
                "event": "dispatch",
                "ts": now_dt.isoformat(timespec="seconds"),
                "taskId": "fixture-bwrap-run",
                "target": "codex",
                "workdir": str(run_dir),
            }
            mod.append_episode_event(ep_file, dispatch_ev)

            # Clean run without bwrap marker has zero diagnostic fields in reconcile
            clean_dir = runs_root / "fixture-clean-run"
            clean_dir.mkdir()
            clean_ev = {
                "event": "dispatch",
                "ts": now_dt.isoformat(timespec="seconds"),
                "taskId": "fixture-clean-run",
                "target": "codex",
                "workdir": str(clean_dir),
            }
            cands = mod.reconcile_episode_candidates([dispatch_ev, clean_ev], runs_root, now_dt)
            by_tid = {c["taskId"]: c for c in cands}
            self.assertEqual(by_tid["fixture-bwrap-run"]["diagnostic"]["code"], mod.CODEX_BWRAP_ROOT_CAUSE_CODE)
            self.assertIn("/etc/apparmor.d/bwrap", by_tid["fixture-bwrap-run"]["diagnosticHint"])
            self.assertNotIn("diagnostic", by_tid["fixture-clean-run"])
            self.assertNotIn("diagnosticHint", by_tid["fixture-clean-run"])

            # cmd_reconcile text & JSON output
            r_rec = run_cli(
                DISPATCH_BIN, "reconcile", "--runs-root", str(runs_root),
                "--episodes-file", str(ep_file), "--json",
            )
            self.assertEqual(r_rec.returncode, 0, r_rec.stderr)
            rec_json = json.loads(r_rec.stdout)
            self.assertEqual(rec_json["runningCount"], 1)
            self.assertEqual(rec_json["candidates"][0]["diagnostic"]["code"], mod.CODEX_BWRAP_ROOT_CAUSE_CODE)

            r_rec_txt = run_cli(
                DISPATCH_BIN, "reconcile", "--runs-root", str(runs_root),
                "--episodes-file", str(ep_file),
            )
            self.assertEqual(r_rec_txt.returncode, 0, r_rec_txt.stderr)
            self.assertIn(mod.CODEX_BWRAP_ROOT_CAUSE_CODE, r_rec_txt.stdout)

            # 2. codex-last-message.txt takes precedence over codex-run.log & surfaces via cmd_finish
            (run_dir / "codex-last-message.txt").write_text(f"failed: {marker}\n", encoding="utf-8")
            diag_msg = mod.detect_codex_bwrap_hint(run_dir=run_dir)
            assert diag_msg is not None
            self.assertEqual(diag_msg["source"], "codex-last-message.txt")

            finish_args = mod.build_parser().parse_args([
                "finish", "--task", "fixture-bwrap-run", "--outcome", "failed",
                "--target", "codex", "--reason", "sandbox crash",
                "--episodes-file", str(ep_file), "--json",
            ])
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = mod.cmd_finish(finish_args)
            self.assertEqual(rc, 0)
            fin_payload = json.loads(buf.getvalue())
            self.assertEqual(fin_payload["diagnostic"]["code"], mod.CODEX_BWRAP_ROOT_CAUSE_CODE)
            self.assertIn("/etc/apparmor.d/bwrap", fin_payload["diagnosticHint"])

            # 3. cmd_status surfaces diagnostic for latest non-done episode, then clears after done
            fake_codex = tmp / "fake-codex"
            fake_codex.write_text("#!/bin/sh\necho codex-cli 0.1.0-mock\n", encoding="utf-8")
            fake_codex.chmod(fake_codex.stat().st_mode | stat.S_IXUSR)
            auth_file = tmp / "auth.json"
            auth_file.write_text(json.dumps({"tokens": {"access_token": "fixture"}}), encoding="utf-8")
            targets_file = tmp / "targets.json"
            targets_file.write_text(
                json.dumps(
                    {
                        "runsRoot": str(runs_root),
                        "targets": {
                            "codex": {
                                "type": "codex",
                                "bin": str(fake_codex),
                                "authFile": str(auth_file),
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )

            r_st_json = run_cli(
                DISPATCH_BIN, "status", "codex", "--targets-file", str(targets_file),
                "--episodes-file", str(ep_file), "--json",
            )
            self.assertEqual(r_st_json.returncode, 0, r_st_json.stderr)
            st_codex = json.loads(r_st_json.stdout)["targets"]["codex"]
            self.assertEqual(st_codex["diagnostic"]["code"], mod.CODEX_BWRAP_ROOT_CAUSE_CODE)
            self.assertEqual(st_codex["diagnosticTaskId"], "fixture-bwrap-run")

            r_st_txt = run_cli(
                DISPATCH_BIN, "status", "codex", "--targets-file", str(targets_file),
                "--episodes-file", str(ep_file),
            )
            self.assertEqual(r_st_txt.returncode, 0, r_st_txt.stderr)
            self.assertIn(f"diag={mod.CODEX_BWRAP_ROOT_CAUSE_CODE}(fixture-bwrap-run)", r_st_txt.stdout)

            # Subsequent done episode automatically clears status diagnostic (zero diagnostic fields)
            mod.append_episode_event(ep_file, {
                "event": "dispatch", "ts": now_dt.isoformat(timespec="seconds"),
                "taskId": "fixture-ok-run", "target": "codex", "workdir": str(clean_dir),
            })
            mod.append_episode_event(ep_file, {
                "event": "finish", "ts": now_dt.isoformat(timespec="seconds"),
                "taskId": "fixture-ok-run", "target": "codex", "outcome": "done",
            })
            r_st_after = run_cli(
                DISPATCH_BIN, "status", "codex", "--targets-file", str(targets_file),
                "--episodes-file", str(ep_file), "--json",
            )
            self.assertEqual(r_st_after.returncode, 0, r_st_after.stderr)
            st_after = json.loads(r_st_after.stdout)["targets"]["codex"]
            self.assertNotIn("diagnostic", st_after)
            self.assertNotIn("diagnosticHint", st_after)
            self.assertNotIn("diagnosticTaskId", st_after)


if __name__ == "__main__":
    unittest.main()
