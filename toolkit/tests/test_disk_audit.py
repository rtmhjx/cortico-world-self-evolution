#!/usr/bin/env python3
"""Offline unit tests for toolkit/kit/scripts/disk-audit (read-only, isolated fixtures)."""
from __future__ import annotations

import ast
import importlib.machinery
import importlib.util
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from collections import namedtuple
from pathlib import Path
from unittest import mock

_HERE = Path(__file__).resolve().parent
TOOLKIT_ROOT = _HERE.parent
SCRIPT_PATH = TOOLKIT_ROOT / "kit" / "scripts" / "disk-audit"
KIT_BIN = TOOLKIT_ROOT / "bin" / "kit"
_FakeUsage = namedtuple("_FakeUsage", ["total", "used", "free"])


def _load_mod():
    loader = importlib.machinery.SourceFileLoader("disk_audit_under_test", str(SCRIPT_PATH))
    spec = importlib.util.spec_from_loader("disk_audit_under_test", loader)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _write_sized(path: Path, size: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"a" * size)


def _clean_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith("DISK_AUDIT_")
    }
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if extra:
        env.update(extra)
    return env


class TestDiskAuditStaticSafety(unittest.TestCase):
    def test_executable_and_strictly_read_only_ast(self) -> None:
        self.assertTrue(SCRIPT_PATH.is_file())
        mode = SCRIPT_PATH.stat().st_mode
        self.assertTrue(mode & stat.S_IXUSR, "kit/scripts/disk-audit must be executable")

        src = SCRIPT_PATH.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(SCRIPT_PATH))

        forbidden_attrs = frozenset({
            "write_text",
            "write_bytes",
            "unlink",
            "rmdir",
            "removedirs",
            "rename",
            "replace",
            "rmtree",
            "remove",
            "move",
            "copy",
            "copy2",
            "makedirs",
            "mkdir",
            "chmod",
            "utime",
            "truncate",
        })
        write_modes = ("w", "wb", "a", "ab", "x", "xb", "r+")
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotEqual(alias.name, "subprocess", "disk-audit must not spawn subprocesses")
            if isinstance(node, ast.ImportFrom):
                self.assertNotEqual(node.module, "subprocess", "disk-audit must not import subprocess")
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            if isinstance(func, ast.Name) and func.id == "open":
                if len(node.args) >= 2 and isinstance(node.args[1], ast.Constant):
                    self.assertNotIn(str(node.args[1].value), write_modes)
            if isinstance(func, ast.Attribute):
                if func.attr == "replace" and isinstance(func.value, ast.Name) and func.value.id in ("os", "shutil"):
                    self.fail(f"forbidden mutating call {func.value.id}.replace")
                elif func.attr != "replace":
                    self.assertNotIn(func.attr, forbidden_attrs, f"mutating call found: {func.attr}")

        tail = src.split('if __name__ == "__main__":', 1)[1]
        self.assertIn("BrokenPipeError", tail)
        self.assertIn("os.devnull", tail)


