"""Exercise the stock probe's fail-closed paths without a download or a server."""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import stock


class StockProbeTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="t3-stock-offline-", dir="/tmp")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)

    def run_probe(self, *args, tool_path=None):
        return subprocess.run(
            [sys.executable, "-EBs", Path(stock.__file__).resolve(), *args],
            env={"PATH": os.defpath if tool_path is None else str(tool_path), "LC_ALL": "C"},
            cwd=self.root, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15,
        )

    def expect_failure(self, result, message):
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr, f"FAIL {message}\n")

    def test_requires_explicit_live_flag(self):
        self.expect_failure(self.run_probe(), "stock integration requires --live")

    def test_rejects_unpinned_release_version_before_prerequisites(self):
        result = self.run_probe("--live", "--version", "v0.1.19", tool_path=self.root)
        self.expect_failure(result, "unsupported release version; expected v0.1.18")

    def test_requires_git(self):
        self.expect_failure(self.run_probe("--live", tool_path=self.root), "missing prerequisite: git")

    def test_requires_curl_for_download(self):
        (self.root / "git").symlink_to(shutil.which("git"))
        self.expect_failure(self.run_probe("--live", tool_path=self.root), "missing prerequisite: curl")

    def test_rejects_missing_local_archive(self):
        result = self.run_probe("--live", "--archive", self.root / "missing.tar.gz")
        self.expect_failure(result, "local release archive is missing or not a file")

    def test_rejects_wrong_digest_before_unpacking(self):
        archive = self.root / "fixture.tar.gz"
        archive.write_bytes(b"synthetic bytes, not a tarball")
        result = self.run_probe("--live", "--archive", archive)
        self.expect_failure(result, "archive SHA-256 mismatch")

    def test_rejects_wrong_binary_version(self):
        stock.verify_version(b"t3 v0.1.18\n")
        with self.assertRaisesRegex(stock.ProbeError, "unexpected stock CLI version"):
            stock.verify_version(b"t3 v0.1.19\n")

    def test_rejects_unsupported_platform(self):
        with (
            patch.object(sys, "argv", ["stock.py", "--live"]),
            patch.object(stock.platform, "machine", return_value="aarch64"),
        ):
            with self.assertRaisesRegex(stock.ProbeError, "requires Linux x86_64"):
                stock.main()


if __name__ == "__main__":
    unittest.main(verbosity=2)
