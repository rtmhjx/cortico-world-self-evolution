#!/usr/bin/env python3
"""evo — Self-evolution append-only ledger & multi-stream telemetry judge CLI.

Strictly read-only on stream run logs (toolcalls.jsonl).
Append-only writes to ledger.jsonl (or --ledger override).
All paths default to XDG/user data locations and can be configured via env vars.
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import hashlib
import json
import math
import os
import re
import sys
import tempfile
from bisect import bisect_left
from pathlib import Path
from typing import Any, Mapping, Sequence

if __package__:
    from .evo_trials import (
        SAFE_ENUM_TOKEN_RE, _safe_token, device_outcome, in_window, ledger_write,
        overlapping_ids, parse_ts, trial_call, window_metrics,
    )
else:
    from evo_trials import (
        SAFE_ENUM_TOKEN_RE, _safe_token, device_outcome, in_window, ledger_write,
        overlapping_ids, parse_ts, trial_call, window_metrics,
    )

TOOLKIT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = Path(
    os.environ.get("EVO_DATA_DIR") or (Path.home() / ".local" / "share" / "cortico-self-evo")
)
DEFAULT_LEDGER = Path(os.environ.get("EVO_LEDGER") or (DEFAULT_DATA_DIR / "ledger.jsonl"))
DEFAULT_EPISODES = Path(os.environ.get("EVO_EPISODES") or (DEFAULT_DATA_DIR / "episodes.jsonl"))
DEFAULT_CACHE_FILE = Path(os.environ.get("EVO_CACHE_FILE") or (DEFAULT_DATA_DIR / ".toolcalls-cache.json"))
DEFAULT_KIT_ROOT = Path(os.environ.get("KIT_HOME") or (TOOLKIT_ROOT / "kit"))
DEFAULT_KIT_REGISTRY = Path(os.environ.get("KIT_REGISTRY") or (DEFAULT_KIT_ROOT / "registry.json"))
KIT_SCRIPTS_DIR = Path(os.environ.get("KIT_SCRIPTS_DIR") or (DEFAULT_KIT_ROOT / "scripts"))
# v4 adds trial exclusions and error timestamps to the per-file summaries.
CACHE_SCHEMA_VERSION = 4

# Kept as empty compatibility fields for clients reading v2 signal output.
PROTECTED_BOUNDARIES: tuple[str, ...] = ()
PROTECTED_BOUNDARY_GUARD = ""


StreamRunDirs = Path | str | Sequence[Path | str]


def _canonical_path(path: str | os.PathLike[str]) -> str:
    try:
        return os.path.realpath(path)
    except OSError:
        return os.path.abspath(path)


def _normalize_stream_run_dirs(value: StreamRunDirs) -> tuple[Path, ...]:
    """Normalize one stream's run dir(s) into a real-path-deduplicated tuple of Paths."""
    if isinstance(value, (str, os.PathLike)):
        raw_items: tuple[Path | str, ...] = (value,)
    else:
        raw_items = tuple(value)
    out: list[Path] = []
    seen_idx: dict[str, int] = {}
    for item in raw_items:
        if isinstance(item, str) and not item.strip():
            continue
        base_dir = Path(item)
        key = _canonical_path(base_dir)
        prev_idx = seen_idx.get(key)
        if prev_idx is not None:
            # Prefer the canonical non-symlink path when both symlink and target are provided.
            if os.path.abspath(base_dir) == key and os.path.abspath(out[prev_idx]) != key:
                out[prev_idx] = base_dir
            continue
        seen_idx[key] = len(out)
        out.append(base_dir)
    return tuple(out)


def _parse_stream_run_dirs_value(value: Any) -> StreamRunDirs | None:
    """Parse one stream entry from EVO_STREAMS_JSON (path, pathsep-delimited string, or sequence)."""
    if isinstance(value, str):
        parts = [part.strip() for part in value.split(os.pathsep) if part.strip()]
    elif isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        parts = [item.strip() for item in value if isinstance(item, str) and item.strip()]
    else:
        return None
    if not parts:
        return None
    normalized = _normalize_stream_run_dirs(parts)
    if not normalized:
        return None
    return normalized[0] if len(normalized) == 1 else normalized


def default_stream_run_dirs() -> dict[str, StreamRunDirs]:
    raw = os.environ.get("EVO_STREAMS_JSON", "").strip()
    if raw:
        try:
            loaded = json.loads(Path(raw).read_text(encoding="utf-8")) if not raw.startswith("{") else json.loads(raw)
            if isinstance(loaded, dict):
                out: dict[str, StreamRunDirs] = {}
                for k, v in loaded.items():
                    if not isinstance(k, str) or not k.strip():
                        continue
                    parsed = _parse_stream_run_dirs_value(v)
                    if parsed is not None:
                        out[k] = parsed
                return out
        except Exception:
            pass
    return {
        "main": DEFAULT_DATA_DIR / "runs" / "main",
        "worker-a": DEFAULT_DATA_DIR / "runs" / "worker-a",
        "worker-b": DEFAULT_DATA_DIR / "runs" / "worker-b",
    }


STREAM_RUN_DIRS: dict[str, StreamRunDirs] = default_stream_run_dirs()

ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,79}$")
VALID_SOURCES = ("human", "self_log")
VALID_VERDICTS = ("pass", "partial", "fail", "rolled_back")

# Wire-fidelity anomaly patterns
RE_DOLLAR_GLUE = re.compile(
    r"(?:-[A-Za-z]{2,}|\b(?:if|in|for|kill|Test-Path|Set-Location|Get-Item|Copy-Item|Set-Content|Get-FileHash|-not|-ne|-eq|-and|-or))\$[A-Za-z_]"
)
RE_ESCAPED_PERCENT = re.compile(r"\\+%[A-Za-z{]")
RE_SYNTAX_GATE = re.compile(r"(?:\bsyntax\b.*(?:error|fail)|SyntaxError|invalid syntax|syntax check failed)", re.I)

DEFAULT_KIT_SKILLS = ("dispatch",)

# Real `kit <skill>` invocation matcher inside workspace_run scripts
RE_KIT_CALL = re.compile(
    r"(?:^|[;&|\n(`])[ \t]*(?:(?:time|env)[ \t]+)?(?:(?:/[^\s\"']*/)?kit)[ \t]+([a-z0-9][a-z0-9_-]*)\b"
)
KIT_META_SUBCMDS = {"ls", "list", "help", "test", "version"}


def discover_kit_skills(scripts_dir: Path = KIT_SCRIPTS_DIR) -> tuple[str, ...]:
    skills = set(DEFAULT_KIT_SKILLS)
    if scripts_dir.is_dir():
        for p in scripts_dir.iterdir():
            name = p.name
            if not p.is_file() or name.startswith(".") or ".bak" in name or name.endswith(".py"):
                continue
            if re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name) and name not in KIT_META_SUBCMDS:
                skills.add(name)
    return tuple(sorted(skills))


def build_direct_kit_regex(skills: tuple[str, ...]) -> re.Pattern[str]:
    alt = "|".join(re.escape(s) for s in skills)
    return re.compile(
        rf"(?:^|[;&|\n(`])[ \t]*(?:(?:time|env)[ \t]+)?[\x22']?(?:[^\s\x22']*/)?(?:bin|kit/scripts)/({alt})[\x22']?(?=[ \t;&|\n)]|$)"
    )


def now_iso() -> str:
    return dt.datetime.now().astimezone().isoformat(timespec="microseconds")


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    arr = sorted(values)
    if len(arr) == 1:
        return round(float(arr[0]), 2)
    k = (len(arr) - 1) * p
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(float(arr[int(k)]), 2)
    return round(float(arr[f] + (arr[c] - arr[f]) * (k - f)), 2)


def extract_script_texts(tool: str, args: Any) -> list[str]:
    if not isinstance(args, dict):
        return []
    texts: list[str] = []
    if tool == "workspace_run":
        if isinstance(args.get("script"), str):
            texts.append(args["script"])
        steps = args.get("steps")
        if isinstance(steps, list):
            for st in steps:
                if isinstance(st, dict) and isinstance(st.get("script"), str):
                    texts.append(st["script"])
    elif tool == "workspace_write":
        if isinstance(args.get("text"), str):
            texts.append(args["text"])
    elif tool == "workspace_edit":
        edits = args.get("edits")
        if isinstance(edits, list):
            for ed in edits:
                if isinstance(ed, dict) and isinstance(ed.get("new"), str):
                    texts.append(ed["new"])
    return texts


def compute_kit_skills_signature(skills: tuple[str, ...]) -> str:
    joined = ",".join(skills)
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()[:16]


def _cache_file_key(fp: str) -> str:
    return hashlib.sha256(_canonical_path(fp).encode("utf-8")).hexdigest()[:24]


def _load_toolcalls_cache(cache_path: Path, kit_sig: str) -> dict[str, dict[str, Any]]:
    try:
        if not cache_path.is_file():
            return {}
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {}
        if raw.get("schemaVersion") != CACHE_SCHEMA_VERSION:
            return {}
        if raw.get("kitSkillsSignature") != kit_sig:
            return {}
        files = raw.get("files")
        if not isinstance(files, dict):
            return {}
        return {k: v for k, v in files.items() if isinstance(k, str) and isinstance(v, dict)}
    except Exception:
        return {}


_RUN_STATUS = re.compile(r"^RUN (?:session=\S+ )?exit=(\d{1,10}|SIG[A-Z0-9]{1,20})\b")
_RUN_STEP_FAILURE = re.compile(r"^RUN steps \d+/\d+ ok, [1-9]\d* failed\b")
_RUN_INNER = re.compile(
    r"^RUN (?:(?:session=\S+ )?exit=0|steps \d+/\d+ ok(?:, \d+ failed)?) "
    r"\((?:[^()\n]{1,80}, )?inner=(E_[A-Z0-9_]{1,78})(?:, |\))"
)
RE_TDD_TEST_RUNNER = re.compile(
    r"\b(?:node\s+--test|python3?(?:\.\d+)?\s+-m\s+unittest|unittest)(?=\b)"
    r"|\bpython3?(?:\.\d+)?(?:[ \t]+-[BuEsS]+)*[ \t]+[\x22']?(?:[^\s;|&)'\x22]*/)?(?:test_[\w.-]+|[\w.-]+_test)\.py[\x22']?(?=$|[\s;|&)'\x22])"
)
_TDD_PASSING_TITLE_SRC = (
    r"[ \t]*(?:[✔✓][ \t]+|ok[ \t]+\d+[ \t]+-[ \t]+|#[ \t]+Subtest:[ \t]+)"
    r"|[^\r\n]*\.\.\.[ \t]+ok[ \t]*\r?$"
    r"|[ \t]*\S+::[^\r\n]*[ \t]+PASSED(?:[ \t]+\[[ \t]*\d+\%\])?[ \t]*\r?$"
    r"|[ \t]*PASSED[ \t]+\S+"
)
RE_TDD_ENV_FAILURE = re.compile(
    rf"(?im)^(?!(?-i:{_TDD_PASSING_TITLE_SRC}))[^\r\n]*(?:"
    r"WORKSPACE_CWD_NOT_FOUND|command[ \t]+not[ \t]+found|permission[ \t]+denied|"
    r"""syntax[ \t]+error[ \t]+near[ \t]+unexpected[ \t]+token|\b(?:SyntaxError|IndentationError):|code=E_HEREDOC_SYNTAX|no[ \t]+such[ \t]+file[ \t]+or[ \t]+directory:[ \t]+['"]?(?:/|python|node)|"""
    r"\b(?:diff|patch|cp|mv|rm|mkdir|ln|chmod|chown|stat|tar|sed|awk|grep|find|xargs):[ \t]+(?:extra[ \t]+operand|unrecognized[ \t]+option|invalid[ \t]+option|missing[ \t]+(?:file[ \t]+)?operand|paths[ \t]+must[ \t]+precede[ \t]+expression)|"
    r"(?:/bin/)?(?:ba|da|z)?sh:[ \t]+[^\r\n]*(?:unexpected[ \t]+EOF|unmatched[ \t]+|ambiguous[ \t]+redirect|bad[ \t]+substitution)|"
    r"Try[ \t]+'(?:diff|patch|cp|mv|rm|mkdir|ln|chmod|chown|stat|tar|sed|awk|grep|find|xargs)[ \t]+--help'[ \t]+for[ \t]+more[ \t]+information)"
)
RE_TDD_SIG_LINE = re.compile(
    r"(?i)(?:^(?:FAIL|ERROR):|✖\s+|AssertionError:|not ok \d+|FAILED\s*\([^\)]+\))"
)
RE_TDD_RUNNER_OUTPUT = re.compile(
    r"(?im)(?:^[ \t]*(?:[✔✓✖][ \t]+|(?:not[ \t]+)?ok[ \t]+\d+|(?:ℹ|#)[ \t]+(?:tests|pass|fail)[ \t]+\d+|Ran[ \t]+\d+[ \t]+tests?\b|Traceback[ \t]+\(most recent call last\)|={3,}[ \t]*FAILURES[ \t]*={3,})|\b\d+[ \t]+failed\b)"
)
RE_TDD_NON_RUNNER_CLI_ERROR = re.compile(
    rf"(?im)^(?!(?-i:{_TDD_PASSING_TITLE_SRC}))[ \t]*(?:"
    r"(?:diff|patch|cp|mv|rm|mkdir|ln|chmod|chown|stat|tar|sed|awk|grep|find|xargs|jq|curl|git|ssh|scp):[ \t]+"
    r"|[^\r\n]*(?:\\?vert\{\}(?:\\?vert\{\})?|\\?brace[lr]\{\})"
    r")"
)