class TestDiskAuditTraversalAndBuckets(unittest.TestCase):
    def test_synthetic_tree_limits_and_bucket_classification(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-tree-") as td:
            root = Path(td)
            user_dir = root / "users" / "sample"
            archive_dir = user_dir / "archives"
            protected_dir = user_dir / "live-runtime"

            # SAFE_ARCHIVE (configured via DISK_AUDIT_ARCHIVE_DIRS)
            _write_sized(archive_dir / "old-run" / "bundle.tar", 3000)
            # SAFE_CACHE
            _write_sized(user_dir / ".cache" / "pip" / "wheel.whl", 1200)
            _write_sized(user_dir / ".cache" / "uv" / "archive.bin", 800)
            _write_sized(user_dir / ".cache" / "huggingface" / "weights.bin", 900)
            _write_sized(user_dir / ".cache" / "ms-playwright" / "chrome.bin", 700)
            _write_sized(user_dir / ".cache" / "npm" / "index.bin", 600)
            _write_sized(user_dir / ".cache" / "yarn" / "pkg.bin", 350)
            _write_sized(user_dir / ".cache" / "custom-tool" / "blob.bin", 250)
            _write_sized(user_dir / ".npm" / "cacache.bin", 150)
            # REVIEW_ONLY
            _write_sized(root / "tmp" / "scratch.bin", 1500)
            _write_sized(root / "var" / "log" / "app.log", 1100)
            _write_sized(root / "var" / "cache" / "pkg.bin", 650)
            _write_sized(root / "var" / "backups" / "snap.bak", 450)
            _write_sized(root / "var" / "lib" / "docker" / "layer.bin", 550)
            _write_sized(user_dir / ".cache" / "google-chrome" / "cache.bin", 300)
            _write_sized(user_dir / "app" / "node_modules" / "pkg" / "index.js", 1400)
            _write_sized(user_dir / "other-app" / "node_modules" / "pkg" / "bundle.js", 400)
            # PROTECTED (must win precedence even over nested cache/archive/node_modules)
            _write_sized(protected_dir / ".cache" / "pip" / "live.bin", 2000)
            _write_sized(user_dir / ".ssh" / "id_ed25519", 300)
            _write_sized(user_dir / ".config" / "gh" / "hosts.yml", 120)
            _write_sized(user_dir / "deployment" / "data" / "app.sqlite", 1000)
            _write_sized(user_dir / "deployment" / "data" / "app.sqlite-wal", 200)
            _write_sized(root / "tmp" / "stray.db", 250)
            _write_sized(archive_dir / "credentials.json", 180)
            # Git worktree (sibling files before/after .git must both be PROTECTED)
            _write_sized(user_dir / "my-repo" / "aaa_dirty.bin", 1300)
            _write_sized(user_dir / "my-repo" / ".git" / "HEAD", 20)
            _write_sized(user_dir / "my-repo" / "zzz_src" / "main.py", 100)
            # Unclassified small dir
            _write_sized(root / "misc" / "tiny.txt", 10)

            env = _clean_env({
                "DISK_AUDIT_PROTECTED_DIRS": str(protected_dir),
                "DISK_AUDIT_ARCHIVE_DIRS": str(archive_dir),
            })

            # Symlink pointing outside must never be followed
            with tempfile.TemporaryDirectory(prefix="disk-audit-outside-") as outside_td:
                outside = Path(outside_td)
                _write_sized(outside / "huge.bin", 200_000)
                os.symlink(outside, user_dir / "link_outside")
                os.symlink(outside / "huge.bin", root / "tmp" / "link_huge.bin")

                res = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        str(SCRIPT_PATH),
                        "--root",
                        str(root),
                        "--min-mb",
                        "0",
                        "--top",
                        "5",
                        "--max-depth",
                        "3",
                        "--json",
                        "--plan",
                    ],
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=15,
                )

            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout)

            for key in (
                "schema_version",
                "read_only",
                "mount",
                "scan_root",
                "scan_roots",
                "disk",
                "status",
                "limits",
                "scan",
                "buckets",
                "bucket_totals",
                "top_dirs",
                "recommendations",
                "plan_requested",
                "plan",
                "permission_errors",
                "permission_error_samples",
                "other_errors",
                "other_error_samples",
                "elapsed_ms",
            ):
                self.assertIn(key, data)

            self.assertEqual(data["schema_version"], 1)
            self.assertTrue(data["read_only"])
            self.assertTrue(data["plan_requested"])
            self.assertEqual(data["mount"], str(root))
            self.assertEqual(data["scan_root"], str(root))
            self.assertEqual(data["scan_roots"], [str(root)])
            self.assertIn(data["status"], ("OK", "WARN", "CRIT"))
            self.assertEqual(data["permission_errors"], 0)
            self.assertEqual(data["other_errors"], 0)
            self.assertIsInstance(data["elapsed_ms"], int)
            self.assertGreaterEqual(data["elapsed_ms"], 0)
            self.assertEqual(data["scan"]["symlinks_skipped"], 2)
            self.assertLess(data["scan"]["bytes_scanned"], 100_000, "symlinks must not leak outside bytes")

            self.assertEqual(len(data["top_dirs"]), 5)
            for row in data["top_dirs"]:
                self.assertLessEqual(row["depth"], 3)

            by_id = {b["id"]: b for b in data["buckets"]}
            self.assertEqual(by_id["configured_archive"]["safety"], "SAFE_ARCHIVE")
            self.assertEqual(by_id["configured_archive"]["bytes"], 3000)

            for cid, expected_bytes in (
                ("cache_pip", 1200),
                ("cache_uv", 800),
                ("cache_huggingface", 900),
                ("cache_playwright", 700),
                ("cache_npm", 750),
                ("cache_yarn", 350),
                ("cache_other", 250),
            ):
                self.assertEqual(by_id[cid]["safety"], "SAFE_CACHE")
                self.assertEqual(by_id[cid]["bytes"], expected_bytes)

            self.assertEqual(by_id["tmp_dirs"]["safety"], "REVIEW_ONLY")
            self.assertEqual(by_id["tmp_dirs"]["bytes"], 1500)
            self.assertEqual(by_id["var_log"]["safety"], "REVIEW_ONLY")
            self.assertEqual(by_id["var_log"]["bytes"], 1100)
            self.assertEqual(by_id["var_cache"]["safety"], "REVIEW_ONLY")
            self.assertEqual(by_id["var_cache"]["bytes"], 650)
            self.assertEqual(by_id["var_backups"]["safety"], "REVIEW_ONLY")
            self.assertEqual(by_id["var_backups"]["bytes"], 450)
            self.assertEqual(by_id["var_lib_containers"]["safety"], "REVIEW_ONLY")
            self.assertEqual(by_id["var_lib_containers"]["bytes"], 550)
            self.assertEqual(by_id["cache_chrome"]["safety"], "REVIEW_ONLY")
            self.assertEqual(by_id["cache_chrome"]["bytes"], 300)
            self.assertEqual(by_id["node_modules"]["safety"], "REVIEW_ONLY")
            self.assertEqual(by_id["node_modules"]["bytes"], 1800)
            self.assertTrue(by_id["node_modules"]["path"].endswith("/app/node_modules"))

            self.assertEqual(by_id["configured_protected"]["safety"], "PROTECTED")
            self.assertEqual(by_id["configured_protected"]["bytes"], 2000)
            self.assertEqual(by_id["credentials_auth"]["safety"], "PROTECTED")
            self.assertEqual(by_id["credentials_auth"]["bytes"], 600)
            self.assertEqual(by_id["sqlite_databases"]["safety"], "PROTECTED")
            self.assertEqual(by_id["sqlite_databases"]["bytes"], 1450)
            self.assertTrue(by_id["sqlite_databases"]["path"].endswith("/deployment/data"))
            self.assertEqual(by_id["git_worktrees"]["safety"], "PROTECTED")
            self.assertEqual(by_id["git_worktrees"]["bytes"], 1420)
            self.assertTrue(by_id["git_worktrees"]["path"].endswith("/my-repo"))

            # tiny.txt must stay unclassified even though tmpdir resides under /tmp
            self.assertEqual(data["bucket_totals"]["UNCLASSIFIED"], 10)

            rec_by_id = {r["bucket_id"]: r for r in data["recommendations"]}
            self.assertIn("pip cache info", rec_by_id["cache_pip"]["commands"])
            self.assertIn("npm cache verify", rec_by_id["cache_npm"]["commands"])
            self.assertIn("journalctl --disk-usage 2>/dev/null || true", rec_by_id["var_log"]["commands"])
            self.assertIn("apt-get -s clean 2>/dev/null || true", rec_by_id["var_cache"]["commands"])

            for rec in data["recommendations"]:
                if rec["safety"] == "PROTECTED":
                    self.assertEqual(rec["commands"], [], f"protected bucket must have no commands: {rec}")
                for cmd in rec["commands"]:
                    self.assertIsNone(re.search(r"\brm\s+-[a-zA-Z]*r", cmd), f"forbidden rm -r in command: {cmd}")
                    self.assertNotIn(" -delete", cmd)
                    self.assertNotIn("truncate ", cmd)

            plan_text = "\n".join(data["plan"])
            self.assertIsNone(re.search(r"\brm\s+-rf\b", plan_text))

            # Check --min-mb filters out tiny dirs in top_dirs
            res_min = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--min-mb", "1", "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15,
            )
            self.assertEqual(res_min.returncode, 0, res_min.stderr)
            self.assertEqual(json.loads(res_min.stdout)["top_dirs"], [])

            # Check --max-depth 1 only returns depth-1 dirs
            res_d1 = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--min-mb", "0", "--max-depth", "1", "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15,
            )
            self.assertEqual(res_d1.returncode, 0, res_d1.stderr)
            d1_rows = json.loads(res_d1.stdout)["top_dirs"]
            self.assertTrue(d1_rows)
            self.assertTrue(all(r["depth"] == 1 for r in d1_rows))

    def test_direct_system_root_and_sibling_prefix_classification(self) -> None:
        mod = _load_mod()
        self.assertEqual(mod.classify_path("/var/log/syslog", "/var/log", is_file=True)[0], "var_log")
        self.assertEqual(mod.classify_path("/var/log/nginx/access.log", "/var/log/nginx", is_file=True)[0], "var_log")
        self.assertEqual(mod.classify_path("/var/cache/apt/pkg.bin", "/var/cache", is_file=True)[0], "var_cache")
        self.assertEqual(mod.classify_path("/tmp/stale.bin", "/tmp", is_file=True)[0], "tmp_dirs")
        self.assertIsNone(mod.classify_path("/tmp/custom-fixture-root/notes.txt", "/tmp/custom-fixture-root", is_file=True))
        # Sibling directory prefix must not falsely inherit git_repo_roots protection
        self.assertIsNone(
            mod.classify_path(
                "/tmp/custom-fixture-root/repo-other/notes.txt",
                "/tmp/custom-fixture-root",
                is_file=True,
                git_repo_roots={"/tmp/custom-fixture-root/repo"},
            )
        )

    def test_path_flag_multi_root_dedup_and_env_overrides(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-multi-") as td:
            base = Path(td)
            dir_a = base / "root-a"
            nested_a = dir_a / "sub"
            dir_b = base / "root-b"
            _write_sized(dir_a / ".cache" / "pip" / "a.whl", 500)
            _write_sized(nested_a / "file.bin", 300)
            _write_sized(dir_b / "var" / "log" / "b.log", 700)

            res = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(SCRIPT_PATH),
                    "--path",
                    str(dir_a),
                    "--path",
                    str(nested_a),
                    "--path",
                    str(dir_b),
                    "--min-mb",
                    "0",
                    "--json",
                ],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout)
            self.assertIsNone(data["scan_root"])
            self.assertEqual(sorted(data["scan_roots"]), sorted([str(dir_a), str(dir_b)]))
            self.assertEqual(data["scan"]["bytes_scanned"], 1500)
            by_id = {b["id"]: b for b in data["buckets"]}
            self.assertEqual(by_id["cache_pip"]["bytes"], 500)
            self.assertEqual(by_id["var_log"]["bytes"], 700)

            env = _clean_env({
                "DISK_AUDIT_ROOTS": os.pathsep.join([str(dir_a), str(dir_b)]),
                "DISK_AUDIT_MOUNT": str(base),
            })
            res_env = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--min-mb", "0", "--json"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15,
            )
            self.assertEqual(res_env.returncode, 0, res_env.stderr)
            env_data = json.loads(res_env.stdout)
            self.assertEqual(env_data["mount"], str(base))
            self.assertEqual(env_data["scan"]["bytes_scanned"], 1500)

    def test_default_scan_roots_portable(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-home-") as td:
            fake_home = str(Path(td))
            with mock.patch.dict(os.environ, {"HOME": fake_home}, clear=False):
                roots = mod.default_scan_roots(fallback=fake_home)
            self.assertIn(os.path.abspath(fake_home), roots)
            self.assertEqual(len(roots), len(set(os.path.realpath(r) for r in roots)))

    def test_text_output_and_plan_flag(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-text-") as td:
            root = Path(td)
            archive_dir = root / "archives"
            protected_dir = root / "live-state"
            _write_sized(archive_dir / "r1" / "data.bin", 2048)
            _write_sized(protected_dir / "keep.bin", 1024)
            _write_sized(root / ".cache" / "npm" / "c.bin", 512)
            env = _clean_env({
                "DISK_AUDIT_ARCHIVE_DIRS": str(archive_dir),
                "DISK_AUDIT_PROTECTED_DIRS": str(protected_dir),
            })

            res_plain = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--min-mb", "0"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15,
            )
            self.assertEqual(res_plain.returncode, 0, res_plain.stderr)
            self.assertIn("disk-audit [", res_plain.stdout)
            self.assertIn("SAFE_ARCHIVE", res_plain.stdout)
            self.assertIn("SAFE_CACHE", res_plain.stdout)
            self.assertIn("PROTECTED", res_plain.stdout)
            self.assertNotIn("Safe Cleanup & Inspection Plan", res_plain.stdout)

            res_plan = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--min-mb", "0", "--plan"],
                capture_output=True,
                text=True,
                env=env,
                timeout=15,
            )
            self.assertEqual(res_plan.returncode, 0, res_plan.stderr)
            self.assertIn("Safe Cleanup & Inspection Plan", res_plan.stdout)
            self.assertIn("npm cache verify", res_plan.stdout)
            self.assertNotIn("rm -rf", res_plan.stdout)

    def test_cross_fs_boundary_not_traversed(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-xfs-") as td:
            root = Path(td)
            _write_sized(root / "keep" / "a.bin", 100)
            _write_sized(root / "external_mount" / "volume" / "huge.bin", 99999)
            root_dev = os.stat(root).st_dev
            orig_scandir = os.scandir

            class _FakeEntry:
                def __init__(self, real_entry: os.DirEntry[str], fake_dev: int | None):
                    self._e = real_entry
                    self._fake_dev = fake_dev
                    self.name = real_entry.name
                    self.path = real_entry.path

                def is_symlink(self) -> bool:
                    return self._e.is_symlink()

                def is_dir(self, follow_symlinks: bool = False) -> bool:
                    return self._e.is_dir(follow_symlinks=follow_symlinks)

                def is_file(self, follow_symlinks: bool = False) -> bool:
                    return self._e.is_file(follow_symlinks=follow_symlinks)

                def stat(self, follow_symlinks: bool = False):
                    st = self._e.stat(follow_symlinks=follow_symlinks)
                    if self._fake_dev is None:
                        return st
                    return type("_FakeStat", (), {
                        "st_dev": self._fake_dev,
                        "st_ino": st.st_ino,
                        "st_nlink": st.st_nlink,
                        "st_size": st.st_size,
                    })()

            class _FakeScanCtx:
                def __init__(self, path: str):
                    self._ctx = orig_scandir(path)

                def __enter__(self):
                    it = self._ctx.__enter__()
                    out = []
                    for e in it:
                        fdev = (root_dev + 999) if e.path.endswith("/external_mount/volume") else None
                        out.append(_FakeEntry(e, fdev))
                    return iter(out)

                def __exit__(self, exc_type, exc, tb):
                    return self._ctx.__exit__(exc_type, exc, tb)

            with mock.patch.dict(os.environ, {}, clear=False):
                with mock.patch.object(mod.os, "scandir", side_effect=lambda p: _FakeScanCtx(str(p))):
                    data = mod.audit_disk_usage(root=str(root), min_mb=0)

            self.assertEqual(data["scan"]["bytes_scanned"], 100)
            self.assertEqual(data["scan"]["cross_fs_skipped"], 1)
            self.assertTrue(any(p.endswith("/external_mount/volume") for p in data["scan"]["cross_fs_mounts"]))

    def test_hardlink_deduplication(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-hlink-") as td:
            root = Path(td)
            src = root / "file_a.bin"
            _write_sized(src, 4096)
            os.link(src, root / "file_b.bin")
            res = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--min-mb", "0", "--json"],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout)
            self.assertEqual(data["scan"]["bytes_scanned"], 4096)
            self.assertEqual(data["scan"]["hardlinks_deduped"], 1)


class TestDiskAuditThresholdsAndErrors(unittest.TestCase):
    def test_warn_crit_thresholds_and_strict_exit_mapping(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-thresh-") as td:
            root = Path(td)
            _write_sized(root / "a.bin", 10)

            cases = (
                (_FakeUsage(1000, 700, 300), "OK", 0),
                (_FakeUsage(1000, 750, 250), "WARN", 1),
                (_FakeUsage(1000, 849, 151), "WARN", 1),
                (_FakeUsage(1000, 850, 150), "CRIT", 2),
                (_FakeUsage(1000, 950, 50), "CRIT", 2),
            )
            for usage, expected_status, expected_rc in cases:
                with self.subTest(used=usage.used, expected_status=expected_status):
                    with mock.patch.object(mod.shutil, "disk_usage", return_value=usage):
                        data = mod.audit_disk_usage(root=str(root), warn_pct=75.0, crit_pct=85.0)
                        self.assertEqual(data["status"], expected_status)
                        self.assertEqual(mod._exit_code_for_status(data["status"]), expected_rc)

            usage = os.statvfs(root)
            used = (usage.f_blocks - usage.f_bfree) * usage.f_frsize
            free = usage.f_bavail * usage.f_frsize
            df_pct = (used / (used + free) * 100.0) if (used + free) > 0 else 0.0

            ok_warn = min(100.0, max(df_pct + 5.0, 99.0))
            ok_crit = min(100.0, max(ok_warn, 100.0))
            if df_pct < ok_warn:
                res_ok = subprocess.run(
                    [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--warn-pct", f"{ok_warn:.2f}", "--crit-pct", f"{ok_crit:.2f}", "--strict-exit"],
                    capture_output=True,
                    text=True,
                    env=_clean_env(),
                    timeout=15,
                )
                self.assertEqual(res_ok.returncode, 0, res_ok.stderr)

            if 1.0 < df_pct < 99.0:
                res_warn = subprocess.run(
                    [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--warn-pct", "0", "--crit-pct", "100", "--strict-exit"],
                    capture_output=True,
                    text=True,
                    env=_clean_env(),
                    timeout=15,
                )
                self.assertEqual(res_warn.returncode, 1, res_warn.stderr)
                res_warn_default = subprocess.run(
                    [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--warn-pct", "0", "--crit-pct", "100"],
                    capture_output=True,
                    text=True,
                    env=_clean_env(),
                    timeout=15,
                )
                self.assertEqual(res_warn_default.returncode, 0, res_warn_default.stderr)

            res_crit = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--warn-pct", "0", "--crit-pct", "0", "--strict-exit"],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res_crit.returncode, 2, res_crit.stderr)

            res_crit_default = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--warn-pct", "0", "--crit-pct", "0"],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res_crit_default.returncode, 0, res_crit_default.stderr)

    def test_permission_error_handled_gracefully(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-perm-") as td:
            root = Path(td)
            _write_sized(root / "ok" / "file.bin", 512)
            _write_sized(root / "restricted" / "secret.bin", 256)

            orig_scandir = os.scandir

            def _deny_restricted(path):
                if str(path).endswith("/restricted"):
                    raise PermissionError(13, "Permission denied", str(path))
                return orig_scandir(path)

            with mock.patch.object(mod.os, "scandir", side_effect=_deny_restricted):
                data = mod.audit_disk_usage(root=str(root), min_mb=0)

            self.assertEqual(data["permission_errors"], 1)
            self.assertEqual(len(data["permission_error_samples"]), 1)
            self.assertIn("restricted", data["permission_error_samples"][0])
            self.assertEqual(data["scan"]["bytes_scanned"], 512)

            if os.geteuid() != 0:
                locked = root / "chmod_locked"
                _write_sized(locked / "hidden.bin", 128)
                os.chmod(locked, 0o000)
                try:
                    res = subprocess.run(
                        [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--min-mb", "0", "--json"],
                        capture_output=True,
                        text=True,
                        env=_clean_env(),
                        timeout=15,
                    )
                    self.assertEqual(res.returncode, 0, res.stderr)
                    payload = json.loads(res.stdout)
                    self.assertGreaterEqual(payload["permission_errors"], 1)
                    self.assertEqual(payload["scan"]["bytes_scanned"], 512 + 256)
                finally:
                    os.chmod(locked, 0o700)

    def test_soft_deadline_sets_timed_out(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-timeout-") as td:
            root = Path(td)
            for idx in range(5):
                _write_sized(root / f"d{idx}" / "f.bin", 100)

            ticks = iter([0.0, 0.0, 10.0, 10.0, 10.0])

            def _fake_mono() -> float:
                return next(ticks, 10.0)

            data = mod.audit_disk_usage(root=str(root), min_mb=0, timeout_sec=1.0, monotonic_fn=_fake_mono)
            self.assertTrue(data["scan"]["timed_out"])
            self.assertGreater(data["scan"]["pending_dirs"], 0)

    def test_ext4_pct_mode_df_vs_total(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-pct-") as td:
            ext4 = _FakeUsage(total=1000, used=740, free=200)
            with mock.patch.object(mod.shutil, "disk_usage", return_value=ext4):
                r_df = mod.audit_disk_usage(root=td, warn_pct=75.0, crit_pct=85.0, pct_mode="df")
                r_tot = mod.audit_disk_usage(root=td, warn_pct=75.0, crit_pct=85.0, pct_mode="total")
            self.assertEqual(r_df["disk"]["df_used_pct"], 78.72)
            self.assertEqual(r_df["status"], "WARN")
            self.assertEqual(r_tot["disk"]["total_used_pct"], 74.0)
            self.assertEqual(r_tot["status"], "OK")

    def test_invalid_arguments_exit_two(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-bad-") as td:
            missing = str(Path(td) / "no-such-dir")
            not_a_dir = Path(td) / "plain.txt"
            _write_sized(not_a_dir, 4)
            for bad_args in (
                ["--root", missing],
                ["--path", missing],
                ["--root", str(not_a_dir)],
                ["--mount", missing],
                ["--root", td, "--warn-pct", "90", "--crit-pct", "80"],
                ["--root", td, "--top", "-1"],
                ["--root", td, "--max-depth", "0"],
                ["--root", td, "--min-mb", "-5"],
                ["--root", td, "--timeout-sec", "-1"],
                ["--root", td, "--pct-mode", "bogus"],
                ["--root", td, "--mi"],
            ):
                with self.subTest(args=bad_args):
                    res = subprocess.run(
                        [sys.executable, "-B", str(SCRIPT_PATH), *bad_args],
                        capture_output=True,
                        text=True,
                        env=_clean_env(),
                        timeout=15,
                    )
                    self.assertEqual(res.returncode, 2, f"expected rc=2 for {bad_args}, got {res.returncode}")


class TestDiskAuditKitIntegration(unittest.TestCase):
    def test_kit_ls_and_help_include_disk_audit(self) -> None:
        env = _clean_env({"EVO_BIN": str(TOOLKIT_ROOT / "bin" / "__nonexistent_evo__")})
        res_ls = subprocess.run(
            [str(KIT_BIN), "ls", "--json"],
            capture_output=True,
            text=True,
            env=env,
            timeout=15,
        )
        self.assertEqual(res_ls.returncode, 0, res_ls.stderr)
        payload = json.loads(res_ls.stdout)
        matches = [s for s in payload["skills"] if s["name"] == "disk-audit"]
        self.assertEqual(len(matches), 1, f"expected disk-audit in kit ls: {payload}")
        self.assertTrue(matches[0]["executable"])
        self.assertEqual(matches[0]["smokeTest"], "tests/test_disk_audit.py")

        res_help = subprocess.run(
            [str(KIT_BIN), "help", "disk-audit"],
            capture_output=True,
            text=True,
            env=env,
            timeout=15,
        )
        self.assertEqual(res_help.returncode, 0, res_help.stderr)
        self.assertIn("disk-audit", res_help.stdout)
        self.assertIn("--plan", res_help.stdout)
        self.assertIn("--path", res_help.stdout)

    def test_kit_test_disk_audit_passes(self) -> None:
        if os.environ.get("DISK_AUDIT_IN_KIT_TEST") == "1":
            self.skipTest("already running inside kit test disk-audit")
        env = _clean_env({"DISK_AUDIT_IN_KIT_TEST": "1"})
        res = subprocess.run(
            [str(KIT_BIN), "test", "disk-audit"],
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        self.assertEqual(res.returncode, 0, res.stdout + "\n" + res.stderr)
        self.assertIn("[PASS] disk-audit", res.stdout)
        self.assertIn("kit test summary: 1 passed, 0 failed", res.stdout)


class TestDiskAuditPerfPriorityAndExtensions(unittest.TestCase):
    def test_dir_classification_cache_avoids_per_file_classify_path(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-cache-") as td:
            root = Path(td)
            cache_dir = root / "home" / "sample" / ".cache" / "pip"
            for idx in range(30):
                _write_sized(cache_dir / f"wheel_{idx:02d}.whl", 100)
            # File-level PROTECTED inside SAFE_CACHE must still override directory classification.
            _write_sized(cache_dir / "secret.sqlite", 250)
            _write_sized(cache_dir / ".env", 50)
            # Exact file match in DISK_AUDIT_PROTECTED_DIRS must also override SAFE_CACHE.
            exact_prot_file = cache_dir / "pinned.bin"
            _write_sized(exact_prot_file, 120)
            # Directory-level configured_protected / configured_archive must also work with cache.
            prot_dir = root / "live-state"
            arch_dir = root / "archives"
            _write_sized(prot_dir / "keep.bin", 400)
            _write_sized(arch_dir / "old.tar", 600)

            orig_rel = mod._classify_rel_parts
            with (
                mock.patch.object(mod, "_classify_rel_parts", wraps=orig_rel) as spy_rel,
                mock.patch.object(
                    mod,
                    "classify_path",
                    side_effect=AssertionError("classify_path should not be called in hot loop"),
                ),
            ):
                data = mod.audit_disk_usage(
                    root=str(root),
                    min_mb=0,
                    protected_dirs=[str(prot_dir), str(exact_prot_file)],
                    archive_dirs=[str(arch_dir)],
                )

            # Only directories + 1 exact-file configured_protected lookup — far fewer than 35 files.
            self.assertEqual(spy_rel.call_count, data["scan"]["dirs_scanned"] + 1)
            self.assertEqual(data["scan"]["files_scanned"], 35)
            by_id = {b["id"]: b for b in data["buckets"]}
            self.assertEqual(by_id["cache_pip"]["bytes"], 3000)
            self.assertEqual(by_id["sqlite_databases"]["bytes"], 250)
            self.assertEqual(by_id["credentials_auth"]["bytes"], 50)
            self.assertEqual(by_id["configured_protected"]["bytes"], 520)
            self.assertEqual(by_id["configured_archive"]["bytes"], 600)

    def test_git_detection_in_memory_without_lexists(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-git-") as td:
            root = Path(td)
            # Directory .git with sibling files before & after alphabetically
            _write_sized(root / "repo_dir" / "aaa_before.bin", 400)
            _write_sized(root / "repo_dir" / ".git" / "HEAD", 20)
            _write_sized(root / "repo_dir" / "zzz_after" / "code.py", 300)
            # File .git (git worktree / submodule pointer)
            _write_sized(root / "repo_file" / "aaa_wt.bin", 500)
            _write_sized(root / "repo_file" / ".git", 30)

            with mock.patch.object(
                mod.os.path,
                "lexists",
                side_effect=AssertionError("os.path.lexists must not be called"),
            ):
                data = mod.audit_disk_usage(root=str(root), min_mb=0)

            by_id = {b["id"]: b for b in data["buckets"]}
            self.assertIn("git_worktrees", by_id)
            self.assertEqual(by_id["git_worktrees"]["safety"], "PROTECTED")
            self.assertEqual(by_id["git_worktrees"]["bytes"], 400 + 20 + 300 + 500 + 30)

    def test_dual_priority_queue_for_root_slash_and_incomplete_top_dirs(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-prio-") as td:
            backing = Path(td)
            _write_sized(backing / "usr" / "share" / "doc.txt", 500)
            _write_sized(backing / "tmp" / "junk.bin", 600)
            _write_sized(backing / "etc" / "conf.ini", 100)
            _write_sized(backing / "snap" / "pkg" / "a.bin", 200)
            _write_sized(backing / "home" / "sample" / "Documents" / "big.bin", 4096)
            _write_sized(backing / "var" / "log" / "sys.log", 800)
            _write_sized(backing / "opt" / "app.bin", 300)

            real_dev = os.stat(backing).st_dev
            orig_scandir = os.scandir
            visited: list[str] = []

            def _to_backing(vpath: str) -> Path:
                rel = vpath.lstrip("/")
                return backing / rel if rel else backing

            class _VirtEntry:
                def __init__(self, real_entry: os.DirEntry[str], vparent: str):
                    self._e = real_entry
                    self.name = real_entry.name
                    self.path = f"/{real_entry.name}" if vparent == "/" else f"{vparent}/{real_entry.name}"

                def is_symlink(self) -> bool:
                    return self._e.is_symlink()

                def is_dir(self, follow_symlinks: bool = False) -> bool:
                    return self._e.is_dir(follow_symlinks=follow_symlinks)

                def is_file(self, follow_symlinks: bool = False) -> bool:
                    return self._e.is_file(follow_symlinks=follow_symlinks)

                def stat(self, follow_symlinks: bool = False):
                    return self._e.stat(follow_symlinks=follow_symlinks)

            class _VirtScanCtx:
                def __init__(self, vpath: str):
                    visited.append(vpath)
                    self._vpath = vpath
                    self._ctx = orig_scandir(_to_backing(vpath))

                def __enter__(self):
                    it = self._ctx.__enter__()
                    # Deliberately yield low-priority dirs first to prove q_hi beats scandir order.
                    raw = sorted(list(it), key=lambda e: (0 if e.name in ("usr", "tmp", "etc", "snap") else 1, e.name))
                    return iter([_VirtEntry(e, self._vpath) for e in raw])

                def __exit__(self, exc_type, exc, tb):
                    return self._ctx.__exit__(exc_type, exc, tb)

            fake_root_stat = type("_RootStat", (), {"st_dev": real_dev})()
            with (
                mock.patch.object(mod.os, "scandir", side_effect=lambda p: _VirtScanCtx(str(p))),
                mock.patch.object(mod.os, "stat", return_value=fake_root_stat),
                mock.patch.object(mod.os.path, "exists", return_value=True),
                mock.patch.object(mod.os.path, "isdir", return_value=True),
                mock.patch.object(mod.shutil, "disk_usage", return_value=_FakeUsage(10_000, 6_000, 4_000)),
            ):
                # 1. Full scan: all high-priority dirs & subdirs must be visited before any low-priority dir.
                data_full = mod.audit_disk_usage(root="/", min_mb=0, timeout_sec=0)

            self.assertFalse(data_full["scan"]["timed_out"])
            self.assertEqual(data_full["scan"]["incomplete_top_dirs"], [])
            sample_home = "/" + "home" + "/sample"
            sample_docs = sample_home + "/Documents"
            hi_indices = [visited.index(p) for p in ("/home", sample_home, sample_docs, "/var", "/var/log", "/opt")]
            lo_indices = [visited.index(p) for p in ("/usr", "/tmp", "/etc", "/snap")]
            self.assertLess(max(hi_indices), min(lo_indices), f"high-prio must finish before low-prio: {visited}")

            # 2. Timed-out scan: stop right after q_hi finishes (7 dirs: /, /home, /opt, /var, <home>/sample, /var/log, <home>/sample/Documents).
            visited.clear()
            # mono calls: start_mono + 7 loop-top checks before 8th hits deadline
            ticks = iter([0.0] + [0.1] * 7 + [5.0] * 10)
            with (
                mock.patch.object(mod.os, "scandir", side_effect=lambda p: _VirtScanCtx(str(p))),
                mock.patch.object(mod.os, "stat", return_value=fake_root_stat),
                mock.patch.object(mod.os.path, "exists", return_value=True),
                mock.patch.object(mod.os.path, "isdir", return_value=True),
                mock.patch.object(mod.shutil, "disk_usage", return_value=_FakeUsage(10_000, 6_000, 4_000)),
            ):
                data_to = mod.audit_disk_usage(
                    root="/",
                    min_mb=0,
                    timeout_sec=1.0,
                    monotonic_fn=lambda: next(ticks, 5.0),
                )

            self.assertTrue(data_to["scan"]["timed_out"])
            self.assertEqual(data_to["scan"]["incomplete_top_dirs"], ["/etc", "/snap", "/tmp", "/usr"])
            # <home>/sample/Documents (4096) + /var/log (800) + /opt (300) were all captured before timeout!
            self.assertEqual(data_to["scan"]["bytes_scanned"], 4096 + 800 + 300)

    def test_exclude_flag_repeatable_multi_root_and_validation(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-excl-") as td:
            root = Path(td)
            _write_sized(root / "keep" / "ok.bin", 1000)
            _write_sized(root / "skip_abs" / "big.bin", 9000)
            _write_sized(root / "nested" / "skip_rel" / "huge.bin", 8000)
            _write_sized(root / "nested" / "stay.bin", 500)

            res = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(SCRIPT_PATH),
                    "--root",
                    str(root),
                    "--min-mb",
                    "0",
                    "--exclude",
                    str(root / "skip_abs"),
                    "--exclude",
                    "nested/skip_rel",
                    "--json",
                ],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            data = json.loads(res.stdout)
            self.assertEqual(data["scan"]["bytes_scanned"], 1500)
            self.assertEqual(data["scan"]["excluded_skipped"], 2)
            self.assertEqual(
                data["limits"]["exclude"],
                sorted([str(root / "skip_abs"), str(root / "nested" / "skip_rel")]),
            )

            # Multi-root relative --exclude applies to each root.
            root_a = root / "multi-a"
            root_b = root / "multi-b"
            _write_sized(root_a / "keep.bin", 200)
            _write_sized(root_a / "drop" / "x.bin", 5000)
            _write_sized(root_b / "keep.bin", 300)
            _write_sized(root_b / "drop" / "y.bin", 6000)
            res_multi = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(SCRIPT_PATH),
                    "--path",
                    str(root_a),
                    "--path",
                    str(root_b),
                    "--min-mb",
                    "0",
                    "--exclude",
                    "drop",
                    "--json",
                ],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res_multi.returncode, 0, res_multi.stderr)
            multi_data = json.loads(res_multi.stdout)
            self.assertEqual(multi_data["scan"]["bytes_scanned"], 500)
            self.assertEqual(multi_data["scan"]["excluded_skipped"], 2)

            # Empty --exclude must fail with exit code 2
            res_bad = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(root), "--exclude", "   "],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res_bad.returncode, 2)

    def test_incomplete_top_dirs_in_text_output(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-inc-text-") as td:
            root = Path(td)
            for name in ("alpha", "beta", "gamma"):
                _write_sized(root / name / "f.bin", 100)
            ticks = iter([0.0, 0.0, 10.0, 10.0, 10.0])
            data = mod.audit_disk_usage(
                root=str(root),
                min_mb=0,
                timeout_sec=1.0,
                monotonic_fn=lambda: next(ticks, 10.0),
            )
            self.assertTrue(data["scan"]["timed_out"])
            self.assertEqual(
                data["scan"]["incomplete_top_dirs"],
                sorted([str(root / "alpha"), str(root / "beta"), str(root / "gamma")]),
            )
            import io
            buf = io.StringIO()
            with mock.patch.object(mod.sys, "stdout", buf):
                mod._print_text(data, show_plan=False)
            out = buf.getvalue()
            self.assertIn("incomplete_top_dirs:", out)
            self.assertIn(str(root / "alpha"), out)

    def test_disk_audit_path_env_fallback_and_precedence(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-envpath-") as td:
            base = Path(td)
            dir_path = base / "via-path"
            dir_root = base / "via-root"
            dir_roots_a = base / "via-roots-a"
            dir_roots_b = base / "via-roots-b"
            dir_cli = base / "via-cli"
            _write_sized(dir_path / "a.bin", 120)
            _write_sized(dir_root / "b.bin", 230)
            _write_sized(dir_roots_a / "c.bin", 340)
            _write_sized(dir_roots_b / "d.bin", 450)
            _write_sized(dir_cli / "e.bin", 560)

            # 1. DISK_AUDIT_PATH alone acts as fallback root & mount.
            res_path = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--min-mb", "0", "--json"],
                capture_output=True,
                text=True,
                env=_clean_env({"DISK_AUDIT_PATH": str(dir_path)}),
                timeout=15,
            )
            self.assertEqual(res_path.returncode, 0, res_path.stderr)
            data_path = json.loads(res_path.stdout)
            self.assertEqual(data_path["scan_roots"], [str(dir_path)])
            self.assertEqual(data_path["mount"], str(dir_path))
            self.assertEqual(data_path["scan"]["bytes_scanned"], 120)

            # 2. DISK_AUDIT_ROOT takes precedence over DISK_AUDIT_PATH.
            res_root = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--min-mb", "0", "--json"],
                capture_output=True,
                text=True,
                env=_clean_env({
                    "DISK_AUDIT_ROOT": str(dir_root),
                    "DISK_AUDIT_PATH": str(dir_path),
                }),
                timeout=15,
            )
            self.assertEqual(res_root.returncode, 0, res_root.stderr)
            data_root = json.loads(res_root.stdout)
            self.assertEqual(data_root["scan_roots"], [str(dir_root)])
            self.assertEqual(data_root["mount"], str(dir_root))
            self.assertEqual(data_root["scan"]["bytes_scanned"], 230)

            # 3. DISK_AUDIT_ROOTS takes precedence over both DISK_AUDIT_ROOT and DISK_AUDIT_PATH.
            res_roots = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--min-mb", "0", "--json"],
                capture_output=True,
                text=True,
                env=_clean_env({
                    "DISK_AUDIT_ROOTS": os.pathsep.join([str(dir_roots_a), str(dir_roots_b)]),
                    "DISK_AUDIT_ROOT": str(dir_root),
                    "DISK_AUDIT_PATH": str(dir_path),
                }),
                timeout=15,
            )
            self.assertEqual(res_roots.returncode, 0, res_roots.stderr)
            data_roots = json.loads(res_roots.stdout)
            self.assertEqual(sorted(data_roots["scan_roots"]), sorted([str(dir_roots_a), str(dir_roots_b)]))
            self.assertEqual(data_roots["scan"]["bytes_scanned"], 340 + 450)

            # 4. Explicit --root overrides DISK_AUDIT_PATH.
            res_cli = subprocess.run(
                [sys.executable, "-B", str(SCRIPT_PATH), "--root", str(dir_cli), "--min-mb", "0", "--json"],
                capture_output=True,
                text=True,
                env=_clean_env({"DISK_AUDIT_PATH": str(dir_path)}),
                timeout=15,
            )
            self.assertEqual(res_cli.returncode, 0, res_cli.stderr)
            data_cli = json.loads(res_cli.stdout)
            self.assertEqual(data_cli["scan_roots"], [str(dir_cli)])
            self.assertEqual(data_cli["mount"], str(dir_cli))
            self.assertEqual(data_cli["scan"]["bytes_scanned"], 560)

    def test_dual_priority_queue_with_root_excludes(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-prio-excl-") as td:
            backing = Path(td)
            home_name = "home"
            home_dir = "/" + home_name
            _write_sized(backing / "usr" / "share" / "doc.txt", 500)
            _write_sized(backing / "tmp" / "junk.bin", 600)
            _write_sized(backing / "etc" / "conf.ini", 100)
            _write_sized(backing / "snap" / "pkg" / "a.bin", 200)
            _write_sized(backing / home_name / "sample" / "Documents" / "big.bin", 4096)
            _write_sized(backing / "var" / "log" / "sys.log", 800)
            _write_sized(backing / "opt" / "app.bin", 300)

            real_dev = os.stat(backing).st_dev
            orig_scandir = os.scandir
            visited: list[str] = []

            def _to_backing(vpath: str) -> Path:
                rel = vpath.lstrip("/")
                return backing / rel if rel else backing

            class _VirtEntry:
                def __init__(self, real_entry: os.DirEntry[str], vparent: str):
                    self._e = real_entry
                    self.name = real_entry.name
                    self.path = f"/{real_entry.name}" if vparent == "/" else f"{vparent}/{real_entry.name}"

                def is_symlink(self) -> bool:
                    return self._e.is_symlink()

                def is_dir(self, follow_symlinks: bool = False) -> bool:
                    return self._e.is_dir(follow_symlinks=follow_symlinks)

                def is_file(self, follow_symlinks: bool = False) -> bool:
                    return self._e.is_file(follow_symlinks=follow_symlinks)

                def stat(self, follow_symlinks: bool = False):
                    return self._e.stat(follow_symlinks=follow_symlinks)

            class _VirtScanCtx:
                def __init__(self, vpath: str):
                    visited.append(vpath)
                    self._vpath = vpath
                    self._ctx = orig_scandir(_to_backing(vpath))

                def __enter__(self):
                    it = self._ctx.__enter__()
                    # Deliberately yield low-priority dirs first to prove q_hi beats scandir order.
                    raw = sorted(list(it), key=lambda e: (0 if e.name in ("usr", "tmp", "etc", "snap") else 1, e.name))
                    return iter([_VirtEntry(e, self._vpath) for e in raw])

                def __exit__(self, exc_type, exc, tb):
                    return self._ctx.__exit__(exc_type, exc, tb)

            fake_root_stat = type("_RootStat", (), {"st_dev": real_dev})()
            excludes = [home_dir, "/usr"]
            with (
                mock.patch.object(mod.os, "scandir", side_effect=lambda p: _VirtScanCtx(str(p))),
                mock.patch.object(mod.os, "stat", return_value=fake_root_stat),
                mock.patch.object(mod.os.path, "exists", return_value=True),
                mock.patch.object(mod.os.path, "isdir", return_value=True),
                mock.patch.object(mod.shutil, "disk_usage", return_value=_FakeUsage(10_000, 6_000, 4_000)),
            ):
                # 1. Full scan with one high-prio and one low-prio root excluded.
                data_full = mod.audit_disk_usage(root="/", exclude=excludes, min_mb=0, timeout_sec=0)

            self.assertFalse(data_full["scan"]["timed_out"])
            self.assertEqual(data_full["scan"]["excluded_skipped"], 2)
            self.assertEqual(data_full["limits"]["exclude"], sorted(excludes))
            self.assertNotIn(home_dir, visited)
            self.assertNotIn(home_dir + "/sample", visited)
            self.assertNotIn("/usr", visited)
            hi_indices = [visited.index(p) for p in ("/var", "/var/log", "/opt")]
            lo_indices = [visited.index(p) for p in ("/tmp", "/etc", "/snap")]
            self.assertLess(max(hi_indices), min(lo_indices), f"remaining q_hi must finish before q_lo: {visited}")
            self.assertEqual(data_full["scan"]["bytes_scanned"], 800 + 300 + 600 + 100 + 200)

            # 2. Timed-out scan stopping right after remaining q_hi (4 dirs: /, /opt, /var, /var/log).
            visited.clear()
            ticks = iter([0.0] + [0.1] * 4 + [5.0] * 10)
            with (
                mock.patch.object(mod.os, "scandir", side_effect=lambda p: _VirtScanCtx(str(p))),
                mock.patch.object(mod.os, "stat", return_value=fake_root_stat),
                mock.patch.object(mod.os.path, "exists", return_value=True),
                mock.patch.object(mod.os.path, "isdir", return_value=True),
                mock.patch.object(mod.shutil, "disk_usage", return_value=_FakeUsage(10_000, 6_000, 4_000)),
            ):
                data_to = mod.audit_disk_usage(
                    root="/",
                    exclude=excludes,
                    min_mb=0,
                    timeout_sec=1.0,
                    monotonic_fn=lambda: next(ticks, 5.0),
                )

            self.assertTrue(data_to["scan"]["timed_out"])
            self.assertEqual(data_to["scan"]["excluded_skipped"], 2)
            self.assertEqual(data_to["scan"]["incomplete_top_dirs"], ["/etc", "/snap", "/tmp"])
            self.assertEqual(data_to["scan"]["bytes_scanned"], 800 + 300)

    def test_fair_roots_prevents_starvation_and_tracks_incomplete_top_dirs(self) -> None:
        mod = _load_mod()
        with tempfile.TemporaryDirectory(prefix="disk-audit-fair-roots-") as td:
            base = Path(td)
            root_a = base / "root_a"
            root_b = base / "root_b"
            _write_sized(root_a / "a1" / "f1.bin", 100)
            _write_sized(root_a / "a2" / "f2.bin", 200)
            _write_sized(root_a / "a3" / "f3.bin", 300)
            _write_sized(root_b / "b1" / "g1.bin", 4096)

            # Fair multi-root budget (default): root_a gets half of 10s (deadline=5.0s),
            # times out after scanning root_a + 1 child, leaving root_b plenty of budget.
            fair_ticks = iter([0.0, 0.0, 1.0, 2.0, 5.5, 5.5, 6.0, 7.0, 7.5])
            data_fair = mod.audit_disk_usage(
                roots=[str(root_a), str(root_b)],
                min_mb=0,
                timeout_sec=10.0,
                monotonic_fn=lambda: next(fair_ticks, 7.5),
            )
            self.assertTrue(data_fair["limits"]["fair_roots"])
            self.assertTrue(data_fair["scan"]["timed_out"])
            self.assertEqual(data_fair["scan"]["pending_dirs"], 2)
            top_paths_fair = {row["path"] for row in data_fair["top_dirs"]}
            self.assertIn(str(root_b / "b1"), top_paths_fair)
            inc_fair = data_fair["scan"]["incomplete_top_dirs"]
            self.assertEqual(len(inc_fair), 2)
            self.assertTrue(all(p.startswith(str(root_a) + os.sep) for p in inc_fair))
            self.assertNotIn(str(root_b), inc_fair)
            self.assertNotIn(str(root_b / "b1"), inc_fair)

            # Sequential shared budget (--no-fair-roots): root_a exhausts the full 10s
            # deadline, starving root_b and recording root_b in incomplete_top_dirs.
            seq_ticks = iter([0.0, 0.0, 1.0, 11.0, 11.5])
            data_seq = mod.audit_disk_usage(
                roots=[str(root_a), str(root_b)],
                min_mb=0,
                timeout_sec=10.0,
                fair_roots=False,
                monotonic_fn=lambda: next(seq_ticks, 11.5),
            )
            self.assertFalse(data_seq["limits"]["fair_roots"])
            self.assertTrue(data_seq["scan"]["timed_out"])
            self.assertEqual(data_seq["scan"]["pending_dirs"], 4)
            top_paths_seq = {row["path"] for row in data_seq["top_dirs"]}
            self.assertNotIn(str(root_b / "b1"), top_paths_seq)
            inc_seq = data_seq["scan"]["incomplete_top_dirs"]
            self.assertIn(str(root_b), inc_seq)
            self.assertEqual(
                inc_seq,
                sorted([str(root_a / "a1"), str(root_a / "a2"), str(root_a / "a3"), str(root_b)]),
            )

    def test_cli_fair_roots_flags_and_text_output(self) -> None:
        with tempfile.TemporaryDirectory(prefix="disk-audit-cli-fair-") as td:
            base = Path(td)
            root_a = base / "r1"
            root_b = base / "r2"
            _write_sized(root_a / "x.bin", 128)
            _write_sized(root_b / "y.bin", 256)

            res_default = subprocess.run(
                [
                    sys.executable, "-B", str(SCRIPT_PATH),
                    "--root", str(root_a), "--root", str(root_b),
                    "--min-mb", "0", "--json",
                ],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res_default.returncode, 0, res_default.stderr)
            data_default = json.loads(res_default.stdout)
            self.assertTrue(data_default["limits"]["fair_roots"])
            self.assertEqual(data_default["scan"]["bytes_scanned"], 128 + 256)

            res_no_fair = subprocess.run(
                [
                    sys.executable, "-B", str(SCRIPT_PATH),
                    "--root", str(root_a), "--root", str(root_b),
                    "--no-fair-roots", "--min-mb", "0", "--json",
                ],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res_no_fair.returncode, 0, res_no_fair.stderr)
            data_no_fair = json.loads(res_no_fair.stdout)
            self.assertFalse(data_no_fair["limits"]["fair_roots"])

            res_text = subprocess.run(
                [
                    sys.executable, "-B", str(SCRIPT_PATH),
                    "--root", str(root_a), "--root", str(root_b),
                    "--fair-roots", "--min-mb", "0",
                ],
                capture_output=True,
                text=True,
                env=_clean_env(),
                timeout=15,
            )
            self.assertEqual(res_text.returncode, 0, res_text.stderr)
            self.assertIn("fair_roots=True", res_text.stdout)


if __name__ == "__main__":
    unittest.main()
