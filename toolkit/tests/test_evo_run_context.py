"""Exit attribution and signature hygiene tests for RUN receipts."""
from __future__ import annotations

from pathlib import Path
import sys
import unittest

EVO_DIR = Path(__file__).resolve().parents[1] / "evo"
if str(EVO_DIR) not in sys.path:
    sys.path.insert(0, str(EVO_DIR))
import evo  # noqa: E402

RUN_CONTEXT_CASES = [
    ("testName", "✔ accepts merge conflict markers in input\n✖ missing database", "RUN exit=1"),
    ("sourceLine", '114:  if ("TOKEN_REQUIRED" in sample):\nrest of listing', "RUN exit=1"),
    ("sourcePatch", '243:    "Hunk #1 FAILED at 21."\nother lines', "RUN exit=1"),
    ("sourceGit", '101: r"CONFLICT (content): Merge conflict in file"\noutput end', "RUN exit=1"),
    ("sourceObject", '178: sample = {"ok":false,"error":"DEMO_ERROR"}\nend listing', "RUN exit=1"),
    ("successEnvelope", '{"ok":true,"description":"example TOKEN_REQUIRED"}\nempty result', "RUN exit=1"),
    ("successWithGit", '{"ok":true,"text":"fixed merge conflict"}\nother', "RUN exit=1"),
    ("example", 'example: {"ok":false,"error":"DEMO_ERROR"}\nNothing matched', "RUN exit=1"),
    ("quotedExample", "example: Hunk #1 FAILED at 47.\nactual failure: invalid file", "RUN exit=1"),
    ("nestedSuccess", '{"ok":true,"example":{"ok":false,"error":"DEMO_ERROR"}}\nno match', "RUN exit=1"),
    ("readOnly", "✔ handles a merge conflict\nmkdir: cannot create directory: Read-only file system", "E_FS_READONLY"),
    ("earlierHint", "hint: code=E_GIT_CONFLICT Rebase paused.\ntext", "E_GIT_CONFLICT"),
    ("patch", "can't find file to patch at input line 3\nNo file to patch. Skipping patch.", "E_PATCH_FAILED"),
    ("patchInline", "checking file example\nHunk #1 FAILED at 31.\n1 out of 2 hunks FAILED", "E_PATCH_FAILED"),
    (
        "conflict",
        "Auto-merging demo\nCONFLICT (content): Merge conflict in demo\n"
        "Automatic merge failed; fix conflicts and then commit the result.",
        "E_GIT_CONFLICT",
    ),
    ("errJSON", '{"ok":false,"error":{"code":"DEMO_ERROR"}}', "DEMO_ERROR"),
    ("statusOnly", "progress: 5%\nstatus: working\nE_HEREDOC_SYNTAX", "RUN exit=1"),
]