_CODE_NAME = r"[A-Z][A-Z0-9_]{2,79}"
_NODE_CONTEXT = re.compile(r"node:internal/|triggerUncaughtException|at\s+file:///|\[ERR_[A-Z0-9_]+\]")
_NODE_ERROR = re.compile(
    r"\b(AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError|Error)"
    r"(?:\s*\[[A-Z0-9_]+\])?\s*:"
)
_TRACE_HEADER = re.compile(r"Traceback\s*\(most\s+recent\s+call\s+last\):?", re.I)
_EXCEPTION = r"(?:[A-Za-z_]\w*\.)*[A-Z]\w*(?:Error|Exception|Exit|Interrupt|Failure|Warning)"
_FLAT_EXCEPTION = re.compile(rf"(?<!\S)({_EXCEPTION})(?=\s*:(?:\s|$|…)|\s*$)")
_CLI_PREFIX = r"(?:\s+(?:-[A-Za-z]|[A-Za-z0-9][A-Za-z0-9_.-]*)){0,3}\s+"
_CLI_HELP = re.compile(_CLI_PREFIX + r"\[(?:-h(?:\s*[,|]\s*--help)?|--help)\](?=[\s,.;:]|$)")
_CLI_OPTIONS = re.compile(_CLI_PREFIX + r"(?:\[|--|\{)")
_CLI_FLAG = re.compile(r"\[--[\w-]+(?:=[^\]\s]+|\s+[^\]\n]+)?\]")
_CLAP_ERROR = re.compile(
    r"\berror:\s+(?:the argument\s+'[^'\n]+'\s+cannot be used with\s+(?:'[^'\s]|one or more\b)"
    r"|(?:unexpected argument|a value is required for|invalid value\s+'[^'\n]*'\s+for)\s+'[^'\s])",
    re.I,
)
_AUTH_ERROR = re.compile(
    r'"\s*:\s*"[^"]*permission denied|\b(?:http(?:/\d(?:\.\d)?)?\s+403|403\s+permission denied|'
    r"""forbidden)\b|\b(?:status|code)["']?\s*[:=]\s*403\b|permission denied\s*\(\s*publickey""",
    re.I,
)
_OS_ERROR = re.compile(
    r"\b(?:errno\s*13|eacces)\b|\b(?:cannot|can't)\s+(?:access|open|create|remove|write|read|stat|unlink|"
    r"rename|move|copy|touch|mkdir|delete|exec|cd)\b"
    r"|(?:^|[/\s])(?:(?:ba|z|da|k|c)?sh|rm|cp|mv|ln|ls|cat|tee|touch|mkdir|rmdir|chmod|chown|find|"
    r"stat|dd|tar|unzip|zip|sed|awk|grep|rg|head|tail|python3?|node|install|mktemp):\s"
    r"""|[/~][^\s:]*:\s*permission denied|permission denied:\s*['"]?(?:/|\.\.?/|~)|^permission denied$""",
    re.I,
)
_JSON_OK_FALSE = re.compile(r'"ok"\s*:\s*false\b')
_JSON_FIELD_CODE = re.compile(rf'"(code|errorCode|error)"\s*:\s*"({_CODE_NAME})"')
_AUTH_TOKEN_NAME = r"(?:PEER_STREAM|AUTH|API|ACCESS|BEARER)_TOKEN"
_AUTH_TOKEN_REQUIRED = re.compile(r"\bTOKEN_REQUIRED\b(?!\s*=)")
_AUTH_TOKEN_ENV_ERROR = re.compile(
    rf"(?:\b{_AUTH_TOKEN_NAME}_(?:MISSING|REQUIRED|INVALID|EXPIRED|DENIED|REJECTED|MISMATCH|EMPTY|UNSET|UNAUTHORIZED|FORBIDDEN)\b"
    rf"|(?i:\b(?:missing|unset|empty|invalid|expired|denied|rejected|unauthorized|forbidden|bad|wrong|no|need|needs|require|requires|without)\b)[^\n]{{0,40}}\b{_AUTH_TOKEN_NAME}\b"
    rf"|\b{_AUTH_TOKEN_NAME}\b[^\n]{{0,40}}(?i:\b(?:missing|unset|empty|invalid|expired|denied|rejected|unauthorized|forbidden|mismatch|required|not\s+(?:set|found|configured|provided|present|valid|defined|authorized)|must\s+be\s+set|absent|unavailable|failed|error)\b)"
    rf"|\b{_AUTH_TOKEN_NAME}\s*=\s*(?:\"\"|''|\s*$)"
    rf"|(?:^|[:\s])(?i:error|fatal|err|auth|unauthorized|401)\s*[:=-]?\s*[^\n]{{0,20}}\b{_AUTH_TOKEN_NAME}\b"
    rf"|^{_AUTH_TOKEN_NAME}\s*$)",
    re.M,
)
_GIT_CONFLICT_MSG = re.compile(
    r"(?:\bCONFLICT\s*\([a-z/ -]+\):"
    r"|(?i:\bmerge conflict\b"
    r"|\brebase conflict\b"
    r"|\bautomatic merge failed\b"
    r"|\bfix conflicts and then commit\b"
    r"|\bresolve all conflicts\b"
    r"|\bafter resolving the conflicts\b"
    r"|\bunresolved conflict\b"
    r"|\bunmerged files\b"
    r"|\bunmerged paths:"
    r"|\bleftover conflict marker\b"
    r"|\bfailed to merge in the changes\b))"
)
_GIT_MARKER_START = re.compile(r"^<{7}\s+\S+", re.M)
_GIT_MARKER_SEP = re.compile(r"^={7}\s*$", re.M)
_GIT_MARKER_END = re.compile(r"^>{7}\s+\S+", re.M)
_GIT_MARKER_NAMED = re.compile(
    r"^<{7}\s+(?:HEAD|ours|theirs|Updated upstream|Stashed changes)\s*$", re.M
)
_GIT_MARKER_INLINE = re.compile(r"(?:^|[:\s])<{7}\s+\S+.*?\s={7}\s.*?\s>{7}\s+\S+", re.S)
_PATCH_FAILURE = re.compile(
    r"(?:\bpatch:\s+\*{4}\s+"
    r"|(?i:\b\d+\s+out of\s+\d+\s+hunks?\s+(?:failed|ignored)\b"
    r"|\bhunk\s+#\d+\s+(?:failed|rejected)\b"
    r"|\brejected\s+hunk\s+#\d+\b"
    r"|\bsaving\s+rejects\s+to\s+file\b"
    r"|\bapplying\s+patch\b[^\n]*\bwith\s+[1-9]\d*\s+rejects?\b"
    r"|\bpatch\s+unexpectedly\s+ends\s+in\s+middle\s+of\s+line\b"
    r"|\bcan't\s+find\s+file\s+to\s+patch\b"
    r"|\breversed\s+\(or\s+previously\s+applied\)\s+patch\s+detected\b"
    r"|\bpatch\s+does\s+not\s+apply\b"
    r"|\bcorrupt\s+patch\s+at\s+line\b"
    r"|\bmalformed\s+patch\s+at\s+line\b"
    r"|\bpatch\s+fragment\s+without\s+header\b"
    r"|\bno\s+valid\s+patches\s+in\s+input\b"
    r"|\bpatch\s+failed\s+at\s+\d+\b"
    r"|\berror:\s+patch\s+failed:"
    r"|\bpatch\s+failed:\s+\S+:\d+"
    r"|\bfailed\s+to\s+apply\s+patch\b))"
)
_RE_RUN_RESPONSE = re.compile(
    r"^[ \t]*(?:(?:resp(?:onse)?|result|error|body)[ \t]*[:=][ \t]*)?(?=\{)",
    re.M | re.I,
)
_RE_RUN_DIAGNOSTIC = re.compile(
    rf"^(?:(?:error|fatal|hint|auth|err|warning)\s*[:=-]|(?:HTTP\s+)?(?:401|403)\b"
    rf"|(?:env(?:ironment)?(?: var(?:iable)?)?|missing|invalid|unset|no|need|required|bad|wrong)\b"
    rf"|{_AUTH_TOKEN_NAME}(?:\b|_)|TOKEN_REQUIRED\b|(?:automatic )?merge (?:conflict|failed)"
    rf"|rebase conflict|resolve all conflicts|unmerged (?:files|paths)|CONFLICT\s*\("
    rf"|[^\s:]{{1,360}}:\d+: leftover conflict marker|<{{7}}|={{7}}|>{{7}}"
    rf"|(?:applying |corrupt |malformed )?patch\b|(?:rejected )?hunk #|[0-9]+ out of [0-9]+ hunks?"
    rf"|can't find file to patch|reversed \(or previously applied\)|no valid patches in input"
    rf"|failed to apply patch|saving rejects to file)",
    re.I,
)


def _traceback_class(raw: str) -> str | None:
    """Prefer the final traceback in an exception chain, ignoring indented source lines."""
    parts = _TRACE_HEADER.split(raw)
    if len(parts) == 1:
        return None
    tail = parts[-1]
    custom = None
    for line in reversed(tail.splitlines()):
        if match := re.match(rf"^({_EXCEPTION})\s*(?::|$)", line):
            return match[1]
        if not custom and (match := re.match(r"^([A-Za-z_][\w.]*):", line)):
            custom = match[1]

    # Flattened logs may include source expressions like "raise ValueError".
    flat = tail.partition("\n")[0].rstrip()
    picked = None
    for match in _FLAT_EXCEPTION.finditer(flat):
        if match.end() == len(flat) and re.search(
            r"\b(?:raise|except|from|import|class|def|as|return|isinstance|issubclass),?\s+$", flat[:match.start()]
        ):
            continue
        picked = match[1]
    return picked or custom


def _cli_usage(body: str, status: int) -> bool:
    if _CLAP_ERROR.search(body):
        return True
    if re.search(r"(?im)(?:^[ \t]*|\bstd(?:err|out):\s*)usage:\s", body) and (
        status == 2 or re.search(
            r"(?i)\berror:|unrecognized arguments|the following arguments are required|invalid choice", body
        )
    ):
        return True
    # Wrapped and truncated help text needs stronger evidence than the word "usage".
    for match in re.finditer(r"(?i)\busage:\s+[\w./<>-]+", body):
        if re.search(
            r"(?i)\b(?:example|sample|typical|basic|recommended|expected|correct|normal|valid|memory|"
            r"disk|cpu|gpu|ram|api|quota|bandwidth|data|cache|file|storage|network)\s+$",
            body[max(0, match.start() - 40):match.start()],
        ):
            continue
        options = body[match.end():match.end() + 360].partition("\n\n")[0]
        if _CLI_HELP.match(options) or (_CLI_OPTIONS.match(options) and len(_CLI_FLAG.findall(options)) >= 2):
            return True
    return False


def _extract_embedded_json_error(body: str) -> str | None:
    """Read response objects at line boundaries; quoted examples are not responses."""
    if '"ok"' not in body or not _JSON_OK_FALSE.search(body):
        return None
    decoder = json.JSONDecoder()
    picked = truncated = None
    offset = count = 0
    for match in _RE_RUN_RESPONSE.finditer(body):
        if match.end() < offset:
            continue
        count += 1
        if count > 128:
            break
        start = match.end()
        try:
            obj, offset = decoder.raw_decode(body, start)
        except (ValueError, RecursionError):
            # Only a prefix of a single flat response can safely be used when truncated.
            line = body[start:].partition("\n")[0]
            if "{" in line[1:] or "}" in line or not _JSON_OK_FALSE.search(line):
                continue
            found = {k: v for k, v in _JSON_FIELD_CODE.findall(line)}
            for field in ("code", "errorCode", "error"):
                if field in found:
                    truncated = found[field]
                    break
            continue
        if not isinstance(obj, dict) or obj.get("ok") is not False:
            continue
        for field in ("code", "errorCode", "error"):
            value = obj.get(field)
            candidates = (
                [value.get(k) for k in ("code", "errorCode", "error")]
                if field == "error" and isinstance(value, dict)
                else [value]
            )
            candidate = next(
                (
                    s.strip()
                    for s in candidates
                    if isinstance(s, str) and re.fullmatch(_CODE_NAME, s.strip())
                ),
                None,
            )
            if candidate:
                picked = candidate
                break
    return picked or truncated


def _has_git_conflict(raw: str) -> bool:
    """Detect git merge/rebase conflict messages or conflict markers."""
    if _GIT_CONFLICT_MSG.search(raw):
        return True
    if _GIT_MARKER_START.search(raw) and (
        _GIT_MARKER_SEP.search(raw)
        or _GIT_MARKER_END.search(raw)
        or _GIT_MARKER_NAMED.search(raw)
    ):
        return True
    return bool(_GIT_MARKER_INLINE.search(raw))


def _has_auth_token_error(raw: str) -> bool:
    """Detect TOKEN_REQUIRED and standard auth token configuration failures."""
    if _AUTH_TOKEN_REQUIRED.search(raw):
        return True
    return bool(_AUTH_TOKEN_ENV_ERROR.search(raw))


def _run_diagnostic(body: str, status: int) -> str | None:
    """Refine a failing exit only when the diagnostic has the expected context."""
    if frame := re.search(r"""\bFile\s+["'][^"'\n]+["'],\s+line\s+\d+\b""", body):
        errors = re.findall(r"(?m)^(?:Sorry:\s+)?(SyntaxError|IndentationError|TabError)\s*:", body[frame.end():])
        if errors:
            return "Traceback:" + errors[-1]
    scoped_body = body[:65536]
    if embedded_json_code := _extract_embedded_json_error(scoped_body):
        return embedded_json_code
    if _cli_usage(body, status):
        return "E_CLI_USAGE"
    # Restrict conflict, patch, and auth token heuristics to diagnostic-like lines
    # so search hits, source listings, passing tests, and ok=true envelopes do not trigger them.
    diagnostic = "\n".join(
        s for line in scoped_body.splitlines()
        if (s := line.strip()) and _RE_RUN_DIAGNOSTIC.match(s)
    )
    if _has_git_conflict(diagnostic):
        return "E_GIT_CONFLICT"
    if _PATCH_FAILURE.search(diagnostic):
        return "E_PATCH_FAILED"
    if _has_auth_token_error(diagnostic):
        return "E_AUTH_TOKEN"
    if re.search(r"(?i)\bread-only file system\b", body):
        return "E_FS_READONLY"
    if re.search(r"(?i)\bno space left on device\b", body):
        return "E_FS_ENOSPC"
    for line in body.splitlines():
        line = line.strip()
        if "permission denied" in line.lower() and not _AUTH_ERROR.search(line) and _OS_ERROR.search(line):
            return "E_FS_PERMISSION"
    if re.search(r"(?i)\b(?:can't open display|no authorization protocol specified)\b", body):
        return "E_X11_DISPLAY"
    return None


def _classify_run_exit_fallback(raw: str, exit_code: int) -> str | None:
    """Refine failing `RUN exit=<N>` receipts before falling back to `RUN exit=<N>`."""
    if exit_code == 0:
        return None
    run = _RUN_STATUS.match(raw)
    body = re.sub(r"^(?:[ \t]*\([^)\n]*\))?[ \t]*:?\s*", "", raw[run.end():]) if run else raw
    return _run_diagnostic(body, exit_code)


