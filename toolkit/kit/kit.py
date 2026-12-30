#!/usr/bin/env python3
"""kit — Executable skill toolbox dispatcher for Self Evolution."""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path

TOOLKIT_ROOT = Path(__file__).resolve().parent.parent
KIT_ROOT = Path(os.environ.get("KIT_HOME") or Path(__file__).resolve().parent)
REGISTRY_PATH = Path(os.environ.get("KIT_REGISTRY") or (KIT_ROOT / "registry.json"))
SCRIPTS_DIR = Path(os.environ.get("KIT_SCRIPTS_DIR") or (KIT_ROOT / "scripts"))
EVO_BIN = Path(os.environ.get("EVO_BIN") or (TOOLKIT_ROOT / "bin" / "evo"))


def load_registry(registry_path: Path = REGISTRY_PATH) -> list[dict]:
    if not registry_path.is_file():
        return []
    data = json.loads(registry_path.read_text(encoding="utf-8"))
    skills = data.get("skills", [])
    return [s for s in skills if isinstance(s, dict) and s.get("name")]


def query_kit_usage_30d(evo_bin: Path = EVO_BIN) -> dict[str, dict]:
    """Query possible invocations in command text via `evo stats --hours 720 --json`."""
    if not evo_bin.is_file():
        return {}
    try:
        res = subprocess.run(
            [str(evo_bin), "stats", "--stream", "all", "--hours", "720", "--json"],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode != 0:
            return {}
        data = json.loads(res.stdout)
        return data.get("kitUsage") or {}
    except Exception:
        return {}


def parse_created_age_days(raw: str) -> float | None:
    if not raw:
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        created = dt.datetime.fromisoformat(s)
        if created.tzinfo is None:
            created = created.replace(tzinfo=dt.timezone.utc)
        now = dt.datetime.now(dt.timezone.utc)
        return (now - created).total_seconds() / 86400.0
    except ValueError:
        return None


def record_invocation(skill: str, exit_code: int) -> None:
    """Opt-in, local execution receipts contain no paths, arguments or output."""
    path = os.environ.get("KIT_RECEIPTS")
    if not path or not re.fullmatch(r"[a-z][a-z0-9_-]{0,79}", skill):
        return
    row = {"ts": dt.datetime.now(dt.timezone.utc).isoformat(), "skill": skill, "exit": exit_code}
    try:
        dest = Path(path)
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with dest.open("a", encoding="utf-8") as output:
            output.write(json.dumps(row, separators=(",", ":")) + "\n")
    except OSError:
        print("kit: could not record the execution receipt", file=sys.stderr)


def executions_30d() -> dict[str, dict[str, int]] | None:
    path = os.environ.get("KIT_RECEIPTS")
    if not path:
        return None
    counts: dict[str, dict[str, int]] = {}
    try:
        with Path(path).open(encoding="utf-8") as f:
            for line in f:
                if not line.strip():
                    continue
                row = json.loads(line)
                age = parse_created_age_days(row.get("ts", ""))
                if age is None or not 0 <= age <= 30 or type(row.get("exit")) is not int:
                    continue
                tally = counts.setdefault(row["skill"], {"returned": 0, "exitZero": 0})
                tally["returned"] += 1
                tally["exitZero"] += int(row["exit"] == 0)
    except (ValueError, KeyError, TypeError, AttributeError, OSError):
        return None
    return counts


def cmd_ls(as_json: bool = False) -> int:
    skills = load_registry()
    usage = query_kit_usage_30d()
    observed = executions_30d()
    items = []
    for sk in skills:
        name = sk["name"]
        u = usage.get(name, {})
        calls_30d = int(u.get("30d", 0))
        calls_7d = int(u.get("7d", 0))
        age_days = parse_created_age_days(sk.get("createdAt", ""))
        receipts = observed.get(name, {"returned": 0, "exitZero": 0}) if observed is not None else None
        stale = bool(age_days is not None and age_days >= 30.0 and calls_30d == 0
                     and receipts is not None and receipts["returned"] == 0)
        script_path = SCRIPTS_DIR / name
        items.append({
            "name": name,
            "summary": sk.get("summary", ""),
            "sourceRun": sk.get("sourceRun", ""),
            "createdAt": sk.get("createdAt", ""),
            "smokeTest": sk.get("smokeTest", ""),
            "executable": script_path.is_file(),
            "callsBasis": "command_text",
            "executions30d": receipts,
            "calls7d": calls_7d,
            "calls30d": calls_30d,
            "staleCandidate": stale,
        })

    if as_json:
        print(json.dumps({"kitRoot": str(KIT_ROOT), "count": len(items), "skills": items}, ensure_ascii=False, indent=2))
        return 0

    if not items:
        print("(no registered skills)")
        return 0

    for it in items:
        counts = it["executions30d"]
        exits = f"{counts['exitZero']}/{counts['returned']}" if counts else "unknown"
        stale_tag = " [stale-candidate]" if it["staleCandidate"] else ""
        print(
            f"{it['name']:<14} | command hints 7d={it['calls7d']:<3} 30d={it['calls30d']:<3} | "
            f"exit-zero/returned(30d)={exits} | src={it['sourceRun']}{stale_tag}"
        )
        print(f"  {it['summary']}")
    return 0


def cmd_help(skill_name: str | None) -> int:
    if not skill_name:
        print(
            "usage: kit <command|skill> [args...]\n\n"
            "Commands:\n"
            "  kit ls [--json]         List command hints and optional local execution counts\n"
            "  kit help <name>         Show --help for a skill\n"
            "  kit test [<name>]       Run smoke tests for one or all skills\n"
            "  kit <name> [args...]    Execute <KIT_HOME>/scripts/<name>\n"
        )
        return 0
    script = SCRIPTS_DIR / skill_name
    if not script.is_file():
        print(f"kit error: unknown skill '{skill_name}'", file=sys.stderr)
        return 2
    res = subprocess.run([str(script), "--help"])
    return res.returncode


def cmd_test(skill_name: str | None) -> int:
    skills = load_registry()
    if skill_name:
        skills = [s for s in skills if s["name"] == skill_name]
        if not skills:
            print(f"kit test error: unknown skill '{skill_name}'", file=sys.stderr)
            return 2

    passed = 0
    failed = 0
    for sk in skills:
        name = sk["name"]
        rel_test = sk.get("smokeTest")
        if not rel_test:
            print(f"[SKIP] {name}: no smokeTest configured")
            continue
        test_path = (TOOLKIT_ROOT / rel_test) if not (KIT_ROOT / rel_test).is_file() else (KIT_ROOT / rel_test)
        if not test_path.is_file():
            print(f"[FAIL] {name}: missing smoke test {test_path}")
            failed += 1
            continue
        print(f"=== kit test: {name} ({rel_test}) ===", flush=True)
        res = subprocess.run([sys.executable, str(test_path)])
        if res.returncode == 0:
            print(f"[PASS] {name}")
            passed += 1
        else:
            print(f"[FAIL] {name} (exit={res.returncode})")
            failed += 1

    print(f"=== kit test summary: {passed} passed, {failed} failed ===")
    return 0 if failed == 0 else 1


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help"):
        return cmd_help(None)

    cmd = args[0]
    rest = args[1:]
    if cmd == "ls":
        ap = argparse.ArgumentParser(prog="kit ls")
        ap.add_argument("--json", action="store_true")
        parsed = ap.parse_args(rest)
        return cmd_ls(as_json=parsed.json)
    if cmd == "help":
        return cmd_help(rest[0] if rest else None)
    if cmd == "test":
        return cmd_test(rest[0] if rest else None)

    script = SCRIPTS_DIR / cmd
    if not script.is_file():
        print(f"kit error: unknown skill or command '{cmd}'. Run 'kit ls' to inspect skills.", file=sys.stderr)
        return 2
    res = subprocess.run([str(script), *rest])
    record_invocation(cmd, res.returncode)
    return res.returncode


if __name__ == "__main__":
    sys.exit(main())
