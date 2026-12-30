"""Shared observation rules for the cached review and the uncached verdict.

Only the ledger writer serializes writers. Scanning a live log may take a while,
so a measurement checks its snapshot again under the lock just before appending.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
from bisect import bisect_left, bisect_right
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Sequence


@contextmanager
def ledger_write(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    # A sibling keeps the append-only JSONL available to readers on Windows.
    with path.with_name(path.name + ".lock").open("a+b") as lock:
        if os.name == "nt":
            import msvcrt
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        # Closing the descriptor releases the OS lock, including after a crash.
        yield


def parse_ts(raw: Any) -> dt.datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed
    except ValueError:
        return None


SAFE_ENUM_TOKEN_RE = re.compile(r"^[A-Za-z0-9._:-]{1,80}$")


def _safe_token(raw: Any, fallback: str = "unknown") -> str:
    s = str(raw or "").strip()
    if SAFE_ENUM_TOKEN_RE.fullmatch(s):
        return s
    return fallback


def trial_call(rec: dict[str, Any]) -> bool:
    """A measured tool call needs an observed return or an explicit failure."""
    name = rec.get("tool")
    if not isinstance(name, str) or not name.strip() or name.strip() == "end_turn":
        return False
    if type(rec.get("failed", False)) is not bool:
        return False
    receipt = rec.get("receipt")
    returned = (isinstance(receipt, str) and bool(receipt.strip())) or (isinstance(receipt, dict) and bool(receipt))
    return returned or rec.get("failed") is True


def in_window(times: Sequence[float], start: float, stop: float) -> int:
    return bisect_right(times, stop) - bisect_left(times, start)


def window_metrics(row: dict[str, Any], now: dt.datetime, calls: int, failures: int, scope: str) -> dict[str, Any]:
    """The reminder and the measured decision must use the same unrounded predicates."""
    created = parse_ts(row["createdAt"])
    hours, minimum = row["windowHours"], row["minCalls"]
    policy = row["policy"]
    if (created is None or policy not in ("both", "either")
            or type(hours) is not int or hours < 1 or type(minimum) is not int or minimum < 1):
        raise ValueError(f"Invalid observation window for {row['id']}")
    elapsed = max(0.0, (now - created).total_seconds() / 3600)
    time_met, volume_met = elapsed >= hours, calls >= minimum
    enough = (time_met or volume_met) if policy == "either" else (time_met and volume_met)
    if calls and enough:
        state = "ready"
    elif time_met:
        state = "awaiting_evidence"
    else:
        state = "approaching" if elapsed >= hours * 0.8 else "observing"
    return {
        "ledgerId": _safe_token(row["id"], "unknown-entry"),
        "stream": scope, "registeredStream": bool(row.get("stream")), "policy": policy,
        "elapsedHours": round(elapsed, 6), "windowHours": hours, "timeMet": time_met,
        "actualCalls": calls, "minCalls": minimum, "volumeMet": volume_met,
        "failedCalls": failures, "failureRate": failures / calls if calls else None,
        "dueState": state,
    }


def overlapping_ids(rows: list[dict[str, Any]], trial: dict[str, Any]) -> list[str]:
    """A shared observation period allows measurement but not attribution to a single change."""
    start = parse_ts(trial["createdAt"])
    conflicts = []
    for other in rows:
        if other["id"] == trial["id"] or other.get("stream") != trial["stream"]:
            continue
        end = None if other["verdict"] == "pending" else parse_ts(other["updatedAt"])
        if end is None or start is None or end >= start:
            conflicts.append(_safe_token(other["id"]))
    return conflicts


def device_outcome(tool: str, receipt: str, failed: bool) -> str | None:
    """Only a structured device result can assert effect. Do not inspect prose or user content."""
    if tool not in ("coodock_use", "world_operator", "world_hot_change") and not tool.startswith(("cua_", "pet_cua_")):
        return None
    try:
        # A localized attachment note may follow the first-line JSON.
        line = receipt.strip().partition("\n")[0]
        reply = json.loads(line) if line.startswith("{") else None
    except (ValueError, RecursionError):
        reply = None
    data = reply if isinstance(reply, dict) else {}
    phase = data.get("phase")
    if tool in ("world_operator", "world_hot_change"):
        # Only a typed envelope can name a child. Nested output is untrusted text.
        tool = data.get("tool")
        if not isinstance(tool, str) or not isinstance(phase, str) or not isinstance(data.get("outcome"), str):
            return None
    if tool == "coodock_use":
        surface = "mobile"
    elif tool.startswith(("cua_", "pet_cua_")):
        surface = "desktop"
    else:
        return None
    state = data.get("outcome") or data.get("state")
    if state in ("rejected", "needs_permission", "unavailable"):
        status = state
    elif phase == "unknown" or state == "unknown":
        status = "unknown"
    elif phase == "planned" and state == "pending":
        # A failed preview can still prove that execution was only planned.
        status = "planned"
    elif failed or state == "failed" or data.get("ok") is False or phase == "failed":
        status = "failed"
    elif data.get("dryRun") is True or phase == "planned" or data.get("doneReason") == "action_planned":
        status = "planned"
    elif (data.get("kind") == "observation" or data.get("frame_origin") == "shared") and state == "succeeded" and phase == "completed":
        status = "observed"
    elif surface == "mobile" and state == "succeeded" and phase == "completed":
        status = "succeeded"
    elif state in ("queued_for_phone", "queued", "claimed", "speaking", "pending") or phase in (
        "running", "queued", "claimed", "accepted",
    ):
        status = "pending"
    else:
        status = "unknown"
    return f"{surface}.{status}"