def _extract_failure_code(receipt: str, precheck_code: str | None = None) -> str:
    """Use explicit codes before inferring a cause from a diagnostic."""
    raw = str(receipt or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    run = _RUN_STATUS.match(raw)
    # Only a RUN header and an adjacent hint/code line carry structured run codes;
    # later lines may quote arbitrary examples or source listings.
    surface = raw
    if run or raw.startswith(("RUN steps ", "RUN blocked ")):
        head, _, rest = raw.partition("\n")
        first = rest.partition("\n")[0]
        surface = head
        if first.startswith(("hint: ", "code=", "note: code=")):
            surface += "\n" + first
    if run and run[1].startswith("SIG"):
        return "E_RUN_" + run[1]
    if match := _RUN_INNER.match(raw):
        return match[1]
    if match := re.search(rf"\bcode=({_CODE_NAME})\b", surface):
        return match[1]
    if precheck_code:
        return precheck_code
    if match := re.search(rf"(?m)^\[tool failed\]\s*({_CODE_NAME})\b", surface):
        return match[1]
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
        except (ValueError, RecursionError):
            # Logs can be truncated just after the code.
            if match := re.search(rf'"(?:code|errorCode|error)"\s*:\s*"({_CODE_NAME})"', raw):
                return match[1]
        else:
            if isinstance(obj, dict):
                for name in ("code", "errorCode", "error"):
                    value = obj.get(name)
                    if isinstance(value, str) and re.fullmatch(_CODE_NAME, value.strip()):
                        return value.strip()
    if match := re.search(r"\b(?:E|WORKSPACE)_[A-Z0-9_]{1,78}\b", surface):
        return match[0]
    if exc := _traceback_class(raw):
        return "Traceback:" + exc
    if _RUN_STEP_FAILURE.match(raw):
        return "E_RUN_STEP_FAILED"
    if _NODE_CONTEXT.search(raw) and (match := _NODE_ERROR.search(raw)):
        return "NodeError:" + match[1]
    if run:
        status = int(run[1])
        if status and (code := _classify_run_exit_fallback(raw, status)):
            return code
        return f"RUN exit={status}"
    if raw.startswith("[tool failed]"):
        message = raw.lower()
        for phrase, code in (
            ("missing script", "E_TOOL_ARG_MISSING_SCRIPT"),
            ("wait must be", "E_TOOL_ARG_INVALID_WAIT"),
            ("requires string new", "E_TOOL_ARG_EDIT_NEW"),
            ("].new must be a string", "E_TOOL_ARG_EDIT_NEW"),
            ("text must be a string", "E_TOOL_ARG_WRITE_TEXT"),
        ):
            if phrase in message:
                return code
    return "other"


ERROR_SUMMARY_MAX_CHARS = 120
RE_ERROR_DIAG_HINT = re.compile(
    r"(?i)(?:syntax\s*error|parse\s+error|SyntaxError|invalid syntax|traceback|exception|"
    r"permission denied|no such file|not found|timed out|timeout|refused|unreachable|"
    r"\berror\b|\bfailed\b|\bcannot\b|\bunable\b)"
)
_RE_RUN_EXIT_INLINE_DIAG = re.compile(r"^(?:\s*\([^)]*\))?\s*:\s*(\S.*)$")
_SIG_NOISE_LOG = re.compile(r"^log:\s+\S+")
_SIG_NOISE_OMITTED = re.compile(r"^\[\s*(?:…|\.\.\.)\s*\d+\s+lines?\s+omitted\s*(?:…|\.\.\.)\s*\]$")
_SIG_NOISE_BANNER = re.compile(
    r"^(?:={3,}.*={3,}|-{3,}.*-{3,}|#{3,}.*#{3,}|\+{3,}.*\+{3,}|~{3,}.*~{3,}|:{3,}.*:{3,}|[=\-*#~+_─═━.]{3,})$"
)
_SIG_NOISE_BANNER_GUARDED = re.compile(r"^\*{3,}.*\*{3,}$")
_SIG_DIAG_EXTRA = re.compile(
    rf"(?:\bTOKEN_REQUIRED\b|\b{_AUTH_TOKEN_NAME}\b"
    r"|\bCONFLICT\s*\([a-z/ -]+\):"
    r"|(?i:\bmerge conflict\b|\brebase conflict\b|\bunresolved conflict\b|\bunmerged\b"
    r"|\bpatch failed\b|\brejected hunk\b|\bhunk\s+#\d+\s+(?:failed|rejected)\b"
    r"|\bfatal:|\bpanic:|\bassertion\b|\bsegfault\b|\bterminated\b|\bkilled\b|\baborted\b"
    r"|\bfail(?:ed)?\s*[:(])"
    r'|"ok"\s*:\s*false\b'
    r"|^<{7}\s+\S+)"
)
_SIG_NOISE_PROGRESS = re.compile(
    r"(?:^\d{1,3}(?:\.\d+)?%\s*$"
    r"|^\d{1,3}(?:\.\d+)?%\s*\|.*\|"
    r"|^\[[#=\->*.\s█▓▒░]+\]\s*(?:\d{1,3}(?:\.\d+)?%|\d+/\d+)?\s*$"
    r"|(?i:^(?:progress|downloading|uploading|extracting|unpacking|installing|compiling|building|copying|syncing|fetching|receiving|resolving|compressing|counting|enumerating|writing)\b[^\n]*\b\d{1,3}(?:\.\d+)?%)"
    r"|^%\s*Total\s+%\s*Received\s+%\s*Xferd\b"
    r"|^(?:\d+(?:\.\d+)?[kKmMgG]?|--:--:--)\s+(?:\d+(?:\.\d+)?[kKmMgG]?|--:--:--)(?:\s+(?:\d+(?:\.\d+)?[kKmMgG]?|--:--:--)){4,}"
    r"|^(?:remote:\s+)?(?:Enumerating|Counting|Compressing|Writing|Receiving|Resolving|Unpacking)\s+(?:objects|deltas):"
    r"|^Total\s+\d+\s+\(delta\s+\d+\),\s+reused\s+\d+\b"
    r"|^\[\d+/\d+\]\s+\S"
    r"|^Step\s+\d+/\d+\s*[: ]"
    r"|^--->\s+(?:Using cache|[0-9a-f]{6,})\b"
    r"|^(?:(?:Collecting|Using cached|Successfully installed)\b|Requirement already satisfied:|Installing collected packages:)"
    r"|^(?:Reading package lists|Building dependency tree|Reading state information)\.\.\."
    r"|^[\\|/\-]$)"
)
_SIG_NOISE_STATUS = re.compile(
    r"(?i:^(?:stdout|stderr):\s*$"
    r"|^(?:ok|done|finished|succeeded|passed)\.?$"
    r"|^ok\s*\([^)]*\)$"
    r"|^ran\s+\d+\s+tests?\s+in\s+[\d.]+s$"
    r"|^test_\S+(?:\s+\([^)]+\))?\s+\.\.\.\s+(?:ok|skipped\b.*|expected failure)$"
    r"|^total\s+\d+$"
    r"|^(?:\[(?:info|debug|ok|pass|skip|status|trace)\]|(?:info|debug|ok|pass|skip|status|trace):)\s+"
    r"|^(?:status|result|elapsed|duration|started(?:\s+at)?|finished(?:\s+at)?)\s*[:=]\s*"
    r"|^(?:already up to date\.|already on\s+['\"]|switched to (?:a new )?branch\s+['\"]|head is now at\s+[0-9a-f]+|auto-merging\s+\S+|cloning into\s+['\"]|sending message\.\.\.$))"
)
_RE_SECRET_BEARER = re.compile(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}")
_RE_SECRET_PREFIX = re.compile(r"\b(sk|xai)-((?:proj|ant|live|test)-)?[A-Za-z0-9_-]{8,}")
_RE_SECRET_TOKENS = re.compile(
    r"\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}"
    r"|github_pat_[A-Za-z0-9_]{12,}"
    r"|AIza[0-9A-Za-z_-]{20,}"
    r"|AKIA[0-9A-Z]{16}"
    r"|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})"
)
_RE_SECRET_KV = re.compile(
    r"(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|"
    r"id[_-]?token|password|passwd|client[_-]?secret|secret|x-api-key|authorization)"
    r"(\s*[:=]\s*)"
    r"(?!\[REDACTED|Bearer\s+\[REDACTED|Basic\s+\[REDACTED)"
    r"(?:\"[^\"]{4,}\"|'[^']{4,}'|[^\s,;}\]]{4,})"
)


def _redact_secrets(text: str) -> str:
    """Redact obvious credential shapes without altering diagnostic structure."""
    s = str(text or "")
    if not s:
        return ""
    s = _RE_SECRET_BEARER.sub(lambda m: f"{m.group(1)} [REDACTED]", s)
    s = _RE_SECRET_PREFIX.sub(lambda m: f"{m.group(1)}-[REDACTED]", s)
    s = _RE_SECRET_TOKENS.sub("[REDACTED_TOKEN]", s)
    s = _RE_SECRET_KV.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED]", s)
    return s


def _normalize_error_summary(raw: Any, max_len: int = ERROR_SUMMARY_MAX_CHARS) -> str:
    s = re.sub(r"\s+", " ", str(raw or "").replace("\r", "\n")).strip()
    if not s:
        return "(empty receipt)"
    if len(s) > max_len:
        s = s[: max_len - 1].rstrip() + "…"
    return s


def _extract_error_summary(tool: str, receipt: str) -> str:
    """Derive a compact, stable error summary from a failed tool receipt."""
    del tool
    raw = str(receipt or "").strip()
    if not raw:
        return "(empty receipt)"
    obj = None
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
        except (ValueError, RecursionError):
            obj = None
    if isinstance(obj, dict):
        code = obj.get("error") or obj.get("code") or obj.get("errorCode")
        if isinstance(code, str) and code.strip():
            return _normalize_error_summary(code)
        msg = obj.get("message") or obj.get("detail") or obj.get("reason")
        if isinstance(msg, str) and msg.strip():
            return _normalize_error_summary(msg)
    if raw.startswith("[tool failed]"):
        body = raw[len("[tool failed]"):].strip()
        first = next((ln.strip() for ln in body.splitlines() if ln.strip()), "")
        return _normalize_error_summary(first or raw)
    match = _RUN_STATUS.match(raw)
    if match and match[1].isdigit():
        base = f"RUN exit={match[1]}"
        lines = raw.splitlines()
        tail_lines = [ln.strip() for ln in lines[1:] if ln.strip()]
        diag = next((ln for ln in tail_lines if RE_ERROR_DIAG_HINT.search(ln)), None)
        if diag is None and tail_lines:
            diag = tail_lines[0]
        if diag is None:
            inline = _RE_RUN_EXIT_INLINE_DIAG.match(lines[0][match.end():])
            if inline:
                diag = inline.group(1).strip()
        return _normalize_error_summary(f"{base}: {diag}" if diag else base)
    first = next((ln.strip() for ln in raw.splitlines() if ln.strip()), raw)
    return _normalize_error_summary(first)


def _has_failure_sig_diag_hint(line: str) -> bool:
    if re.match(r"^(?:[✔✓]|ok [0-9]+ |[0-9]+:|(?:example|sample):)", line, re.I):
        return False
    return bool(RE_ERROR_DIAG_HINT.search(line) or _SIG_DIAG_EXTRA.search(line))


def _is_failure_sig_noise_line(line: str) -> bool:
    """Return True for non-diagnostic `RUN exit=<N>` wrapper/banner/progress/status lines."""
    s = str(line or "").strip()
    if not s:
        return False
    if (
        _SIG_NOISE_LOG.match(s)
        or _SIG_NOISE_OMITTED.match(s)
        or _SIG_NOISE_BANNER.match(s)
    ):
        return True
    if _has_failure_sig_diag_hint(s):
        return False
    return bool(
        _SIG_NOISE_BANNER_GUARDED.match(s)
        or _SIG_NOISE_PROGRESS.match(s)
        or _SIG_NOISE_STATUS.match(s)
    )


def _extract_failure_error_signature(tool: str, receipt: str) -> str:
    """Derive a redacted diagnostic signature for failing `RUN exit=<N>` receipts.

    Preserves `_extract_error_summary()` behavior while sharpening Python tracebacks
    and skipping non-diagnostic wrapper, banner, progress, and status lines.
    """
    base_summary = _extract_error_summary(tool, receipt)
    raw = str(receipt or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not raw:
        return base_summary
    run = _RUN_STATUS.match(raw)
    if not run or not run[1].isdigit():
        return base_summary
    exit_code = int(run[1])
    if exit_code == 0:
        return base_summary
    parts = _TRACE_HEADER.split(raw)
    if len(parts) > 1:
        tail = parts[-1]
        exc_line: str | None = None
        fallback_line: str | None = None
        for ln in tail.splitlines():
            if not ln or ln[0].isspace():
                continue
            stripped = ln.strip()
            if stripped.startswith(("File ", "During handling", "The above exception")):
                continue
            if re.match(rf"^({_EXCEPTION})(?:\s*:|\s*$)", stripped):
                exc_line = stripped
                continue
            if re.match(r"^([A-Za-z_][A-Za-z0-9_.]*):", stripped):
                fallback_line = stripped
        picked = exc_line or fallback_line
        if picked:
            return _normalize_error_summary(f"RUN exit={exit_code}: {_redact_secrets(picked)}")
        return base_summary
    tail_lines = [ln.strip() for ln in raw.splitlines()[1:] if ln.strip()]
    meaningful = [ln for ln in tail_lines if not _is_failure_sig_noise_line(ln)]
    diag = next((ln for ln in meaningful if _has_failure_sig_diag_hint(ln)), None)
    if diag is not None:
        return _normalize_error_summary(f"RUN exit={exit_code}: {_redact_secrets(diag)}")
    base_diag = next((ln for ln in tail_lines if RE_ERROR_DIAG_HINT.search(ln)), None)
    if base_diag is None and tail_lines:
        base_diag = tail_lines[0]
    if base_diag is not None and _is_failure_sig_noise_line(base_diag) and meaningful:
        return _normalize_error_summary(f"RUN exit={exit_code}: {_redact_secrets(meaningful[0])}")
    return base_summary


def _save_toolcalls_cache(cache_path: Path, kit_sig: str, files_map: dict[str, dict[str, Any]]) -> None:
    payload = {
        "schemaVersion": CACHE_SCHEMA_VERSION,
        "kitSkillsSignature": kit_sig,
        "updatedAt": now_iso(),
        "files": files_map,
    }
    tmp_path = None
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w", dir=cache_path.parent, prefix=f".{cache_path.name}.", delete=False
        ) as fh:
            tmp_path = Path(fh.name)
            json.dump(payload, fh, separators=(",", ":"))
        os.replace(tmp_path, cache_path)
    except OSError:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass


def _check_cache_target(path: Path, *inputs: Path) -> None:
    target = path.resolve()
    if target.name in {"toolcalls.jsonl", "ledger.jsonl", "episodes.jsonl"} or any(
        target == source.resolve() for source in inputs
    ):
        raise ValueError("cache file must be separate from input data")


def _cache_digest(key: str, entry: dict[str, Any]) -> str:
    # Detect incomplete edits, including dropped failure offsets or swapped entries.
    body = {k: v for k, v in entry.items() if k != "digest"}
    return hashlib.sha256((key + json.dumps(body, separators=(",", ":"))).encode()).hexdigest()


