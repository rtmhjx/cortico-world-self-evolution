"""Synthetic diagnostics for the offline failure classifier."""
from pathlib import Path
import sys
import unittest

EVO_DIR = Path(__file__).resolve().parents[1] / "evo"
if str(EVO_DIR) not in sys.path:
    sys.path.insert(0, str(EVO_DIR))
from evo import _extract_failure_code as classify


class FailureCodeTest(unittest.TestCase):
    def check_cases(self, cases):
        for receipt, expected in cases:
            with self.subTest(receipt=receipt):
                self.assertEqual(classify(receipt), expected)

    def test_explicit_codes_and_run_headers(self):
        self.check_cases([
            ("RUN session=a exit=SIGPIPE\ncode=E_OTHER", "E_RUN_SIGPIPE"),
            ("RUN exit=0 (2ms, inner=E_REMOTE_FAILED)", "E_REMOTE_FAILED"),
            ("RUN blocked (precheck, code=E_UNITTEST_PATH_ARG)\nusage: cli [-h]", "E_UNITTEST_PATH_ARG"),
            ("RUN exit=2\ncode=E_PARSE\nusage: cli [-h]", "E_PARSE"),
            ("RUN steps 1/2 ok, 1 failed (8ms)\nPermission denied", "E_RUN_STEP_FAILED"),
            ('{"error": "OTHER_ERROR", "code": "BAD_INPUT"}', "BAD_INPUT"),
            ('{"errorCode": "BAD_FORMAT", "detail": "cut', "BAD_FORMAT"),
            ('{"error": "bad input", "detail": "cut', "other"),
            ("[tool failed] WORKSPACE_NOT_FOUND: missing script", "WORKSPACE_NOT_FOUND"),
            ("", "other"),
        ])
        self.assertEqual(classify("RUN exit=2\nusage: cli [-h]", "E_CHECK"), "E_CHECK")
        self.assertEqual(classify("code=E_PARSE", "E_CHECK"), "E_PARSE")

    def test_tool_diagnostics_need_a_failure_marker(self):
        self.check_cases([
            ("[tool failed] Missing script", "E_TOOL_ARG_MISSING_SCRIPT"),
            ("[tool failed] wait must be positive", "E_TOOL_ARG_INVALID_WAIT"),
            ("[tool failed] edit requires string new", "E_TOOL_ARG_EDIT_NEW"),
            ('[tool failed] edits[1].new must be a string (use "" to delete). Expected {old, new}.', "E_TOOL_ARG_EDIT_NEW"),
            ("[tool failed] text must be a string", "E_TOOL_ARG_WRITE_TEXT"),
            ("missing script", "other"),
        ])

    def test_wrapped_or_truncated_usage(self):
        self.check_cases([
            ("RUN exit=2 (5ms): usage: cli INPUT", "E_CLI_USAGE"),
            ("RUN exit=1\nusage: cli\ncli: error: invalid choice", "E_CLI_USAGE"),
            ("RUN exit=1 output: usage: cli run [-h] --file IN…", "E_CLI_USAGE"),
            ("RUN exit=1 stderr: usage: cli [-h, --help]", "E_CLI_USAGE"),
            ("RUN exit=1 usage: cli [--help]", "E_CLI_USAGE"),
            ("RUN exit=1 usage: cli list [--size N]\n  [--sort=abc]", "E_CLI_USAGE"),
            ("RUN exit=1 usage: cli [cmd] [--one]", "RUN exit=1"),
            ("RUN exit=1 Example usage: cli [-h] [--size N] [--sort=abc]", "RUN exit=1"),
            ("RUN exit=2 memory usage: 50%", "RUN exit=2"),
            ("RUN exit=0 usage: cli [-h]", "RUN exit=0"),
        ])

    def test_clap_errors(self):
        for detail in (
            "the argument '--fast' cannot be used with '--slow…",
            "the argument '--new' cannot be used with one or more other arguments",
            "unexpected argument '--other' found",
            "a value is required for '--file <NAME>'",
            "invalid value '' for '--file…",
        ):
            with self.subTest(detail=detail):
                self.assertEqual(classify("RUN exit=1 logs: error: " + detail), "E_CLI_USAGE")
        self.assertEqual(classify("RUN exit=0 error: unexpected argument '--x'"), "RUN exit=0")
        self.assertEqual(classify("RUN exit=1 error: invalid value in record"), "RUN exit=1")

    def test_python_tracebacks(self):
        header = "Traceback (most recent call last):"
        flat = f'RUN exit=1 {header} File "demo.py", line 3, in run '
        self.check_cases([
            (flat + "ValueError: bad", "Traceback:ValueError"),
            (flat + "subprocess.CalledProcessError: failed", "Traceback:subprocess.CalledProcessError"),
            (flat + "AssertionError", "Traceback:AssertionError"),
            (flat + "KeyError: x RuntimeError: y", "Traceback:RuntimeError"),
            (flat + f"KeyError: x {header} LookupError: y", "Traceback:LookupError"),
            (flat + "raise ValueError", "RUN exit=1"),
            (flat + 'print("ValueError: not raised")', "RUN exit=1"),
            (flat + 'File "MyError/demo.py", line 7…', "RUN exit=1"),
            (f"RUN exit=1 usage: cli [-h]\n{header}\n  raise Problem()\nProblem: bad", "Traceback:Problem"),
            (f"{header}\r\n  raise ValueError()\r\nValueError: node:internal/", "Traceback:ValueError"),
        ])

    def test_node_and_headerless_syntax_need_context(self):
        self.check_cases([
            ("RUN exit=1\nAssertionError [ERR_ASSERTION]: mismatch", "NodeError:AssertionError"),
            ("RUN exit=1\n[TypeError: bad]\n at file:///demo.mjs:2:1\nusage: cli [-h]", "NodeError:TypeError"),
            ("RUN exit=1\nnode:internal/main\n[TypeError: bad] cause: Error: detail", "NodeError:TypeError"),
            ("RUN exit=1\nError: ordinary error", "RUN exit=1"),
            ("RUN exit=1\nnode:internal/main", "RUN exit=1"),
            ('RUN exit=1\n File "<stdin>", line 2\nSorry: IndentationError: bad', "Traceback:IndentationError"),
            ('RUN exit=1\n File "mod.py", line 3\nSyntaxError: bad', "Traceback:SyntaxError"),
            ("RUN exit=1\nSyntaxError: bad", "RUN exit=1"),
        ])

    def test_filesystem_and_display(self):
        self.check_cases([
            ("RUN exit=1\nRead-only file system", "E_FS_READONLY"),
            ("RUN exit=1\nNo space left on device", "E_FS_ENOSPC"),
            ("RUN exit=126 (1ms): sh: ./run: Permission denied", "E_FS_PERMISSION"),
            ("RUN exit=1\n[Errno 13] Permission denied", "E_FS_PERMISSION"),
            ("RUN exit=1\nEACCES: permission denied", "E_FS_PERMISSION"),
            ("RUN exit=1\nHTTP 403 Forbidden: Permission denied", "RUN exit=1"),
            ("RUN exit=1\nssh: Permission denied (publickey)", "RUN exit=1"),
            ('RUN exit=1\n{"error":"EACCES: permission denied"}', "RUN exit=1"),
            ("RUN exit=1\nCan't open display", "E_X11_DISPLAY"),
            ("No space left on device", "other"),
        ])