class RunContextTest(unittest.TestCase):
    def test_distinguish_command_failures_from_quoted_evidence(self) -> None:
        for name, output, expected in RUN_CONTEXT_CASES:
            with self.subTest(case=name):
                receipt = "RUN exit=1 (12ms, 77B)\n" + output
                self.assertEqual(evo._extract_failure_code(receipt), expected)
                self.assertEqual(evo._failure_kind("workspace_run", receipt, False), ("real", None))

    def test_json_is_scoped_to_its_own_response(self) -> None:
        head = "RUN exit=1 (8ms, 60B)\n"
        non_matching = [
            '{"ok":true,"body":{"ok":false,"code":"SAMPLE"}}',
            '{"ok":false,"info":"cut\n{"ok":true,"code":"EXAMPLE"}',
            '{"ok":true,"example":"PEER_STREAM_TOKEN missing"}',
            'Example: {"ok":false,"detail":{"code":"EXAMPLE"}}',
            "✔ full patch failed: expected diagnostic",
            "104: error: patch failed: a.py:24",
            "✔ CONFLICT (content): Merge conflict in file",
            "Success: TOKEN_REQUIRED is a test name",
            '{"ok":false,"error":{"code":"SHOULD_NOT_INFER"',
            '{"ok":false,"code":"' + "A" * 120 + '"}',
            '{"ok":false,"error":"lowercase_error"}',
            '[{"ok":false,"code":"ARRAY_ERROR"}]',
            '{\n  "ok": true,\n  "nested": {\n    "ok": false,\n    "code": "HIDDEN_CODE"\n  }\n}',
        ]
        for line in non_matching:
            with self.subTest(text=line[:44]):
                self.assertEqual(evo._extract_failure_code(head + line), "RUN exit=1")

        self.assertEqual(
            evo._extract_failure_code(
                head
                + '{"ok":true,"body":{"ok":false,"code":"SAMPLE"}}\n'
                + 'RESP={"ok":false,"error":{"code":"RIGHT_FIELD"}}'
            ),
            "RIGHT_FIELD",
        )
        self.assertEqual(
            evo._extract_failure_code(head + 'body: {"ok":false,"errorCode":"BODY_ERR"}'),
            "BODY_ERR",
        )
        self.assertEqual(
            evo._extract_failure_code(head + 'result={"ok":false,"error":"RESULT_ERR"}'),
            "RESULT_ERR",
        )
        self.assertEqual(
            evo._extract_failure_code('RUN exit=1 (4ms): {"ok":false,"error":"INLINE_ERR"}'),
            "INLINE_ERR",
        )
        self.assertEqual(
            evo._extract_failure_code(head + '{"ok":false,"code":"CUT_CODE","detail":"half'),
            "CUT_CODE",
        )
        self.assertEqual(
            evo._extract_failure_code(
                head
                + '{"ok":false,"code":"CUT_CODE","detail":"half\n'
                + '{"ok":false,"error":{"code":"FULL_CODE"}}'
            ),
            "FULL_CODE",
        )
        self.assertEqual(
            evo._extract_embedded_json_error('{"ok":false,"code":"FIRST"}\n' * 129 + '{"ok":false,"code":"LAST"}'),
            "FIRST",
        )

    def test_diagnostic_line_scoping_for_git_patch_and_auth(self) -> None:
        head = "RUN exit=1 (15ms, 90B)\n"
        positive_cases = [
            ("conflictMarkers", "<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> topic", "E_GIT_CONFLICT"),
            ("rebaseConflict", "error: rebase conflict in src/app.py", "E_GIT_CONFLICT"),
            ("unmergedPaths", "Unmerged paths:\n\tboth modified: src/app.py", "E_GIT_CONFLICT"),
            ("patchDoesNotApply", "error: patch does not apply", "E_PATCH_FAILED"),
            ("patchFailedLine", "error: patch failed: src/app.py:12", "E_PATCH_FAILED"),
            ("failedToApply", "fatal: failed to apply patch", "E_PATCH_FAILED"),
            ("tokenRequired", "error: TOKEN_REQUIRED", "E_AUTH_TOKEN"),
            ("genericAuthToken", "error: AUTH_TOKEN is invalid", "E_AUTH_TOKEN"),
            ("missingApiToken", "Missing API_TOKEN", "E_AUTH_TOKEN"),
            ("emptyAccessToken", 'ACCESS_TOKEN=""', "E_AUTH_TOKEN"),
            ("missingPeerToken", "Missing PEER_STREAM_TOKEN", "E_AUTH_TOKEN"),
        ]
        for name, body, expected in positive_cases:
            with self.subTest(positive=name):
                self.assertEqual(evo._extract_failure_code(head + body), expected)

        negative_cases = [
            ("singleSeparator", "=======\nplain output"),
            ("numberedConflictMarker", "101: <<<<<<< HEAD\n102: =======\n103: >>>>>>> topic"),
            ("exampleConflictMarker", "example: <<<<<<< HEAD\n=======\n>>>>>>> main"),
            ("passingPatchTest", "✔ patch does not apply in dry run"),
            ("sampleHunkLine", "sample: 1 out of 2 hunks FAILED"),
            ("tokenAssignment", 'TOKEN_REQUIRED = "flag"'),
            ("quotedAuthToken", '114: if ("AUTH_TOKEN" in env):'),
            ("urlTokenNotAuth", "error: WORKSPACE_INVALID_URL_TOKEN"),
        ]
        for name, body in negative_cases:
            with self.subTest(negative=name):
                self.assertEqual(evo._extract_failure_code(head + body), "RUN exit=1")

        self.assertIsNone(evo._classify_run_exit_fallback(head + "CONFLICT (content): demo", 0))

    def test_listing_cannot_replace_actual_diagnostic(self) -> None:
        receipt = (
            "RUN exit=1 (85ms, 44B)\n"
            "✔ merge conflict test\n"
            '102: "error: patch failed"\n'
            "Hunk #1 FAILED at 11."
        )
        self.assertEqual(evo._extract_failure_code(receipt), "E_PATCH_FAILED")
        self.assertIn("Hunk #1 FAILED", evo._extract_failure_error_signature("workspace_run", receipt))
        self.assertEqual(
            evo._extract_error_summary("workspace_run", receipt),
            'RUN exit=1: 102: "error: patch failed"',
        )

    def test_signature_hygiene_filters_noise_and_preserves_summary(self) -> None:
        noisy = (
            "RUN exit=1 (40ms, 220B)\n"
            "log: /tmp/build.log\n"
            "[... 12 lines omitted ...]\n"
            "=== BUILD STAGE ===\n"
            "-------------------\n"
            "*** STEP INFO ***\n"
            "progress: 5%\n"
            "42%\n"
            "[###---] 50%\n"
            "Downloading package 80%\n"
            "Step 2/5: compile\n"
            "status: working\n"
            "elapsed: 3s\n"
            "Auto-merging src/app.py\n"
            "Ran 5 tests in 0.12s\n"
            "test_sample ... ok\n"
            "missing configuration value"
        )
        self.assertEqual(
            evo._extract_error_summary("workspace_run", noisy),
            "RUN exit=1: log: /tmp/build.log",
        )
        self.assertEqual(
            evo._extract_failure_error_signature("workspace_run", noisy),
            "RUN exit=1: missing configuration value",
        )

        preserved = [
            ("guardedBannerError", "*** Error in worker ***", "RUN exit=1: *** Error in worker ***"),
            ("statusFailed", "status: failed", "RUN exit=1: status: failed"),
            ("jsonFailure", '{"ok":false,"error":"BAD"}', 'RUN exit=1: {"ok":false,"error":"BAD"}'),
            ("tokenRequired", "log: /tmp/auth.log\nTOKEN_REQUIRED", "RUN exit=1: TOKEN_REQUIRED"),
            (
                "conflictLine",
                "Auto-merging app.py\nCONFLICT (content): Merge conflict in app.py",
                "RUN exit=1: CONFLICT (content): Merge conflict in app.py",
            ),
        ]
        for name, body, expected in preserved:
            with self.subTest(preserved=name):
                self.assertEqual(
                    evo._extract_failure_error_signature("workspace_run", "RUN exit=1\n" + body),
                    expected,
                )

    def test_signature_sharpens_traceback_and_redacts_secrets(self) -> None:
        chained_tb = (
            "RUN exit=1 (18ms, 180B)\n"
            "log: /tmp/error-report.log\n"
            "Traceback (most recent call last):\n"
            '  File "a.py", line 1, in first\n'
            '    raise ValueError("initial")\n'
            "ValueError: initial\n"
            "\n"
            "During handling of the above exception, another exception occurred:\n"
            "\n"
            "Traceback (most recent call last):\n"
            '  File "b.py", line 4, in second\n'
            '    raise RuntimeError("outer")\n'
            "RuntimeError: outer"
        )
        self.assertEqual(
            evo._extract_failure_error_signature("workspace_run", chained_tb),
            "RUN exit=1: RuntimeError: outer",
        )

        custom_tb = (
            "RUN exit=1\n"
            "Traceback (most recent call last):\n"
            '  File "c.py", line 2\n'
            "CustomProblem: boom"
        )
        self.assertEqual(
            evo._extract_failure_error_signature("workspace_run", custom_tb),
            "RUN exit=1: CustomProblem: boom",
        )

        secret_receipt = "RUN exit=1\n=== AUTH ===\nerror: Authorization: Bearer demo_val api_key=demo_1234"
        sig = evo._extract_failure_error_signature("workspace_run", secret_receipt)
        self.assertNotIn("demo_val", sig)
        self.assertNotIn("demo_1234", sig)
        self.assertIn("[REDACTED]", sig)

        ok_receipt = "RUN exit=0\n=== HEADER ===\nerror: ignored"
        self.assertEqual(
            evo._extract_failure_error_signature("workspace_run", ok_receipt),
            evo._extract_error_summary("workspace_run", ok_receipt),
        )
        tool_receipt = "[tool failed] invalid argument"
        self.assertEqual(
            evo._extract_failure_error_signature("workspace_edit", tool_receipt),
            evo._extract_error_summary("workspace_edit", tool_receipt),
        )

    def test_exit_zero_is_never_a_failure(self) -> None:
        for name, text, _ in RUN_CONTEXT_CASES:
            with self.subTest(case=name):
                receipt = "RUN exit=0 (3ms, 22B)\n" + text
                self.assertEqual(evo._failure_kind("workspace_run", receipt, False), (None, None))
                if name != "earlierHint":
                    self.assertEqual(evo._extract_failure_code(receipt), "RUN exit=0")


if __name__ == "__main__":
    unittest.main()