def _select_streams(
    stream_filter: str,
    stream_dirs: Mapping[str, StreamRunDirs] | None,
    hours: float,
) -> dict[str, StreamRunDirs]:
    if not math.isfinite(hours) or hours <= 0:
        raise ValueError("--hours must be positive and finite")
    dirs: Mapping[str, StreamRunDirs] = stream_dirs if stream_dirs is not None else default_stream_run_dirs()
    if stream_filter != "all" and stream_filter not in dirs:
        raise ValueError(f"Unknown stream: {stream_filter}")
    # Aliases within one stream are harmless. Reusing a runs directory across
    # streams makes it impossible to tell which experiment owns its calls.
    owners: dict[str, str] = {}
    for stream, roots in dirs.items():
        for root in _normalize_stream_run_dirs(roots):
            owner = owners.setdefault(_canonical_path(root), stream)
            if owner != stream and stream_filter in ("all", owner, stream):
                raise ValueError("The same runs directory belongs to multiple streams")
    return dict(dirs) if stream_filter == "all" else {stream_filter: dirs[stream_filter]}


def _iter_stream_toolcall_files(value: StreamRunDirs) -> list[str]:
    """Return toolcalls.jsonl paths across one or more run roots, deduplicated by real path."""
    files: list[str] = []
    seen_idx: dict[str, int] = {}
    for base_dir in _normalize_stream_run_dirs(value):
        if not base_dir.is_dir():
            continue
        for path in sorted(base_dir.glob("*/toolcalls.jsonl")):
            fp = str(path)
            resolved = _canonical_path(fp)
            prev_idx = seen_idx.get(resolved)
            if prev_idx is not None:
                # Prefer the canonical non-symlink path when both symlink and target are scanned.
                if os.path.abspath(fp) == resolved and os.path.abspath(files[prev_idx]) != resolved:
                    files[prev_idx] = fp
                continue
            seen_idx[resolved] = len(files)
            files.append(fp)
    return files


def _log_files(dirs: Mapping[str, StreamRunDirs], cache: dict[str, dict[str, Any]]):
    for stream, base_dirs in dirs.items():
        for fp in _iter_stream_toolcall_files(base_dirs):
            path = Path(fp)
            try:
                st = path.stat()
            except OSError:
                continue
            stamp = [st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_ino]
            key = _cache_file_key(fp)
            entry = cache.get(key)
            if entry is not None and (
                entry.get("stamp") != stamp or entry.get("digest") != _cache_digest(key, entry)
            ):
                entry = None
            yield stream, path, key, stamp, entry


def _invalid_constant(raw: str):
    raise ValueError(f"Non-finite JSON number: {raw}")


def _parse_row(line: bytes):
    try:
        rec = json.loads(line.decode("utf-8"), parse_constant=_invalid_constant)
    except (ValueError, RecursionError):
        return None
    ts = parse_ts(rec.get("ts")) if isinstance(rec, dict) else None
    return (ts.timestamp(), rec) if ts is not None else None


def _rows(path: Path):
    """Use byte offsets, including for CRLF, legacy CR and a partial final line."""
    offset = 0
    with path.open("rb") as fh:
        for chunk in fh:
            for line in chunk.splitlines(keepends=True):
                if line.strip():
                    yield offset, _parse_row(line)
                offset += len(line)


def iter_toolcalls_single_file(path: Path):
    for offset, row in _rows(path):
        if row is not None:
            yield offset, *row


def _receipt_text(rec: dict[str, Any]) -> str:
    receipt = rec.get("receipt")
    if isinstance(receipt, dict):
        return json.dumps(receipt)
    return str(receipt or "")


def _failure_kind(tool: str, receipt: str, failed: bool) -> tuple[str | None, str | None]:
    raw = receipt.lstrip()
    if tool == "workspace_run" and raw.startswith("RUN blocked ("):
        match = re.match(r"RUN blocked \((?:[^\n]*,\s*)?precheck,\s*(?:code=)?([A-Z][A-Z0-9_]+)\b", raw)
        if not match and raw.split("\n", 1)[0].endswith("..."):
            match = re.search(r"(?m)^hint:.*\bcode=([A-Z][A-Z0-9_]+)\b", raw)
        if match:
            return "precheck", match[1]
    if tool in ("workspace_write", "workspace_edit") and re.match(
        r"(?:\[tool failed\]\s*)?WORKSPACE_INVALID_URL_TOKEN:", raw
    ):
        return "precheck", "WORKSPACE_INVALID_URL_TOKEN"
    status = _RUN_STATUS.match(raw)
    if (
        failed or raw.startswith("[tool failed]") or (status and status[1] != "0")
        or _RUN_STEP_FAILURE.match(raw) or _RUN_INNER.match(raw)
    ):
        return "real", None
    return None, None


def _run_exit_code(receipt: str) -> int | None:
    match = _RUN_STATUS.match(receipt.lstrip())
    if not match:
        return None
    token = match.group(1)
    return int(token) if token.isdigit() else None


def _tdd_red_error_sig(stream: str, tool: str, args: Any, receipt: str) -> str | None:
    if not stream or stream == "main" or tool != "workspace_run":
        return None
    exit_code = _run_exit_code(receipt)
    if exit_code is None or exit_code == 0:
        return None
    scripts = extract_script_texts(tool, args)
    if not any(RE_TDD_TEST_RUNNER.search(s) for s in scripts):
        return None
    if RE_TDD_ENV_FAILURE.search(receipt):
        return None
    sig_parts: list[str] = []
    for line in receipt.splitlines():
        sline = line.strip()
        if not sline or sline.startswith("RUN exit="):
            continue
        if RE_TDD_SIG_LINE.search(sline):
            sig_parts.append(re.sub(r"\b\d+(?:\.\d+)?(?:ms|s)\b", "<T>", sline)[:160])
            if len(sig_parts) >= 2:
                break
    if not sig_parts:
        if not RE_TDD_RUNNER_OUTPUT.search(receipt) and RE_TDD_NON_RUNNER_CLI_ERROR.search(receipt):
            return None
        tail_lines = [
            ln.strip()
            for ln in receipt.splitlines()
            if ln.strip() and not ln.strip().startswith("RUN exit=")
        ]
        sig_parts = [re.sub(r"\b\d+(?:\.\d+)?(?:ms|s)\b", "<T>", ln)[:160] for ln in tail_lines[-2:]]
    raw_sig = f"exit={exit_code}|" + "|".join(sig_parts)
    return hashlib.sha1(raw_sig.encode("utf-8", errors="replace")).hexdigest()[:12]


def _summarize_toolcalls_file(
    path: Path,
    window_ep: float,
    stop: float,
    re_kit_direct: re.Pattern[str],
    known_skills: tuple[str, ...],
    stream: str = "",
) -> dict[str, Any]:
    """Keep counts, enums, timestamps and sparse offsets, never receipts or arguments."""
    times: list[float] = []
    # Keep sparse exceptions separately. A turn boundary isn't an action sample.
    excluded: list[float] = []
    failed_times: list[float] = []
    offsets: list[list[Any]] = []
    kit_hits: list[list[Any]] = []
    prechecks = loop_calls = streak = 0
    previous_error = None

    total_calls = 0
    rounds_seen: set[str] = set()
    tool_counts: collections.Counter[str] = collections.Counter()
    device_counts: collections.Counter[str] = collections.Counter()
    failed_by_tool: collections.Counter[str] = collections.Counter()
    durations: list[float] = []
    total_receipt_chars = 0
    failed_calls = 0
    tdd_red_phase = 0
    tdd_streak_sig: str | None = None
    tdd_streak_count = 0

    def _flush_tdd_streak() -> None:
        nonlocal tdd_red_phase, tdd_streak_sig, tdd_streak_count
        if 0 < tdd_streak_count < 3:
            tdd_red_phase += tdd_streak_count
        tdd_streak_sig = None
        tdd_streak_count = 0

    syntax_gate_hits = 0
    dollar_glue_hits = 0
    escaped_percent_hits = 0
    suspicious_calls = 0
    rewrite_rework_est = 0

    empty_tail_0b_count = 0
    max_empty_tail_streak = 0
    cur_empty_tail_streak: dict[str, int] = collections.defaultdict(int)
    duplicate_calls = 0

    bg_jobs_started = 0
    auto_wake_signals = 0
    bg_wait_calls = 0
    bg_tail_calls = 0

    prev_call_sig: tuple[str, str] | None = None
    last_write_state: dict[str, tuple[bool, int]] = {}

    for offset, ts_ep, rec in iter_toolcalls_single_file(path):
        times.append(ts_ep)
        tool = _safe_token(rec.get("tool"))
        args = rec.get("args")
        receipt = _receipt_text(rec)

        if tool == "workspace_run":
            for script_txt in extract_script_texts(tool, args):
                for m in RE_KIT_CALL.finditer(script_txt):
                    skill = m.group(1)
                    if skill in known_skills:
                        kit_hits.append([ts_ep, skill])
                for m in re_kit_direct.finditer(script_txt):
                    kit_hits.append([ts_ep, m.group(1)])

        kind, precheck = _failure_kind(tool, receipt, bool(rec.get("failed")))
        if kind:
            offsets.append([ts_ep, offset])
        if not trial_call(rec):
            excluded.append(ts_ep)
        elif kind:
            failed_times.append(ts_ep)
        if not window_ep <= ts_ep <= stop:
            continue

        total_calls += 1
        tool_counts[tool] += 1
        outcome = device_outcome(tool, receipt, bool(rec.get("failed")))
        if outcome:
            device_counts[outcome] += 1

        resp_key = str(rec.get("resp") or f"round:{rec.get('round')}")
        rounds_seen.add(resp_key)

        dur_ms = rec.get("durMs")
        if isinstance(dur_ms, (int, float)) and math.isfinite(dur_ms) and dur_ms >= 0:
            durations.append(float(dur_ms))

        chars = rec.get("chars")
        if isinstance(chars, int) and chars >= 0:
            total_receipt_chars += chars
        else:
            total_receipt_chars += len(receipt)

        is_failed = kind is not None
        if is_failed:
            failed_calls += 1
            failed_by_tool[tool] += 1
            prechecks += int(kind == "precheck")
            error = (tool, _extract_failure_code(receipt, precheck))
            streak = streak + 1 if error == previous_error else 1
            previous_error = error
            if streak >= 3:
                loop_calls += 3 if streak == 3 else 1
        else:
            previous_error = None

        if tool == "workspace_run":
            tdd_sig = (
                _tdd_red_error_sig(stream, tool, args, receipt)
                if (is_failed and kind != "precheck")
                else None
            )
            if tdd_sig is not None:
                if tdd_sig == tdd_streak_sig:
                    tdd_streak_count += 1
                else:
                    _flush_tdd_streak()
                    tdd_streak_sig = tdd_sig
                    tdd_streak_count = 1
            else:
                _flush_tdd_streak()

        if tool in ("workspace_write", "workspace_edit", "workspace_run"):
            call_glue = 0
            call_pct = 0
            for txt in extract_script_texts(tool, args):
                call_glue += len(RE_DOLLAR_GLUE.findall(txt))
                call_pct += len(RE_ESCAPED_PERCENT.findall(txt))
            if call_glue or call_pct:
                suspicious_calls += 1
                dollar_glue_hits += call_glue
                escaped_percent_hits += call_pct

            syntax_hit = tool in ("workspace_write", "workspace_edit") and bool(RE_SYNTAX_GATE.search(receipt))
            if syntax_hit:
                syntax_gate_hits += 1

            if tool in ("workspace_write", "workspace_edit") and isinstance(args, dict):
                fpath = str(args.get("path") or "")
                prev_bad, prev_seq = last_write_state.get(fpath, (False, -999))
                raw_seq = rec.get("seq")
                cur_seq = raw_seq if type(raw_seq) is int and raw_seq > 0 else total_calls
                if fpath and prev_bad and (cur_seq - prev_seq) <= 3:
                    rewrite_rework_est += 1
                last_write_state[fpath] = (bool(syntax_hit or is_failed or call_glue > 0), cur_seq)
            elif tool == "workspace_run" and (call_glue > 0 or call_pct > 0) and is_failed:
                rewrite_rework_est += 1

        try:
            args_sig = json.dumps(args, sort_keys=True, ensure_ascii=False)
        except TypeError:
            args_sig = str(args)
        sig = (tool, args_sig)
        if prev_call_sig == sig and tool != "end_turn":
            duplicate_calls += 1
        prev_call_sig = sig

        if tool == "workspace_run" and "RUN bg id=" in receipt:
            bg_jobs_started += 1
            if "auto-wake" in receipt:
                auto_wake_signals += 1
        if tool == "workspace_job" and isinstance(args, dict):
            action = args.get("action")
            job_id = str(args.get("id") or "")
            if action == "wait":
                bg_wait_calls += 1
                if "JOB " in receipt and " done " in receipt:
                    auto_wake_signals += 1
            elif action == "tail":
                bg_tail_calls += 1
                if "(running," in receipt and "0B)" in receipt:
                    empty_tail_0b_count += 1
                    cur_empty_tail_streak[job_id] += 1
                    if cur_empty_tail_streak[job_id] > max_empty_tail_streak:
                        max_empty_tail_streak = cur_empty_tail_streak[job_id]
                else:
                    cur_empty_tail_streak[job_id] = 0

    _flush_tdd_streak()

    return {
        "times": sorted(times),
        # TDD red phases are attributed to worker streams only.
        "isWorker": stream != "main",
        "windowStartIndex": sum(t < window_ep for t in times),
        "excluded": sorted(excluded),
        "failedTimes": sorted(failed_times),
        "failureOffsets": offsets,
        "kitHits": kit_hits,
        "full": {
            "prechecks": prechecks,
            "tddRedPhase": tdd_red_phase,
            "loopCalls": loop_calls,
            "totalCalls": total_calls,
            "uniqueRounds": len(rounds_seen),
            "toolCounts": dict(tool_counts),
            "deviceOutcomes": dict(device_counts),
            "failedByTool": dict(failed_by_tool),
            "durs": durations,
            "totalReceiptChars": total_receipt_chars,
            "failedCalls": failed_calls,
            "syntaxGateHits": syntax_gate_hits,
            "dollarGlueHits": dollar_glue_hits,
            "escapedPercentHits": escaped_percent_hits,
            "suspiciousCalls": suspicious_calls,
            "rewriteReworkEst": rewrite_rework_est,
            "emptyTail0bCount": empty_tail_0b_count,
            "maxEmptyTailStreak": max_empty_tail_streak,
            "duplicateCalls": duplicate_calls,
            "bgJobsStarted": bg_jobs_started,
            "autoWakeSignals": auto_wake_signals,
            "bgWaitCalls": bg_wait_calls,
            "bgTailCalls": bg_tail_calls,
        },
    }


