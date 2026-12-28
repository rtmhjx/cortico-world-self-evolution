import tempfile
import unittest
from pathlib import Path
from shutil import copyfile

from scripts.privacy_audit import BUNDLE_DIR, CHECKOUT_ICONS, PUBLIC_HOST_EXAMPLES, scan_bundle


class CheckoutTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_checkout_only_recognizes_reviewed_icons_and_root_metadata(self):
        (self.root / ".git").mkdir()
        for name in CHECKOUT_ICONS:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            copyfile(BUNDLE_DIR / name, target)
        self.assertEqual(scan_bundle(self.root, checkout=True)["forbiddenArtifacts"], [])
        self.assertTrue(scan_bundle(self.root)["forbiddenArtifacts"])
        target.write_bytes(b"changed")
        (self.root / "extra.png").write_bytes(bytes([0]))
        (self.root / "nested" / ".git").mkdir(parents=True)
        result = scan_bundle(self.root, checkout=True)
        self.assertEqual({x["kind"] for x in result["forbiddenArtifacts"]},
                         {"unreviewed_icon", "unexpected_binary", "forbidden_dir"})

    def test_public_host_name_exception_is_limited_to_the_examples(self):
        name = "Coo" + "panion"
        example = self.root / sorted(PUBLIC_HOST_EXAMPLES)[0]
        example.parent.mkdir(parents=True)
        example.write_text(name, encoding="utf-8")
        self.assertEqual(scan_bundle(self.root)["privacyHitCount"], 0)
        (self.root / "other.md").write_text(name, encoding="utf-8")
        self.assertEqual(scan_bundle(self.root)["privacyHitCount"], 1)