def _compute_stats_core(
    stream_filter: str = "all",
    hours: float = 24.0,
    stream_dirs: Mapping[str, StreamRunDirs] | None = None,
    now_dt: dt.datetime | None = None,
    episodes_file: Path | None = None,
    use_cache: bool = True,
    cache_file: Path | None = None,
    kit_scripts_dir: Path | None = None,
    windows: Sequence[tuple[str, float]] = (),
) -> tuple[dict[str, Any], dict[str, Any]]:
    now_dt = now_dt or dt.datetime.now().astimezone()
    active_dirs = _select_streams(stream_filter, stream_dirs, hours)

    window_cutoff = now_dt - dt.timedelta(hours=hours)
    cutoff_7d = now_dt - dt.timedelta(days=7)
    cutoff_30d = now_dt - dt.timedelta(days=30)

    window_ep = window_cutoff.timestamp()
    cutoff_7d_ep = cutoff_7d.timestamp()
    cutoff_30d_ep = cutoff_30d.timestamp()
    prechecks = loop_calls = tdd_red_phase = 0

    total_calls = 0
    total_rounds = 0
    stream_calls: collections.Counter[str] = collections.Counter()
    failed_by_stream: collections.Counter[str] = collections.Counter()
    tool_counts: collections.Counter[str] = collections.Counter()
    device_counts: collections.Counter[str] = collections.Counter()
    failed_by_tool: collections.Counter[str] = collections.Counter()
    durations: list[float] = []
    total_receipt_chars = 0
    failed_calls = 0

    syntax_gate_hits = 0
    dollar_glue_hits = 0
    escaped_percent_hits = 0
    suspicious_calls = 0
    rewrite_rework_est = 0

    empty_tail_0b_count = 0
    max_empty_tail_streak = 0
    duplicate_calls = 0

    bg_jobs_started = 0
    auto_wake_signals = 0
    bg_wait_calls = 0
    bg_tail_calls = 0

    kit_window: collections.Counter[str] = collections.Counter()
    kit_7d: collections.Counter[str] = collections.Counter()
    kit_30d: collections.Counter[str] = collections.Counter()

    scripts_dir = kit_scripts_dir if kit_scripts_dir is not None else KIT_SCRIPTS_DIR
    known_skills = discover_kit_skills(scripts_dir)
    re_kit_direct = build_direct_kit_regex(known_skills)
    kit_sig = compute_kit_skills_signature(known_skills)

    effective_cache_path: Path | None = None
    if use_cache:
        if cache_file is not None:
            effective_cache_path = cache_file
        elif stream_dirs is None:
            effective_cache_path = DEFAULT_CACHE_FILE

    cache_map: dict[str, dict[str, Any]] = {}
    cache_dirty = False
    cache_hits = 0
    cache_misses = 0
    straddle_rescans = 0

    if effective_cache_path is not None:
        _check_cache_target(effective_cache_path, episodes_file or DEFAULT_EPISODES, DEFAULT_LEDGER, DEFAULT_KIT_REGISTRY)
        cache_map = _load_toolcalls_cache(effective_cache_path, kit_sig)

    # A cached summary remains exact while the cutoff selects the same rows.
    # Sorted timestamps also serve independent ledger windows without rereading logs.
    window_counts = {key: [0, 0] for key in windows}
    stop = now_dt.timestamp()
    for stream, path, key, stamp, entry in _log_files(active_dirs, cache_map):
        if entry is not None:
            times = entry["times"]
            if (entry.get("isWorker") != (stream != "main")
                    or entry["windowStartIndex"] != bisect_left(times, window_ep)
                    or in_window(times, window_ep, stop) != entry["full"]["totalCalls"]):
                straddle_rescans += 1
                entry = None
        if entry is None:
            try:
                entry = _summarize_toolcalls_file(
                    path, window_ep, stop, re_kit_direct, known_skills, stream=stream
                )
            except OSError:
                continue
            if effective_cache_path is not None:
                entry["stamp"] = stamp
                entry["digest"] = _cache_digest(key, entry)
                cache_map[key] = entry
                cache_dirty = True
                cache_misses += 1
        else:
            cache_hits += 1
        for (scope, cutoff), counts in window_counts.items():
            if scope == stream:
                counts[0] += in_window(entry["times"], cutoff, stop) - in_window(entry["excluded"], cutoff, stop)
                counts[1] += in_window(entry["failedTimes"], cutoff, stop)
        for ts_ep, skill in entry["kitHits"]:
            if ts_ep > stop:
                continue
            if ts_ep >= cutoff_30d_ep:
                kit_30d[skill] += 1
            if ts_ep >= cutoff_7d_ep:
                kit_7d[skill] += 1
            if ts_ep >= window_ep:
                kit_window[skill] += 1
        full = entry["full"]
        if not full["totalCalls"]:
            continue
        total_calls += full["totalCalls"]
        stream_calls[stream] += full["totalCalls"]
        total_rounds += full["uniqueRounds"]
        tool_counts.update(full["toolCounts"])
        device_counts.update(full["deviceOutcomes"])
        failed_calls += full["failedCalls"]
        prechecks += full["prechecks"]
        tdd_red_phase += int(full.get("tddRedPhase", 0))
        loop_calls += full["loopCalls"]
        if full["failedCalls"]:
            failed_by_stream[stream] += full["failedCalls"]
        failed_by_tool.update(full["failedByTool"])
        durations.extend(full["durs"])
        total_receipt_chars += full["totalReceiptChars"]
        syntax_gate_hits += full["syntaxGateHits"]
        dollar_glue_hits += full["dollarGlueHits"]
        escaped_percent_hits += full["escapedPercentHits"]
        suspicious_calls += full["suspiciousCalls"]
        rewrite_rework_est += full["rewriteReworkEst"]
        empty_tail_0b_count += full["emptyTail0bCount"]
        max_empty_tail_streak = max(max_empty_tail_streak, full["maxEmptyTailStreak"])
        duplicate_calls += full["duplicateCalls"]
        bg_jobs_started += full["bgJobsStarted"]
        auto_wake_signals += full["autoWakeSignals"]
        bg_wait_calls += full["bgWaitCalls"]
        bg_tail_calls += full["bgTailCalls"]

    if effective_cache_path is not None and cache_dirty:
        _save_toolcalls_cache(effective_cache_path, kit_sig, cache_map)

    avg_dur = round(sum(durations) / len(durations), 1) if durations else 0.0
    p95_dur = percentile(durations, 0.95)
    top_tools = [{"tool": k, "count": v} for k, v in tool_counts.most_common(8)]

    all_skills = sorted(set(kit_window.keys()) | set(kit_7d.keys()) | set(kit_30d.keys()))
    kit_usage = {
        sk: {
            "window": kit_window.get(sk, 0),
            "7d": kit_7d.get(sk, 0),
            "30d": kit_30d.get(sk, 0),
        }
        for sk in all_skills
    }

    stats_data = {
        "generatedAt": now_dt.isoformat(timespec="seconds"),
        "stream": stream_filter,
        "windowHours": hours,
        "since": window_cutoff.isoformat(timespec="seconds"),
        "summary": {
            "totalCalls": total_calls,
            "totalRounds": total_rounds,
            "failedCalls": failed_calls,
            "realFailedCalls": max(0, failed_calls - prechecks - tdd_red_phase),
            "precheckBlocked": prechecks,
            "tddRedPhase": tdd_red_phase,
            "byStream": dict(stream_calls),
            "avgDurMs": avg_dur,
            "p95DurMs": p95_dur,
            "totalReceiptChars": total_receipt_chars,
        },
        "repairLoop": {"callsInLoops": loop_calls},
        "topTools": top_tools,
        "fidelity": {
            "syntaxGateHits": syntax_gate_hits,
            "suspiciousCalls": suspicious_calls,
            "dollarGlueHits": dollar_glue_hits,
            "escapedPercentHits": escaped_percent_hits,
            "rewriteReworkEst": rewrite_rework_est,
        },
        "waste": {
            "emptyTail0bCount": empty_tail_0b_count,
            "maxEmptyTailStreak": max_empty_tail_streak,
            "duplicateCalls": duplicate_calls,
        },
        "backgroundJobs": {
            "started": bg_jobs_started,
            "autoWakeSignals": auto_wake_signals,
            "waitCalls": bg_wait_calls,
            "tailCalls": bg_tail_calls,
        },
        "deviceOutcomes": dict(device_counts),
        "kitUsageBasis": "command_text",
        "kitUsage": kit_usage,
        "episodes": compute_episode_stats(episodes_file if episodes_file is not None else DEFAULT_EPISODES, window_cutoff),
    }

    diag = {
        "windows": window_counts,
        "toolCounts": dict(tool_counts),
        "failedByTool": dict(failed_by_tool),
        "failedByStream": dict(failed_by_stream),
        "cache": {
            "enabled": effective_cache_path is not None,
            "hits": cache_hits,
            "misses": cache_misses,
            "straddleRescans": straddle_rescans,
        },
    }
    return stats_data, diag


def compute_stats(
    stream_filter: str = "all",
    hours: float = 24.0,
    stream_dirs: Mapping[str, StreamRunDirs] | None = None,
    now_dt: dt.datetime | None = None,
    episodes_file: Path | None = None,
    use_cache: bool = True,
    cache_file: Path | None = None,
    kit_scripts_dir: Path | None = None,
) -> dict[str, Any]:
    stats_data, _ = _compute_stats_core(
        stream_filter=stream_filter,
        hours=hours,
        stream_dirs=stream_dirs,
        now_dt=now_dt,
        episodes_file=episodes_file,
        use_cache=use_cache,
        cache_file=cache_file,
        kit_scripts_dir=kit_scripts_dir,
    )
    return stats_data


def _infer_wall_sec(started_at: Any, ended_at: Any) -> float | None:
    s_dt = parse_ts(started_at)
    e_dt = parse_ts(ended_at)
    if s_dt is None or e_dt is None:
        return None
    return round(max(0.0, (e_dt - s_dt).total_seconds()), 1)


def compute_episode_stats(episodes_path: Path, window_cutoff: dt.datetime) -> dict[str, Any]:
    empty = {
        "total": 0,
        "byOutcome": {},
        "byTarget": {},
        "medianWallSec": 0.0,
        "avgWallSec": 0.0,
        "totalWallSumSec": 0.0,
        "medianTotalWallSec": 0.0,
        "avgTotalWallSec": 0.0,
        "totalAttempts": 0,
        "cancelledAttempts": 0,
        "failedAttempts": 0,
        "retryTasks": 0,
        "avgSteers": 0.0,
        "withKit": 0,
        "withKitDeclared": 0,
        "matchedArtifacts": 0,
        "reconciledReports": 0,
    }
    if not episodes_path.is_file():
        return empty
    by_task: dict[str, dict[str, Any]] = {}
    has_finish_on_last: dict[str, bool] = {}
    with episodes_path.open("r", encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            line = raw.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(ev, dict):
                continue
            tid = ev.get("taskId")
            if not isinstance(tid, str) or not tid:
                continue
            ts_dt = parse_ts(ev.get("ts"))
            if tid not in by_task:
                has_finish_on_last[tid] = False
                by_task[tid] = {
                    "taskId": tid,
                    "target": ev.get("target") or "unknown",
                    "status": "running",
                    "outcome": None,
                    "steerCount": 0,
                    "wallSec": None,
                    "attempts": [],
                    "kitUsed": [],
                    "lastTs": ts_dt,
                }
            row = by_task[tid]
            if ts_dt is not None and (row["lastTs"] is None or ts_dt > row["lastTs"]):
                row["lastTs"] = ts_dt
            if ev.get("target"):
                row["target"] = ev["target"]
            etype = ev.get("event")
            if etype == "dispatch":
                row["status"] = "running"
                row.update(outcome=None, artifactCheck=None, reconciled=False, kitUsed=[], wallSec=None)
                row["attempts"].append({
                    "target": ev.get("target") or row["target"],
                    "outcome": None,
                    "wallSec": None,
                    "wallSecSource": None,
                    "startedAt": ev.get("ts"),
                    "endedAt": None,
                })
                has_finish_on_last[tid] = False
            elif etype == "steer":
                row["steerCount"] += 1
            elif etype == "cancel":
                row["status"] = "cancelled"
                row["outcome"] = "cancelled"
                if not row["attempts"] or has_finish_on_last[tid]:
                    row["attempts"].append({
                        "target": ev.get("target") or row["target"],
                        "outcome": "cancelled",
                        "wallSec": None,
                        "wallSecSource": None,
                        "startedAt": ev.get("ts"),
                        "endedAt": ev.get("ts"),
                    })
                    has_finish_on_last[tid] = False
                else:
                    att = row["attempts"][-1]
                    att["outcome"] = "cancelled"
                    if ev.get("ts"):
                        att["endedAt"] = ev["ts"]
                    if ev.get("target"):
                        att["target"] = ev["target"]
                    if att["wallSec"] is None:
                        inferred = _infer_wall_sec(att.get("startedAt"), att.get("endedAt"))
                        if inferred is not None:
                            att["wallSec"] = inferred
                            att["wallSecSource"] = "inferred_cancel"
            elif etype == "finish":
                outcome = ev.get("outcome") or "unknown"
                row["artifactCheck"] = ev.get("artifactCheck")
                row["reconciled"] = ev.get("reconciled") is True
                row["status"] = outcome
                row["outcome"] = outcome
                raw_wall = ev.get("wallSec")
                fin_wall = float(raw_wall) if isinstance(raw_wall, (int, float)) else None
                if fin_wall is not None:
                    row["wallSec"] = fin_wall
                if isinstance(ev.get("kitUsed"), list):
                    row["kitUsed"] = list(dict.fromkeys(row["kitUsed"] + [str(x) for x in ev["kitUsed"] if x]))
                if not row["attempts"]:
                    row["attempts"].append({
                        "target": ev.get("target") or row["target"],
                        "outcome": outcome,
                        "wallSec": fin_wall,
                        "wallSecSource": "finish" if fin_wall is not None else None,
                        "startedAt": ev.get("ts"),
                        "endedAt": ev.get("ts"),
                    })
                else:
                    att = row["attempts"][-1]
                    att["outcome"] = outcome
                    if ev.get("ts"):
                        att["endedAt"] = ev["ts"]
                    if ev.get("target"):
                        att["target"] = ev["target"]
                    if fin_wall is not None:
                        att["wallSec"] = fin_wall
                        att["wallSecSource"] = "finish"
                    elif att["wallSec"] is None:
                        inferred = _infer_wall_sec(att.get("startedAt"), att.get("endedAt"))
                        if inferred is not None:
                            att["wallSec"] = inferred
                            att["wallSecSource"] = "inferred_finish"
                has_finish_on_last[tid] = True

    in_win = [r for r in by_task.values() if r["lastTs"] is not None and r["lastTs"] >= window_cutoff]
    by_outcome: collections.Counter[str] = collections.Counter()
    by_target: collections.Counter[str] = collections.Counter()
    walls: list[float] = []
    total_walls: list[float] = []
    steers: list[int] = []
    total_attempts = 0
    cancelled_attempts = 0
    failed_attempts = 0
    retry_tasks = 0
    with_kit = 0
    for r in in_win:
        attempts = r["attempts"]
        att_count = len(attempts)
        total_attempts += att_count
        cancelled_attempts += sum(1 for a in attempts if a.get("outcome") == "cancelled")
        failed_attempts += sum(1 for a in attempts if a.get("outcome") == "failed")
        if att_count > 1:
            retry_tasks += 1
        att_walls = [float(a["wallSec"]) for a in attempts if isinstance(a.get("wallSec"), (int, float))]
        if att_walls:
            total_walls.append(round(sum(att_walls), 1))
        by_outcome[str(r["status"])] += 1
        by_target[str(r["target"])] += 1
        steers.append(int(r["steerCount"]))
        if r["wallSec"] is not None:
            walls.append(float(r["wallSec"]))
        if r["kitUsed"]:
            with_kit += 1

    return {
        "total": len(in_win),
        "byOutcome": dict(by_outcome),
        "byTarget": dict(by_target),
        "medianWallSec": percentile(walls, 0.5) if walls else 0.0,
        "avgWallSec": round(sum(walls) / len(walls), 1) if walls else 0.0,
        "totalWallSumSec": round(sum(total_walls), 1) if total_walls else 0.0,
        "medianTotalWallSec": percentile(total_walls, 0.5) if total_walls else 0.0,
        "avgTotalWallSec": round(sum(total_walls) / len(total_walls), 1) if total_walls else 0.0,
        "totalAttempts": total_attempts,
        "cancelledAttempts": cancelled_attempts,
        "failedAttempts": failed_attempts,
        "retryTasks": retry_tasks,
        "avgSteers": round(sum(steers) / len(steers), 2) if steers else 0.0,
        "withKit": with_kit,  # Legacy field, never the number of observed executions.
        "withKitDeclared": with_kit,
        "matchedArtifacts": sum(r.get("artifactCheck") == "matched" for r in in_win),
        "reconciledReports": sum(bool(r.get("reconciled")) for r in in_win),
    }


def load_ledger_events(ledger_path: Path) -> list[dict[str, Any]]:
    if not ledger_path.is_file():
        return []
    events: list[dict[str, Any]] = []
    with ledger_path.open("r", encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError as err:
                raise RuntimeError(f"Malformed JSONL at {ledger_path}:{lineno}: {err}") from err
            if isinstance(obj, dict):
                events.append(obj)
    return events


def aggregate_ledger(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for ev in events:
        eid = ev.get("id")
        if not isinstance(eid, str) or not eid:
            continue
        if eid not in by_id:
            order.append(eid)
            by_id[eid] = {
                "id": eid,
                "title": "",
                "source": "",
                "triggerEvidence": "",
                "commitOrArtifact": "",
                "prediction": "",
                "windowHours": 24,
                "minCalls": 200,
                "policy": "both",
                "stream": None,
                "basis": "legacy",
                "verdict": "pending",
                "createdAt": "",
                "updatedAt": "",
                "eventsCount": 0,
            }
        row = by_id[eid]
        row["eventsCount"] += 1
        for k in ("title", "source", "triggerEvidence", "commitOrArtifact", "prediction", "windowHours", "minCalls"):
            if ev.get(k) not in (None, ""):
                row[k] = ev[k]
        ev_type = ev.get("event")
        if ev_type == "propose":
            for key in ("stream", "policy", "maxFailureRate"):
                if key in ev:
                    row[key] = ev[key]
            row["basis"] = "pending"
        if ev_type == "verdict" and ev.get("result"):
            row["verdict"] = ev["result"]
            row["basis"] = ev.get("basis", "legacy")
        elif ev_type == "rollback":
            row["verdict"] = "rolled_back"
        elif ev.get("verdict"):
            row["verdict"] = ev["verdict"]
        if ev.get("metrics") is not None:
            row["metrics"] = ev["metrics"]
        if ev.get("note"):
            row["note"] = ev["note"]
        if ev.get("ts"):
            if not row["createdAt"]:
                row["createdAt"] = ev["ts"]
            row["updatedAt"] = ev["ts"]
    return [by_id[eid] for eid in order]


def append_ledger_event(ledger_path: Path, event: dict[str, Any]) -> None:
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(event, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
    # A valid historical JSONL file may lack the optional final newline.
    # Add a separator under the existing writer lock, leaving old bytes intact.
    with ledger_path.open("a+b") as fh:
        if fh.seek(0, os.SEEK_END):
            fh.seek(-1, os.SEEK_END)
            if fh.read(1) not in (b"\n", b"\r"):
                line = "\n" + line
        fh.write(line.encode("utf-8"))


def parse_metrics_arg(raw: str) -> dict[str, Any]:
    s = raw.strip()
    if not s:
        raise ValueError("--metrics-json cannot be empty")
    p = Path(s)
    if not s.startswith("{") and p.is_file():
        s = p.read_text(encoding="utf-8").strip()
    try:
        parsed = json.loads(s, parse_constant=_invalid_constant)
    except ValueError as err:
        raise ValueError(f"Invalid --metrics-json: {err}") from err
    if not isinstance(parsed, dict):
        raise ValueError("--metrics-json must decode to a JSON object")
    return parsed


def _failure_row(ts: float, rec: dict[str, Any]) -> dict[str, Any] | None:
    tool = _safe_token(rec.get("tool"))
    receipt = _receipt_text(rec)
    kind, precheck = _failure_kind(tool, receipt, bool(rec.get("failed")))
    if kind is None:
        return None
    return {
        "ts": rec["ts"], "tool": tool, "kind": kind,
        "code": _extract_failure_code(receipt, precheck), "_time": ts,
    }


def _indexed_failures(path: Path, entry: dict[str, Any], cutoff: float) -> list[dict[str, Any]] | None:
    """Read only candidate lines. Discard the entire batch on a stale offset."""
    offsets = [(ts, off) for ts, off in entry["failureOffsets"] if ts >= cutoff]
    if not offsets:
        return []
    rows = []
    with path.open("rb") as fh:
        for ts, offset in offsets:
            fh.seek(offset)
            row = _parse_row(fh.readline().partition(b"\r")[0])
            if not row or row[0] != ts:
                return None
            failure = _failure_row(*row)
            if not failure:
                return None
            rows.append(failure)
    return rows


def _failure_rows(path: Path, entry: dict[str, Any] | None, cutoff: float):
    if entry is not None:
        rows = _indexed_failures(path, entry, cutoff)
        if rows is not None:
            yield from rows
            return
    for _, ts, rec in iter_toolcalls_single_file(path):
        if ts >= cutoff and (row := _failure_row(ts, rec)):
            yield row


VALID_FAILURE_GROUP_BY = ("none", "code", "tool", "kind", "stream")
VALID_FAILURE_KINDS = ("all", "real", "precheck")


def compute_failures(
    stream_filter: str = "all",
    hours: float = 24.0,
    tool_filter: str | None = None,
    kind_filter: str = "all",
    limit: int = 20,
    group_by: str = "none",
    stream_dirs: Mapping[str, StreamRunDirs] | None = None,
    now_dt: dt.datetime | None = None,
    cache_path: Path | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    """Read-only diagnostics. Neither individual rows nor groups include raw excerpts."""
    dirs = _select_streams(stream_filter, stream_dirs, hours)
    if kind_filter not in VALID_FAILURE_KINDS or group_by not in VALID_FAILURE_GROUP_BY:
        raise ValueError("Unsupported failure kind or grouping")
    if type(limit) is not int or limit < 1:
        raise ValueError("--limit must be a positive integer")
    now = now_dt or dt.datetime.now().astimezone()
    since = now - dt.timedelta(hours=hours)
    cache = {}
    if use_cache and (cache_path is not None or stream_dirs is None):
        sig = compute_kit_skills_signature(discover_kit_skills())
        cache = _load_toolcalls_cache(cache_path or DEFAULT_CACHE_FILE, sig)

    counts = {"real": 0, "precheck": 0}
    rows = []
    buckets = {}
    total = 0
    for stream, path, _, _, entry in _log_files(dirs, cache):
        try:
            for row in _failure_rows(path, entry, since.timestamp()):
                if row["_time"] > now.timestamp():
                    continue
                if tool_filter and tool_filter != row["tool"]:
                    continue
                kind = row["kind"]
                counts[kind] += 1
                if kind_filter != "all" and kind_filter != kind:
                    continue
                total += 1
                row["stream"] = stream
                if group_by == "none":
                    rows.append(row)
                    continue
                key = row[group_by]
                if key not in buckets:
                    buckets[key] = {
                        "key": key, "count": 0, "by_kind": {"real": 0, "precheck": 0},
                        "_tools": collections.Counter(), "_time": row["_time"], "latest_ts": row["ts"],
                    }
                bucket = buckets[key]
                bucket["count"] += 1
                bucket["by_kind"][kind] += 1
                bucket["_tools"][row["tool"]] += 1
                if row["_time"] > bucket["_time"]:
                    bucket["_time"] = row["_time"]
                    bucket["latest_ts"] = row["ts"]
        except OSError:
            continue

    result = {
        "generated_at": now.isoformat(timespec="seconds"), "window_hours": hours,
        "since": since.isoformat(timespec="seconds"), "stream": stream_filter,
        "kind": kind_filter, "tool": tool_filter, "limit": limit, "counts_by_kind": counts,
        "grouped": group_by != "none", "group_by": group_by, "total_matched": total,
    }
    if group_by == "none":
        rows.sort(key=lambda r: (-r["_time"], r["stream"], r["tool"]))
        items = rows[:limit]
        for row in items:
            del row["_time"]
        result.update(items=items, truncated=len(rows) > limit)
    else:
        groups = sorted(buckets.values(), key=lambda b: (-b["count"], -b["_time"], b["key"]))[:limit]
        for bucket in groups:
            del bucket["_time"]
            bucket["share"] = round(bucket["count"] / total, 4)
            ranking = sorted(bucket.pop("_tools").items(), key=lambda pair: (-pair[1], pair[0]))
            bucket["tools"] = [tool for tool, _ in ranking]
            bucket["top_tools"] = [{"tool": tool, "count": count} for tool, count in ranking[:5]]
        result.update(groups=groups, total_groups=len(buckets), truncated=len(buckets) > limit)
    return result


def _resolve_stream_dirs(data_dir: str | Path | None) -> dict[str, StreamRunDirs] | None:
    if data_dir is None:
        return None
    raw = str(data_dir)
    if not raw.strip():
        raise ValueError("--data-dir cannot be empty")
    base = Path(raw)
    if not base.is_dir():
        raise ValueError("--data-dir must be an existing directory")
    if (base / "runs").is_dir():
        base = base / "runs"
    if any(base.glob("*/toolcalls.jsonl")):
        return {"main": base}
    return {p.name: p for p in sorted(base.iterdir()) if p.is_dir()}


def _telemetry_options(args: argparse.Namespace) -> dict[str, Any]:
    dirs = _resolve_stream_dirs(args.data_dir)
    # Fixture directories must not read or update the user's default cache.
    use_cache = not args.no_cache
    if use_cache and dirs is not None and (
        args.cache_file is None or args.cache_file.resolve() == DEFAULT_CACHE_FILE.resolve()
    ):
        use_cache = False
    return dict(stream_filter=args.stream, hours=args.hours, stream_dirs=dirs, use_cache=use_cache)


def _input_path(args: argparse.Namespace, option: str, name: str, default: Path) -> Path:
    override = getattr(args, option)
    return override or (Path(args.data_dir) / name if args.data_dir else default)


def cmd_failures(args: argparse.Namespace) -> int:
    data = compute_failures(
        **_telemetry_options(args), tool_filter=args.tool, kind_filter=args.kind, limit=args.limit,
        group_by=args.group_by, cache_path=args.cache_file,
    )
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    print(f"Failures stream={args.stream} group_by={args.group_by} matched={data['total_matched']}")
    for group in data.get("groups", []):
        print(f"{group['count']:>5}  {group['share']:>6.1%}  key={group['key']}  latest={group['latest_ts']}")
    for item in data.get("items", []):
        print(item["ts"], item["stream"], item["tool"], item["kind"], item["code"])
    return 0


def cmd_stats(args: argparse.Namespace) -> int:
    data = compute_stats(
        **_telemetry_options(args), cache_file=args.cache_file,
        episodes_file=_input_path(args, "episodes_file", "episodes.jsonl", DEFAULT_EPISODES),
    )
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    s = data["summary"]
    f = data["fidelity"]
    w = data["waste"]
    bg = data["backgroundJobs"]
    print(f"=== evo stats | stream={data['stream']} | window={data['windowHours']}h (since {data['since']}) ===")
    print(
        f"Calls: {s['totalCalls']} | Rounds: {s['totalRounds']} | Failed: {s['failedCalls']} | "
        f"Streams: {s['byStream']}"
    )
    print(
        f"Latency: avg={s['avgDurMs']}ms, p95={s['p95DurMs']}ms | "
        f"Receipt chars: {s['totalReceiptChars']:,}"
    )
    top_str = ", ".join(f"{t['tool']}={t['count']}" for t in data["topTools"]) or "(none)"
    print(f"Top tools: {top_str}")
    print(
        f"Fidelity: syntax_gate={f['syntaxGateHits']}, suspicious_calls={f['suspiciousCalls']} "
        f"($glue={f['dollarGlueHits']}, \\%={f['escapedPercentHits']}), rework_est={f['rewriteReworkEst']}"
    )
    print(
        f"Waste: empty_tail_0b={w['emptyTail0bCount']} (max_streak={w['maxEmptyTailStreak']}), "
        f"dup_calls={w['duplicateCalls']}"
    )
    print(
        f"Background: started={bg['started']}, auto_wake={bg['autoWakeSignals']}, "
        f"wait={bg['waitCalls']}, tail={bg['tailCalls']}"
    )
    if data["kitUsage"]:
        ku = ", ".join(
            f"{k}(win={v['window']},7d={v['7d']},30d={v['30d']})"
            for k, v in data["kitUsage"].items()
        )
    else:
        ku = "(none in last 30d)"
    print(f"Kit usage (real logs): {ku}")
    ep = data["episodes"]
    print(
        f"Episodes: total={ep['total']} | outcomes={ep['byOutcome']} | targets={ep['byTarget']} | "
        f"wall_med={ep['medianWallSec']}s, wall_avg={ep['avgWallSec']}s | "
        f"total_wall_sum={ep['totalWallSumSec']}s | "
        f"cancelled_attempts={ep['cancelledAttempts']} | retry_tasks={ep['retryTasks']} | "
        f"avg_steers={ep['avgSteers']} | with_kit_declared={ep['withKit']}"
    )
    return 0


def cmd_ledger_list(args: argparse.Namespace) -> int:
    ledger_path = Path(args.ledger)
    rows = aggregate_ledger(load_ledger_events(ledger_path))
    status_filter = args.status
    if status_filter == "open":
        rows = [r for r in rows if r["verdict"] == "pending"]
    elif status_filter == "passed":
        rows = [r for r in rows if r["verdict"] == "pass"]
    elif status_filter == "partial":
        rows = [r for r in rows if r["verdict"] == "partial"]
    elif status_filter == "rolled_back":
        rows = [r for r in rows if r["verdict"] == "rolled_back"]
    elif status_filter == "failed":
        rows = [r for r in rows if r["verdict"] == "fail"]
    if args.limit > 0:
        rows = rows[-args.limit :]

    if args.json:
        print(json.dumps({"ledger": str(ledger_path), "count": len(rows), "items": rows}, ensure_ascii=False, indent=2))
        return 0

    if not rows:
        print(f"(no ledger entries matching status={status_filter} in {ledger_path})")
        return 0
    for r in rows:
        print(
            f"[{r['verdict']:<11}] {r['id']} | src={r['source']} | "
            f"stream={r['stream'] or 'unspecified'} | basis={r['basis']} | "
            f"win={r['windowHours']}h {r['policy']} {r['minCalls']}calls | updated={r['updatedAt']}"
        )
        print(f"  title     : {r['title']}")
        print(f"  prediction: {r['prediction']}")
        print(f"  artifact  : {r['commitOrArtifact']}")
        print(f"  evidence  : {r['triggerEvidence']}")
        if r.get("note"):
            print(f"  note      : {r['note']}")
    return 0


def cmd_ledger_add(args: argparse.Namespace) -> int:
    ledger_path = Path(args.ledger)
    eid = args.id.strip()
    if not ID_RE.match(eid):
        raise ValueError(f"Invalid --id '{eid}': must match {ID_RE.pattern}")
    for field_name, val in (
        ("--title", args.title),
        ("--evidence", args.evidence),
        ("--artifact", args.artifact),
        ("--prediction", args.prediction),
    ):
        if not val or not val.strip():
            raise ValueError(f"{field_name} must be non-empty")
    if args.window_hours < 1 or args.min_calls < 1:
        raise ValueError("--window-hours and --min-calls must be >= 1")

    existing = {r["id"] for r in aggregate_ledger(load_ledger_events(ledger_path))}
    if eid in existing:
        raise ValueError(f"Ledger id already exists: {eid}")

    if not SAFE_ENUM_TOKEN_RE.fullmatch(args.stream) or args.stream == "all":
        raise ValueError("--stream must name one stream")
    ceiling = args.max_failure_rate
    if ceiling is not None and not 0 <= ceiling <= 1:
        raise ValueError("--max-failure-rate must be between 0 and 1")
    event = {
        "event": "propose",
        "stream": args.stream,
        "policy": args.policy,
        **({"maxFailureRate": ceiling} if ceiling is not None else {}),
        "id": eid,
        "ts": now_iso(),
        "title": args.title.strip(),
        "source": args.source,
        "triggerEvidence": args.evidence.strip(),
        "commitOrArtifact": args.artifact.strip(),
        "prediction": args.prediction.strip(),
        "windowHours": args.window_hours,
        "minCalls": args.min_calls,
        "verdict": "pending",
    }
    append_ledger_event(ledger_path, event)
    print(json.dumps({"ok": True, "action": "add", "ledger": str(ledger_path), "event": event}, ensure_ascii=False))
    return 0


def cmd_ledger_verdict(args: argparse.Namespace) -> int:
    ledger_path = Path(args.ledger)
    eid = args.id.strip()
    existing = {r["id"] for r in aggregate_ledger(load_ledger_events(ledger_path))}
    if eid not in existing:
        raise ValueError(f"Unknown ledger id: {eid}")
    metrics = parse_metrics_arg(args.metrics_json)
    event: dict[str, Any] = {
        "event": "verdict",
        "id": eid,
        "ts": now_iso(),
        "result": args.result,
        "basis": "manual",
        "metrics": metrics,
    }
    if args.note and args.note.strip():
        event["note"] = args.note.strip()
    append_ledger_event(ledger_path, event)
    print(json.dumps({"ok": True, "action": "verdict", "ledger": str(ledger_path), "event": event}, ensure_ascii=False))
    return 0


SEVERITY_RANK = {"high": 0, "medium": 1, "low": 2}
def _load_kit_registry_entries(registry_path: Path) -> list[dict[str, Any]]:
    try:
        if not registry_path.is_file():
            return []
        data = json.loads(registry_path.read_text(encoding="utf-8"))
        skills = data.get("skills") if isinstance(data, dict) else None
        if not isinstance(skills, list):
            return []
        return [s for s in skills if isinstance(s, dict) and isinstance(s.get("name"), str)]
    except Exception:
        return []


def cmd_ledger_evaluate(args: argparse.Namespace) -> int:
    path = _input_path(args, "ledger", "ledger.jsonl", DEFAULT_LEDGER)
    rows = aggregate_ledger(load_ledger_events(path))
    row = next((r for r in rows if r["id"] == args.id), None)
    if not row or row["verdict"] != "pending":
        raise ValueError("Expected an open proposal")
    scope = row["stream"]
    start = parse_ts(row["createdAt"])
    now = dt.datetime.now().astimezone()
    if not isinstance(scope, str) or not SAFE_ENUM_TOKEN_RE.fullmatch(scope) or scope == "all":
        raise ValueError("This proposal has no single registered stream")
    if start is None or start > now:
        raise ValueError("Invalid proposal start")
    dirs = _select_streams(scope, _resolve_stream_dirs(args.data_dir), 1)
    calls = failures = incomplete = 0
    # Re-read the evidence for a decision. A cache can accelerate a reminder, never attest a result.
    begin, stop = start.timestamp(), now.timestamp()
    for file in _iter_stream_toolcall_files(dirs[scope]):
        for _, parsed in _rows(Path(file)):
            if parsed is None:
                # A damaged timestamp cannot be proven outside the window.
                incomplete += 1
                continue
            ts, rec = parsed
            if not begin <= ts <= stop or rec.get("tool") == "end_turn":
                continue
            if not trial_call(rec):
                incomplete += 1
                continue
            calls += 1
            kind, _ = _failure_kind(rec["tool"], _receipt_text(rec), bool(rec.get("failed")))
            failures += int(kind is not None)
    metrics = window_metrics(row, now, calls, failures, scope)
    metrics.update(incomplete=incomplete, overlaps=overlapping_ids(rows, row))
    ceiling = row.get("maxFailureRate")
    if ceiling is not None and (type(ceiling) not in (int, float) or not 0 <= ceiling <= 1):
        raise ValueError("Invalid pre-registered ceiling")
    result = None
    if (metrics["dueState"] == "ready" and not incomplete and not metrics["overlaps"]
            and ceiling is not None):
        result = "pass" if metrics["failureRate"] <= ceiling else "fail"
    if args.record:
        if result is None:
            raise ValueError("No measured verdict. Inspect the scope, sample, overlap, data and ceiling.")
        with ledger_write(path):
            if rows != aggregate_ledger(load_ledger_events(path)):
                raise ValueError("Ledger changed during evaluation")
            append_ledger_event(path, {
                "id": row["id"], "event": "verdict", "ts": now.isoformat(), "result": result,
                "basis": "measured", "metrics": metrics,
            })
    print(json.dumps({"id": row["id"], "metrics": metrics, "maxFailureRate": ceiling,
                      "measuredResult": result, "recorded": args.record}))
    return 0


def _compute_signals_core(
    stream_filter: str = "all",
    hours: float = 24.0,
    stream_dirs: Mapping[str, StreamRunDirs] | None = None,
    now_dt: dt.datetime | None = None,
    ledger_file: Path | None = None,
    episodes_file: Path | None = None,
    kit_registry_file: Path | None = None,
    use_cache: bool = True,
    cache_file: Path | None = None,
    max_signals: int = 5,
    kit_scripts_dir: Path | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    now_dt = now_dt or dt.datetime.now().astimezone()
    l_path = ledger_file if ledger_file is not None else DEFAULT_LEDGER
    ep_path = episodes_file if episodes_file is not None else DEFAULT_EPISODES
    reg_path = kit_registry_file if kit_registry_file is not None else DEFAULT_KIT_REGISTRY

    if use_cache and (cache_file is not None or stream_dirs is None):
        _check_cache_target(cache_file or DEFAULT_CACHE_FILE, l_path, reg_path)
    # Keep diagnostics available when a ledger has been truncated. Never
    # infer a pending experiment from a partial file. Evaluation stays strict.
    ledger_unreadable = False
    try:
        ledger_rows = aggregate_ledger(load_ledger_events(l_path))
    except (OSError, RuntimeError, UnicodeError):
        ledger_rows = []
        ledger_unreadable = True
    pending = []
    for row in ledger_rows:
        if row.get("verdict") != "pending":
            continue
        # A legacy proposal may be inspected in one named stream. An all-stream
        # view never manufactures a sample by combining unrelated streams.
        scope = row.get("stream") or stream_filter
        if stream_filter not in ("all", scope):
            continue
        created = parse_ts(row["createdAt"])
        if created is None or created > now_dt:
            continue
        pending.append((row, scope, created.timestamp()))

    stats_data, diag = _compute_stats_core(
        windows=[(scope, start) for _, scope, start in pending],
        stream_filter=stream_filter,
        hours=hours,
        stream_dirs=stream_dirs,
        now_dt=now_dt,
        episodes_file=ep_path,
        use_cache=use_cache,
        cache_file=cache_file,
        kit_scripts_dir=kit_scripts_dir,
    )

    signals: list[dict[str, Any]] = []

    def add_signal(
        sig_id: str,
        severity: str,
        category: str,
        title: str,
        evidence: str,
        suggested_action: str,
        metrics: dict[str, Any],
    ) -> None:
        signals.append({
            "id": sig_id,
            "severity": severity,
            "category": category,
            "title": title,
            "evidence": evidence,
            "metrics": metrics,
            "suggestedAction": suggested_action,
            "protectedBoundaryGuard": PROTECTED_BOUNDARY_GUARD,
        })

    if ledger_unreadable:
        add_signal(
            sig_id="ledger_unreadable",
            severity="high",
            category="ledger_unreadable",
            title="实验账本不可读，已跳过裁决提醒",
            evidence="No proposals were loaded.",
            suggested_action="检查账本格式和读权限后重新复核。工具统计仍可查看。",
            metrics={},
        )

    for row, scope, start in pending:
        calls, failures = diag["windows"][scope, start]
        metrics = window_metrics(row, now_dt, calls, failures, scope)
        state = metrics["dueState"]
        if state == "observing":
            continue
        title, severity = {
            "ready": ("可以复核", "high"),
            "awaiting_evidence": ("样本不足", "medium"),
            "approaching": ("接近复核时间", "low"),
        }[state]
        eid = metrics["ledgerId"]
        elapsed = metrics["elapsedHours"]
        add_signal(
            sig_id=f"pending_verdict_due:{eid}", severity=severity, category="pending_verdict_due",
            title=f"账本条目 {eid} {title}",
            evidence=f"stream={scope}, elapsed={elapsed}h, calls={calls}, status={state}",
            suggested_action=f"evo ledger evaluate --id {eid}" if row.get("stream")
                else "旧提案没有指定观察流，统计仅供参照。",
            metrics=metrics,
        )

    summary = stats_data["summary"]
    total_calls = int(summary["totalCalls"])
    failed_calls = int(summary["failedCalls"])

    # A transport may succeed when an effect fails. Permission and pending replies
    # are separate observations, not evidence for retrying the same action.
    for category, count in stats_data["deviceOutcomes"].items():
        if category.endswith(".failed") and count >= 3:
            add_signal(
                sig_id=f"device_effect:{category}", severity="medium", category="device_effect",
                title="设备操作返回失败", evidence=f"{category}={count}",
                suggested_action="按独立任务核对设备回执和最终效果。",
                metrics={"surface": category.split(".")[0], "failed": count},
            )

    # 2. fidelity_friction
    fid = stats_data["fidelity"]
    syn_hits = int(fid["syntaxGateHits"])
    susp_calls = int(fid["suspiciousCalls"])
    rework_est = int(fid["rewriteReworkEst"])
    if syn_hits >= 2 or susp_calls >= 10 or rework_est >= 5:
        susp_pct = round(100.0 * susp_calls / total_calls, 2) if total_calls else 0.0
        rework_pct = round(100.0 * rework_est / total_calls, 2) if total_calls else 0.0
        sev = (
            "high"
            if (syn_hits >= 5 or rework_est >= 15 or (total_calls >= 50 and rework_est / total_calls >= 0.02))
            else "medium"
        )
        add_signal(
            sig_id="fidelity_friction",
            severity=sev,
            category="fidelity_friction",
            title=f"保真与返工偏高(rework={rework_est},syntax={syn_hits},susp={susp_calls})",
            evidence=(
                f"syntax_gate={syn_hits}, suspicious_calls={susp_calls} ({susp_pct}%), "
                f"dollar_glue={fid['dollarGlueHits']}, escaped_pct={fid['escapedPercentHits']}, "
                f"rework_est={rework_est} ({rework_pct}%) / total_calls={total_calls}"
            ),
            suggested_action="evo stats --hours 24 可对照写入失败、改写与重复命令。",
            metrics={
                "syntaxGateHits": syn_hits,
                "suspiciousCalls": susp_calls,
                "suspiciousPct": susp_pct,
                "dollarGlueHits": int(fid["dollarGlueHits"]),
                "escapedPercentHits": int(fid["escapedPercentHits"]),
                "rewriteReworkEst": rework_est,
                "reworkPct": rework_pct,
                "totalCalls": total_calls,
            },
        )

    # 3. tool_waste
    waste = stats_data["waste"]
    empty_tail = int(waste["emptyTail0bCount"])
    max_streak = int(waste["maxEmptyTailStreak"])
    dup_calls = int(waste["duplicateCalls"])
    if max_streak >= 2 or empty_tail >= 5 or dup_calls >= 3:
        sev = "high" if (max_streak >= 4 or empty_tail >= 15 or dup_calls >= 10) else "medium"
        add_signal(
            sig_id="tool_waste",
            severity=sev,
            category="tool_waste",
            title=f"工具空转或重复调用(0B_tail={empty_tail},streak={max_streak},dup={dup_calls})",
            evidence=f"empty_tail_0b={empty_tail}, max_empty_tail_streak={max_streak}, duplicate_calls={dup_calls}",
            suggested_action="可比较等待同一任务和多次读取空输出的调用成本。",
            metrics={
                "emptyTail0bCount": empty_tail,
                "maxEmptyTailStreak": max_streak,
                "duplicateCalls": dup_calls,
            },
        )

    # 4. failure_rate_outlier
    fail_rate = (failed_calls / total_calls) if total_calls else 0.0
    tool_counts_map: dict[str, int] = diag["toolCounts"]
    failed_by_tool: dict[str, int] = diag["failedByTool"]
    failed_by_stream: dict[str, int] = diag["failedByStream"]

    concentrated_tools: list[tuple[str, int, int, float]] = []
    for tname, fcnt in sorted(failed_by_tool.items(), key=lambda kv: (-kv[1], kv[0])):
        tcnt = int(tool_counts_map.get(tname, fcnt))
        trate = (fcnt / tcnt) if tcnt else 0.0
        if (tcnt >= 10 and fcnt >= 5 and trate >= 0.15) or fcnt >= 15:
            concentrated_tools.append((_safe_token(tname), int(fcnt), tcnt, round(100.0 * trate, 1)))

    overall_fail_outlier = total_calls >= 50 and fail_rate >= 0.04
    if overall_fail_outlier or concentrated_tools:
        top_fail_tools = [
            {"tool": _safe_token(k), "failed": int(v), "total": int(tool_counts_map.get(k, v))}
            for k, v in sorted(failed_by_tool.items(), key=lambda kv: (-kv[1], kv[0]))[:3]
        ]
        top_fail_streams = {
            _safe_token(k): int(v)
            for k, v in sorted(failed_by_stream.items(), key=lambda kv: (-kv[1], kv[0]))
        }
        top_tool_str = ",".join(f"{t['tool']}={t['failed']}/{t['total']}" for t in top_fail_tools) or "none"
        stream_str = ",".join(f"{k}={v}" for k, v in top_fail_streams.items()) or "none"
        fail_pct = round(100.0 * fail_rate, 2)
        top_tool_fail_rate = (
            (top_fail_tools[0]["failed"] / top_fail_tools[0]["total"])
            if top_fail_tools and top_fail_tools[0]["total"] > 0
            else 0.0
        )
        sev = (
            "high"
            if (
                fail_rate >= 0.08
                or (
                    top_fail_tools
                    and top_fail_tools[0]["failed"] >= 25
                    and top_tool_fail_rate >= 0.06
                )
            )
            else "medium"
        )
        title = (
            f"工具失败率偏高({failed_calls}/{total_calls}={fail_pct}%)"
            if overall_fail_outlier
            else f"单工具失败集中({top_tool_str})"
        )
        add_signal(
            sig_id="failure_rate_outlier",
            severity=sev,
            category="failure_rate_outlier",
            title=title,
            evidence=(
                f"failed={failed_calls}/{total_calls} ({fail_pct}%), p95={summary['p95DurMs']}ms, "
                f"top_tools=[{top_tool_str}], by_stream=[{stream_str}]"
            ),
            suggested_action="evo failures --group-by tool 可分解高频报错。",
            metrics={
                "failedCalls": failed_calls,
                "totalCalls": total_calls,
                "failureRatePct": fail_pct,
                "p95DurMs": summary["p95DurMs"],
                "topFailedTools": top_fail_tools,
                "failedByStream": top_fail_streams,
            },
        )

    # 5. episode_retry_or_cancel
    ep = stats_data["episodes"]
    ep_cancelled = int(ep.get("cancelledAttempts", 0))
    ep_failed = int(ep.get("failedAttempts", 0))
    ep_retry = int(ep.get("retryTasks", 0))
    if ep_cancelled >= 1 or ep_failed >= 1 or ep_retry >= 1:
        sev = "high" if (ep_cancelled + ep_failed >= 3 or ep_retry >= 3) else "medium"
        add_signal(
            sig_id="episode_retry_or_cancel",
            severity=sev,
            category="episode_retry_or_cancel",
            title=f"委派任务存在重试或取消(retry={ep_retry},cancel={ep_cancelled},fail={ep_failed})",
            evidence=(
                f"retry_tasks={ep_retry}, cancelled_attempts={ep_cancelled}, failed_attempts={ep_failed}, "
                f"total_attempts={ep.get('totalAttempts', 0)}, total_wall_sum={ep.get('totalWallSumSec', 0.0)}s"
            ),
            suggested_action="dispatch history 可核对同一任务的多次尝试。",
            metrics={
                "retryTasks": ep_retry,
                "cancelledAttempts": ep_cancelled,
                "failedAttempts": ep_failed,
                "totalAttempts": int(ep.get("totalAttempts", 0)),
                "totalWallSumSec": float(ep.get("totalWallSumSec", 0.0)),
            },
        )

    # 6. kit_dormant
    kit_usage = stats_data["kitUsage"]
    for sk in _load_kit_registry_entries(reg_path):
        sname = _safe_token(sk.get("name"), "")
        if not sname:
            continue
        created_dt = parse_ts(sk.get("createdAt"))
        if created_dt is None:
            continue
        age_days = round((now_dt - created_dt).total_seconds() / 86400.0, 1)
        calls_30d = int((kit_usage.get(sname) or {}).get("30d", 0))
        if age_days >= 14.0 and calls_30d == 0:
            sev = "medium" if age_days >= 30.0 else "low"
            add_signal(
                sig_id=f"kit_dormant:{sname}",
                severity=sev,
                category="kit_dormant",
                title=f"近 30 天的命令记录里未见 {sname}（已建 {age_days} 天）",
                evidence=f"skill={sname}, age_days={age_days}, command_mentions_30d=0",
                suggested_action="kit ls 可查看显式开启的本地执行记录。未记录时无法判断是否实际运行过。",
                metrics={
                    "skill": sname,
                    "ageDays": age_days,
                    "calls30d": 0, "basis": "command_text",
                },
            )

    signals.sort(key=lambda s: (SEVERITY_RANK.get(s["severity"], 9), s["category"], s["id"]))
    total_before_limit = len(signals)
    limit = max(0, int(max_signals))
    limited_signals = signals[:limit] if limit > 0 else signals

    return {
        "generatedAt": now_dt.isoformat(timespec="seconds"),
        "stream": stream_filter,
        "windowHours": hours,
        "signalCount": len(limited_signals),
        "totalSignalsBeforeLimit": total_before_limit,
        "protectedBoundaries": list(PROTECTED_BOUNDARIES),
        "protectedBoundaryGuard": PROTECTED_BOUNDARY_GUARD,
        "signals": limited_signals,
    }, stats_data


def compute_signals(
    stream_filter: str = "all",
    hours: float = 24.0,
    stream_dirs: Mapping[str, StreamRunDirs] | None = None,
    now_dt: dt.datetime | None = None,
    ledger_file: Path | None = None,
    episodes_file: Path | None = None,
    kit_registry_file: Path | None = None,
    use_cache: bool = True,
    cache_file: Path | None = None,
    max_signals: int = 5,
    kit_scripts_dir: Path | None = None,
) -> dict[str, Any]:
    signals, _ = _compute_signals_core(
        stream_filter=stream_filter, hours=hours, stream_dirs=stream_dirs, now_dt=now_dt,
        ledger_file=ledger_file, episodes_file=episodes_file, kit_registry_file=kit_registry_file,
        use_cache=use_cache, cache_file=cache_file, max_signals=max_signals, kit_scripts_dir=kit_scripts_dir,
    )
    return signals


_BRIEF_TASKS = {
    "repair": "break repeated errors",
    "duplicate": "reuse unchanged reads",
    "empty": "wait on running job",
    "failure": "classify failures",
}


def build_brief_from_stats(stats: dict[str, Any]) -> dict[str, Any] | None:
    """Select the largest observed source of rework. Accept older public snapshots too."""
    try:
        summary = stats["summary"]
        calls = summary["totalCalls"]
        evidence = {
            "repair": stats.get("repairLoop", {}).get("callsInLoops", 0),
            "duplicate": stats["waste"]["duplicateCalls"],
            "empty": stats["waste"]["emptyTail0bCount"],
            "failure": summary.get("realFailedCalls", summary.get("failedCalls")),
        }
    except (TypeError, KeyError, AttributeError) as exc:
        raise ValueError("invalid stats snapshot") from exc
    for value in (calls, *evidence.values()):
        if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise ValueError("invalid stats counter")
    topic = max(evidence, key=evidence.get)
    if not evidence[topic]:
        return None
    return {
        "topic": topic, "evidence": evidence, "calls": calls, "task": _BRIEF_TASKS[topic],
        "prediction": "lower topic rate without increasing real failure rate",
    }


def _signal_options(args: argparse.Namespace) -> dict[str, Any]:
    return dict(
        **_telemetry_options(args), cache_file=args.cache_file, max_signals=args.max_signals,
        episodes_file=_input_path(args, "episodes_file", "episodes.jsonl", DEFAULT_EPISODES),
        ledger_file=_input_path(args, "ledger", "ledger.jsonl", DEFAULT_LEDGER),
        kit_registry_file=_input_path(args, "kit_registry", "registry.json", DEFAULT_KIT_REGISTRY),
    )


def cmd_brief(args: argparse.Namespace) -> int:
    signal_count = 0
    if args.stats_json:
        raw = sys.stdin.read() if args.stats_json == "-" else Path(args.stats_json).read_text(encoding="utf-8")
        stats = json.loads(raw)
    else:
        signals, stats = _compute_signals_core(**_signal_options(args))
        signal_count = signals["signalCount"]
    brief = build_brief_from_stats(stats)
    if args.json:
        print(json.dumps(brief, ensure_ascii=False))
    elif brief is None:
        print(f"BRIEF: none (signals={signal_count})")
    else:
        print(f"BRIEF topic={brief['topic']} calls={brief['calls']} task={brief['task']} "
              f"evidence={json.dumps(brief['evidence'])}")
    return 0


def cmd_signals(args: argparse.Namespace) -> int:
    data = compute_signals(**_signal_options(args))
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0

    print(
        f"=== evo signals | stream={data['stream']} | window={data['windowHours']}h | "
        f"signals={data['signalCount']}/{data['totalSignalsBeforeLimit']} ==="
    )
    if not data["signals"]:
        print("(no actionable signals in current window)")
        return 0
    for sig in data["signals"]:
        print(f"[{sig['severity'].upper():<6}] {sig['id']} ({sig['category']})")
        print(f"  title   : {sig['title']}")
        print(f"  evidence: {sig['evidence']}")
        print(f"  action  : {sig['suggestedAction']}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="evo",
        description="Self-evolution append-only ledger and multi-stream telemetry judge.",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--stream", default="all", help="Stream name or 'all' (default: all)")
    common.add_argument("--hours", type=float, default=24.0)
    common.add_argument("--data-dir", help="Run logs root containing <stream>/<run>/toolcalls.jsonl")
    common.add_argument("--cache-file", type=Path, help="Override cache, including for --data-dir")
    common.add_argument("--no-cache", action="store_true", help="Skip all cache reads and writes")
    common.add_argument("--json", action="store_true")

    p_stats = sub.add_parser("stats", parents=[common], allow_abbrev=False, help="Read-only telemetry summary")
    p_stats.add_argument("--episodes-file", type=Path)
    p_stats.set_defaults(func=cmd_stats)

    p_fail = sub.add_parser(
        "failures", parents=[common], allow_abbrev=False, help="List or group failures without raw excerpts"
    )
    p_fail.add_argument("--tool", help="Exact tool name")
    p_fail.add_argument("--kind", choices=VALID_FAILURE_KINDS, default="all")
    p_fail.add_argument("--group-by", choices=VALID_FAILURE_GROUP_BY, default="none")
    p_fail.add_argument("--limit", type=int, default=20)
    p_fail.set_defaults(func=cmd_failures)

    diagnostics = argparse.ArgumentParser(add_help=False, parents=[common])
    diagnostics.add_argument("--ledger", type=Path)
    diagnostics.add_argument("--episodes-file", type=Path)
    diagnostics.add_argument("--kit-registry", type=Path)
    diagnostics.add_argument("--max-signals", type=int, default=5)
    p_sig = sub.add_parser(
        "signals", parents=[diagnostics], allow_abbrev=False, help="Anomaly and pending-verdict diagnostics"
    )
    p_sig.set_defaults(func=cmd_signals)

    p_brief = sub.add_parser(
        "brief", parents=[diagnostics], allow_abbrev=False, help="Summarize the main source of rework"
    )
    p_brief.add_argument("--stats-json", help="Read a stats snapshot from a file or '-' instead of logs")
    p_brief.set_defaults(func=cmd_brief)

    p_ledger = sub.add_parser("ledger", help="Manage append-only self-evolution ledger")
    lsub = p_ledger.add_subparsers(dest="ledger_cmd", required=True)

    p_list = lsub.add_parser("list", help="List aggregated ledger entries")
    p_list.add_argument("--ledger", default=str(DEFAULT_LEDGER))
    p_list.add_argument("--limit", type=int, default=20)
    p_list.add_argument("--status", choices=["all", "open", "passed", "partial", "failed", "rolled_back"], default="all")
    p_list.add_argument("--json", action="store_true")
    p_list.set_defaults(func=cmd_ledger_list)

    p_add = lsub.add_parser("add", help="Append a new proposal entry")
    p_add.add_argument("--ledger", default=str(DEFAULT_LEDGER))
    p_add.add_argument("--id", required=True)
    p_add.add_argument("--title", required=True)
    p_add.add_argument("--source", required=True, choices=list(VALID_SOURCES))
    p_add.add_argument("--evidence", required=True)
    p_add.add_argument("--artifact", required=True)
    p_add.add_argument("--prediction", required=True)
    p_add.add_argument("--window-hours", type=int, default=24)
    p_add.add_argument("--stream", default="main", help="One named experimental stream")
    p_add.add_argument("--policy", choices=["either", "both"], default="either")
    p_add.add_argument("--min-calls", type=int, default=1000)
    p_add.add_argument("--max-failure-rate", type=float, help="Optional pre-registered tool error ceiling, 0 to 1")
    p_add.set_defaults(func=cmd_ledger_add)

    p_measure = lsub.add_parser("evaluate", help="Measure one named stream against a pre-registered ceiling")
    p_measure.add_argument("--id", required=True)
    p_measure.add_argument("--ledger", type=Path)
    p_measure.add_argument("--data-dir")
    p_measure.add_argument("--record", action="store_true", help="Append a measured decision when eligible")
    p_measure.set_defaults(func=cmd_ledger_evaluate)

    p_verdict = lsub.add_parser("verdict", help="Record a manual decision independently of measurements")
    p_verdict.add_argument("--ledger", default=str(DEFAULT_LEDGER))
    p_verdict.add_argument("--id", required=True)
    p_verdict.add_argument("--result", required=True, choices=list(VALID_VERDICTS))
    p_verdict.add_argument("--metrics-json", required=True)
    p_verdict.add_argument("--note", default="")
    p_verdict.set_defaults(func=cmd_ledger_verdict)

    return ap


def main(argv: list[str] | None = None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    try:
        if hasattr(args, "hours") and (not math.isfinite(args.hours) or args.hours <= 0):
            raise ValueError("--hours must be positive and finite")
        if getattr(args, "max_signals", 1) < 1:
            raise ValueError("--max-signals must be a positive integer")
        if args.func in (cmd_ledger_add, cmd_ledger_verdict):
            with ledger_write(Path(args.ledger)):
                return args.func(args)
        return args.func(args)
    except Exception as err:
        print(f"evo error: {err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
